import crypto from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import type {
  CopilotChatType,
  CopilotDraftRecord,
  CopilotStatusResponse,
} from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import type { AITriageClient } from "../core/ai.js";
import type { EventBus } from "../core/bus.js";
import { FeishuAPIError, FeishuClient } from "../core/feishu.js";
import type { FeishuUserClient, FeishuUserMessageItem } from "../core/feishuUser.js";
import type { FeishuWebSender } from "../core/feishuWebSender.js";
import { BasePlugin } from "../core/plugin.js";
import type { Storage } from "../storage.js";

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJsonObjectMaybe(val: unknown): Record<string, unknown> {
  if (!val) return {};
  if (typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

export interface CopilotScanResult {
  ok: boolean;
  scannedChats: number;
  unreadFound: number;
  draftsCreated: number;
  skippedByAi: number;
  drafts: CopilotDraftRecord[];
  message: string;
  error?: string;
}

export class FeishuCopilotPlugin extends BasePlugin {
  readonly id = "feishu_copilot";
  readonly name = "飞书消息 AI 副驾";
  readonly description =
    "结合飞书用户态 OAuth 与 SDK WSClient 长连接卡片回调：自动扫描你所有单聊与群聊未读消息（无需拉机器人进群），AI 分级摘要并起草回复，在飞书卡片或后台一键以本人身份发送。";
  override readonly platforms = ["darwin", "windows", "linux"];
  override readonly maturity = "active" as const;

  private wsClient: lark.WSClient | null = null;
  private wsFingerprint = "";
  private wsState = "idle";
  private wsError: string | null = null;
  private cachedBotOpenId = "";
  private scanInFlight: Promise<CopilotScanResult> | null = null;
  private lastScanAt: string | null = null;
  private lastScanSummary = "尚未执行扫描";

  constructor(
    configManager: ConfigManager,
    storage: Storage,
    bus: EventBus,
    private readonly feishu: FeishuClient,
    private readonly feishuUser: FeishuUserClient,
    private readonly webSender: FeishuWebSender,
    private readonly ai: AITriageClient,
  ) {
    super(configManager, storage, bus);
  }

  isEnabled(): boolean {
    return this.configManager.config.feishuCopilot.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.configManager.updateFromPatch({ feishuCopilot: { enabled } });
  }

  getWsState(): { wsState: string; wsError: string | null } {
    if (!this.configManager.config.feishuCopilot.wsCallbacksEnabled) {
      return { wsState: "disabled", wsError: null };
    }
    if (this.wsClient) {
      try {
        const snap = this.wsClient.getConnectionStatus();
        if (snap?.state) {
          this.wsState = snap.state;
        }
      } catch {
        // Keep tracked wsState
      }
    }
    return { wsState: this.wsState, wsError: this.wsError };
  }

  getStatus(redirectCallbackUrl: string): CopilotStatusResponse {
    const ws = this.getWsState();
    return {
      auth: this.feishuUser.getSafeStatus(),
      wsState: ws.wsState,
      wsError: ws.wsError,
      webSender: this.webSender.getStatus(),
      plugin: this.info(),
      counts: this.storage.getCopilotDraftCounts(),
      lastScanAt: this.lastScanAt,
      lastScanSummary: this.lastScanSummary,
      redirectCallbackUrl,
    };
  }

  resolveDeliveryChannel(): "web_browser" | "openapi" {
    const mode = this.configManager.config.feishuCopilot.replyDeliveryMode;
    if (mode === "web_browser") return "web_browser";
    if (mode === "openapi") return "openapi";
    return this.feishuUser.getSafeStatus().canSendViaOpenApi ? "openapi" : "web_browser";
  }

  // ---- WSClient lifecycle for card.action.trigger ----

  ensureWsConnected(): void {
    const copilotCfg = this.configManager.config.feishuCopilot;
    const feishuCfg = this.configManager.config.feishu;

    if (!copilotCfg.wsCallbacksEnabled) {
      this.stopWsClient();
      this.wsState = "disabled";
      this.wsError = null;
      return;
    }

    if (!feishuCfg.appId || !feishuCfg.appSecret) {
      this.stopWsClient();
      this.wsState = "idle";
      this.wsError = "尚未配置飞书 App ID / App Secret";
      return;
    }

    const fingerprint = `${feishuCfg.domain}:${feishuCfg.appId}:${feishuCfg.appSecret}`;
    if (this.wsClient && this.wsFingerprint === fingerprint && this.wsState !== "failed") {
      return;
    }

    this.stopWsClient();
    this.wsFingerprint = fingerprint;
    this.wsState = "connecting";
    this.wsError = null;

    const dispatcher = new lark.EventDispatcher({}).register({
      "card.action.trigger": async (raw: unknown) => {
        return this.handleCardAction(raw);
      },
    });

    const client = new lark.WSClient({
      appId: feishuCfg.appId,
      appSecret: feishuCfg.appSecret,
      domain: feishuCfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.warn,
      autoReconnect: true,
      onReady: () => {
        this.wsState = "connected";
        this.wsError = null;
        this.bus.emit({ type: "copilot", data: { event: "ws_state", wsState: "connected" } });
      },
      onReconnecting: () => {
        this.wsState = "reconnecting";
        this.bus.emit({ type: "copilot", data: { event: "ws_state", wsState: "reconnecting" } });
      },
      onReconnected: () => {
        this.wsState = "connected";
        this.wsError = null;
        this.bus.emit({ type: "copilot", data: { event: "ws_state", wsState: "connected" } });
      },
      onError: (err: Error) => {
        this.wsState = "failed";
        this.wsError = err?.message || "WSClient 长连接失败";
        this.bus.emit({
          type: "copilot",
          data: { event: "ws_state", wsState: "failed", error: this.wsError },
        });
      },
    });

    this.wsClient = client;
    void client.start({ eventDispatcher: dispatcher }).catch((err: unknown) => {
      this.wsState = "failed";
      this.wsError = err instanceof Error ? err.message : String(err);
    });
  }

  stopWsClient(): void {
    if (this.wsClient) {
      try {
        this.wsClient.close({ force: true });
      } catch {
        // Ignore close errors
      }
      this.wsClient = null;
      this.wsFingerprint = "";
      this.wsState = "idle";
    }
  }

  override async stop(): Promise<void> {
    this.stopWsClient();
    await super.stop();
  }

  shutdown(): void {
    this.stopWsClient();
    this.feishuUser.dispose();
    void this.webSender.close();
  }

  // ---- Card 2.0 interactive callback handler (over WSClient) ----

  async handleCardAction(raw: unknown): Promise<Record<string, unknown>> {
    const outer = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const evt = (
      outer.event && typeof outer.event === "object" ? outer.event : outer
    ) as Record<string, unknown>;

    const operator = (evt.operator ?? {}) as Record<string, unknown>;
    const operatorOpenId = String(operator.open_id ?? "");
    const context = (evt.context ?? {}) as Record<string, unknown>;
    const cardMessageId = String(context.open_message_id ?? evt.open_message_id ?? "");

    const action = (evt.action ?? {}) as Record<string, unknown>;
    const actionName = String(action.name ?? "");
    const actionValue = parseJsonObjectMaybe(action.value);
    const formValue = parseJsonObjectMaybe(action.form_value);

    // Owner guard: only allow the authorized owner to act on draft cards
    const authStatus = this.feishuUser.getSafeStatus();
    const feishuCfg = this.configManager.config.feishu;
    const expectedOpenId =
      authStatus.openId ||
      (feishuCfg.receiveIdType === "open_id" ? feishuCfg.receiveId.trim() : "");
    if (expectedOpenId && operatorOpenId && operatorOpenId !== expectedOpenId) {
      return {
        toast: { type: "warning", content: "仅限本人账号操作该副驾草稿卡片" },
      };
    }

    // Resolve draft ID from actionName ("btn_send_12"), actionValue.draftId, or cardMessageId
    let draftId = Number(actionValue.draftId ?? 0);
    if (!Number.isFinite(draftId) || draftId <= 0) {
      const m = actionName.match(/^btn_send_(\d+)$/);
      if (m) draftId = Number(m[1]);
    }
    let draft = draftId > 0 ? this.storage.getCopilotDraft(draftId) : null;
    if (!draft && cardMessageId) {
      draft = this.storage.getCopilotDraftByCardMessageId(cardMessageId);
    }

    if (!draft) {
      return {
        toast: { type: "error", content: "未找到对应的副驾草稿记录" },
      };
    }

    const actionKind =
      String(actionValue.action ?? "") ||
      (actionName.startsWith("btn_send_") || "reply_text" in formValue ? "send_reply" : "");

    if (actionKind === "dismiss") {
      const updated = await this.dismissDraft(draft.id, { skipPatchCard: true });
      return {
        toast: { type: "info", content: "已忽略该条消息" },
        card: {
          type: "raw",
          data: FeishuClient.buildCopilotDraftCard(updated, feishuCfg.domain),
        },
      };
    }

    if (actionKind === "send_reply") {
      const submittedText =
        typeof formValue.reply_text === "string"
          ? formValue.reply_text.trim()
          : typeof action.input_value === "string"
            ? action.input_value.trim()
            : "";
      const finalReply = submittedText || draft.editedReply || draft.suggestedReply;
      if (!finalReply.trim()) {
        return {
          toast: { type: "warning", content: "回复内容不能为空" },
        };
      }

      const isSim = draft.feishuMessageId.startsWith("sim_");
      if (!isSim && this.resolveDeliveryChannel() === "web_browser") {
        const sendingDraft = this.storage.updateCopilotDraft(draft.id, {
          editedReply: finalReply,
          status: "sending",
          errorMessage: "",
        })!;
        this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: sendingDraft } });
        // Run Playwright delivery asynchronously so we stay well within Feishu's 3-second callback SLA,
        // then patch the Feishu card in-place when finished.
        void this.approveAndSendDraft(draft.id, finalReply).catch(() => {});
        return {
          toast: { type: "info", content: "已确认，正在通过飞书网页版发送..." },
          card: {
            type: "raw",
            data: FeishuClient.buildCopilotDraftCard(sendingDraft, feishuCfg.domain),
          },
        };
      }

      try {
        const updated = await this.approveAndSendDraft(draft.id, finalReply, {
          skipPatchCard: true,
        });
        return {
          toast: {
            type: "success",
            content: isSim ? "演练回调成功：已确认模拟回复" : "已以本人身份发送回复",
          },
          card: {
            type: "raw",
            data: FeishuClient.buildCopilotDraftCard(updated, feishuCfg.domain),
          },
        };
      } catch (err) {
        const failed = this.storage.getCopilotDraft(draft.id) ?? draft;
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          toast: { type: "error", content: `发送失败：${errMsg.slice(0, 60)}` },
          card: {
            type: "raw",
            data: FeishuClient.buildCopilotDraftCard(failed, feishuCfg.domain),
          },
        };
      }
    }

    return {
      toast: { type: "info", content: "已收到卡片交互" },
    };
  }

  // ---- Draft lifecycle actions (usable from both Card callbacks & Web Console) ----

  async approveAndSendDraft(
    draftId: number,
    customReplyText?: string,
    opts: { skipPatchCard?: boolean } = {},
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    if (draft.status === "sent") {
      return draft;
    }

    const replyText = (customReplyText ?? draft.editedReply ?? draft.suggestedReply).trim();
    if (!replyText) {
      throw new Error("回复内容不能为空");
    }

    const isSimulated = draft.feishuMessageId.startsWith("sim_");
    let replyMessageId = "";

    try {
      if (isSimulated) {
        replyMessageId = `sim_reply_${crypto.randomBytes(6).toString("hex")}`;
      } else if (this.resolveDeliveryChannel() === "web_browser") {
        const fillOnly = this.configManager.config.feishuCopilot.webAutoFillOnly;
        const webRes = await this.webSender.sendMessageToChat({
          chatId: draft.chatId,
          chatName: draft.chatName,
          senderName: draft.senderName,
          chatType: draft.chatType,
          text: replyText,
          fillOnly,
        });
        replyMessageId = `${webRes.filledOnly ? "web_fill" : "web"}_${webRes.strategy}_${Date.now()}`;
      } else {
        const uuid = crypto.randomUUID();
        try {
          replyMessageId = await this.feishuUser.replyMessageAsUser(
            draft.feishuMessageId,
            replyText,
            uuid,
          );
        } catch (err) {
          // If the original message can't be replied to directly, fallback to sending into chat
          if (err instanceof FeishuAPIError && err.code !== 99991679 && err.code !== 99991672 && draft.chatId) {
            replyMessageId = await this.feishuUser.sendChatMessageAsUser(
              draft.chatId,
              replyText,
              crypto.randomUUID(),
            );
          } else {
            throw err;
          }
        }
      }

      const updated = this.storage.updateCopilotDraft(draft.id, {
        editedReply: replyText,
        replyMessageId,
        status: "sent",
        errorMessage: "",
      })!;

      if (!opts.skipPatchCard && updated.cardMessageId && this.feishu.isConfigured()) {
        try {
          await this.feishu.patchCard(
            updated.cardMessageId,
            FeishuClient.buildCopilotDraftCard(updated, this.configManager.config.feishu.domain),
          );
        } catch {
          // Non-fatal: reply already sent cleanly
        }
      }

      this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
      return updated;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const failed = this.storage.updateCopilotDraft(draft.id, {
        editedReply: replyText,
        status: "failed",
        errorMessage,
      })!;
      if (!opts.skipPatchCard && failed.cardMessageId && this.feishu.isConfigured()) {
        try {
          await this.feishu.patchCard(
            failed.cardMessageId,
            FeishuClient.buildCopilotDraftCard(failed, this.configManager.config.feishu.domain),
          );
        } catch {
          // Ignore patch error
        }
      }
      this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: failed } });
      throw err;
    }
  }

  async dismissDraft(
    draftId: number,
    opts: { skipPatchCard?: boolean } = {},
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    const updated = this.storage.updateCopilotDraft(draft.id, {
      status: "dismissed",
      errorMessage: "",
    })!;

    if (!opts.skipPatchCard && updated.cardMessageId && this.feishu.isConfigured()) {
      try {
        await this.feishu.patchCard(
          updated.cardMessageId,
          FeishuClient.buildCopilotDraftCard(updated, this.configManager.config.feishu.domain),
        );
      } catch {
        // Ignore patch error
      }
    }

    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    return updated;
  }

  async regenerateDraft(
    draftId: number,
    extraInstruction?: string,
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }

    const aiRes = await this.ai.draftFeishuReply({
      chatName: draft.chatName,
      chatType: draft.chatType,
      senderName: draft.senderName,
      messageText: draft.originalText,
      urgentKeywords: this.configManager.config.filters.urgentKeywords,
      customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
      extraInstruction,
    });

    const updated = this.storage.updateCopilotDraft(draft.id, {
      urgency: aiRes.urgency,
      aiSummary: aiRes.summary,
      aiReason: aiRes.reason,
      suggestedReply: aiRes.suggestedReply,
      editedReply: "",
      status: draft.status === "sent" ? "sent" : "pending",
      errorMessage: "",
    })!;

    if (updated.cardMessageId && updated.status === "pending" && this.feishu.isConfigured()) {
      try {
        await this.feishu.patchCard(
          updated.cardMessageId,
          FeishuClient.buildCopilotDraftCard(updated, this.configManager.config.feishu.domain),
        );
      } catch {
        // Ignore patch error
      }
    }

    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    return updated;
  }

  // ---- Unread message scanner (User identity: covers all P2P & groups without bot membership) ----

  private async resolveBotOpenId(): Promise<string> {
    if (this.cachedBotOpenId) return this.cachedBotOpenId;
    if (!this.feishu.isConfigured()) return "";
    const info = await this.feishu.verifyBot();
    if (info.ok && info.botOpenId) {
      this.cachedBotOpenId = info.botOpenId;
    }
    return this.cachedBotOpenId;
  }

  async scanUnreadMessages(opts: { dryRun?: boolean } = {}): Promise<CopilotScanResult> {
    if (this.scanInFlight) {
      return this.scanInFlight;
    }
    this.scanInFlight = this.doScanUnreadMessages(opts).finally(() => {
      this.scanInFlight = null;
    });
    return this.scanInFlight;
  }

  private async doScanUnreadMessages(opts: { dryRun?: boolean }): Promise<CopilotScanResult> {
    const auth = this.feishuUser.getSafeStatus();
    if (!auth.authorized) {
      this.lastScanSummary = "等待飞书用户态 OAuth 授权";
      return {
        ok: false,
        scannedChats: 0,
        unreadFound: 0,
        draftsCreated: 0,
        skippedByAi: 0,
        drafts: [],
        message: "尚未完成飞书用户态 OAuth 授权",
        error: "尚未完成飞书用户态 OAuth 授权",
      };
    }

    const cfg = this.configManager.config.feishuCopilot;
    const types: CopilotChatType[] = [];
    if (cfg.includeP2P) types.push("p2p");
    if (cfg.includeGroups) types.push("group");
    if (types.length === 0) types.push("p2p", "group");

    const botOpenId = await this.resolveBotOpenId();
    const ignoredSet = new Set(cfg.ignoredChatIds.map((s) => s.trim()).filter(Boolean));

    const chats = await this.feishuUser.listUserChats({
      types,
      pageSize: cfg.maxChatsPerScan,
      excludeMuted: cfg.excludeMuted,
    });

    const eligibleChats = chats.filter(
      (c) => !ignoredSet.has(c.chatId) && (!botOpenId || c.p2pTargetId !== botOpenId),
    );

    const lookbackStartSec = Math.floor((Date.now() - cfg.lookbackMinutes * 60_000) / 1000);

    type ChatCandidate = {
      chat: (typeof eligibleChats)[number];
      allRecent: FeishuUserMessageItem[];
      candidates: FeishuUserMessageItem[];
    };

    const chatCandidates: ChatCandidate[] = [];
    const allCandidateIds: string[] = [];

    for (const chat of eligibleChats) {
      try {
        const msgs = await this.feishuUser.listChatMessages(chat.chatId, {
          pageSize: cfg.messagesPerChat,
          startTimeSec: lookbackStartSec,
        });
        // Sort ascending by time for clean context building
        const asc = [...msgs].sort((a, b) => a.createdAtMs - b.createdAtMs);
        const candidates = asc.filter((m) => {
          if (m.deleted) return false;
          if (m.msgType === "system") return false;
          if (!m.text.trim()) return false;
          if (auth.openId && m.senderId === auth.openId) return false;
          if (botOpenId && m.senderId === botOpenId) return false;
          if (m.senderType && m.senderType !== "user") return false;
          if (this.storage.hasCopilotDraftByMessageId(m.messageId)) return false;
          return true;
        });

        if (candidates.length > 0) {
          chatCandidates.push({ chat, allRecent: asc, candidates });
          for (const c of candidates) allCandidateIds.push(c.messageId);
        }
      } catch (err) {
        // If user lacks message-read scope altogether, surface immediately
        if (err instanceof FeishuAPIError && (err.code === 99991679 || err.code === 99991672)) {
          throw err;
        }
      }
    }

    let unreadFound = 0;
    let draftsCreated = 0;
    let skippedByAi = 0;
    const createdDrafts: CopilotDraftRecord[] = [];

    if (allCandidateIds.length > 0) {
      const readMap = await this.feishuUser.batchGetReadStatus(allCandidateIds);

      for (const entry of chatCandidates) {
        if (draftsCreated >= cfg.maxNewDraftsPerScan) break;

        const unreadInChat = entry.candidates.filter((m) => readMap.get(m.messageId) === false);
        if (unreadInChat.length === 0) continue;

        unreadFound += unreadInChat.length;
        // Group consecutive unread bubbles in the same chat into one draft card anchored on the latest unread message
        const anchor = unreadInChat[unreadInChat.length - 1];
        const combinedText =
          unreadInChat.length === 1
            ? anchor.text
            : unreadInChat
                .slice(-5)
                .map((m) => (entry.chat.chatType === "group" ? `${m.senderName || "群成员"}: ${m.text}` : m.text))
                .join("\n");

        const recentContext = entry.allRecent.slice(-6).map((m) => ({
          senderName: m.senderName || (m.senderId === auth.openId ? "我" : "对方"),
          text: m.text,
          isSelf: Boolean(auth.openId && m.senderId === auth.openId),
        }));

        const aiRes = await this.ai.draftFeishuReply({
          chatName: entry.chat.name,
          chatType: entry.chat.chatType,
          senderName: anchor.senderName || entry.chat.name,
          messageText: combinedText,
          recentContext,
          urgentKeywords: this.configManager.config.filters.urgentKeywords,
          customSystemPrompt: cfg.systemPrompt,
        });

        const nowIso = new Date().toISOString();
        const shouldNotify = aiRes.shouldNotify;
        if (!shouldNotify) {
          skippedByAi += 1;
        }

        let draft = this.storage.insertCopilotDraft({
          feishuMessageId: anchor.messageId,
          chatId: entry.chat.chatId,
          chatName: entry.chat.name,
          chatType: entry.chat.chatType,
          senderId: anchor.senderId,
          senderName: anchor.senderName || entry.chat.name,
          originalText: combinedText,
          messageCreatedAt: anchor.createdAtIso,
          urgency: aiRes.urgency,
          aiSummary: aiRes.summary,
          aiReason: shouldNotify ? aiRes.reason : `AI 判定低噪跳过：${aiRes.reason}`,
          suggestedReply: aiRes.suggestedReply,
          editedReply: "",
          cardMessageId: "",
          replyMessageId: "",
          status: shouldNotify ? "pending" : "dismissed",
          errorMessage: "",
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        if (shouldNotify && !opts.dryRun && this.feishu.canSend()) {
          try {
            const card = FeishuClient.buildCopilotDraftCard(
              draft,
              this.configManager.config.feishu.domain,
            );
            const cardMessageId = await this.feishu.sendCard(card);
            draft = this.storage.updateCopilotDraft(draft.id, { cardMessageId }) ?? draft;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            draft =
              this.storage.updateCopilotDraft(draft.id, {
                errorMessage: `草稿卡片推送失败：${msg}`,
              }) ?? draft;
          }
        }

        draftsCreated += 1;
        createdDrafts.push(draft);
        this.bus.emit({ type: "copilot", data: { event: "draft_created", draft } });
      }
    }

    this.lastScanAt = new Date().toISOString();
    this.lastScanSummary = `已扫描 ${eligibleChats.length} 个会话，发现 ${unreadFound} 条未读，新增 ${draftsCreated} 份草稿`;
    this.stats = {
      scannedChats: eligibleChats.length,
      unreadFound,
      lastCreatedDrafts: draftsCreated,
      wsState: this.getWsState().wsState,
    };

    return {
      ok: true,
      scannedChats: eligibleChats.length,
      unreadFound,
      draftsCreated,
      skippedByAi,
      drafts: createdDrafts,
      message: this.lastScanSummary,
    };
  }

  // ---- Copilot Simulator (test AI summary + Card 2.0 + WSClient callback safely) ----

  async simulateIncomingMessage(input: {
    chatName?: string;
    chatType?: CopilotChatType;
    senderName?: string;
    messageText?: string;
    sendCard?: boolean;
  }): Promise<CopilotDraftRecord> {
    const chatType: CopilotChatType = input.chatType === "group" ? "group" : "p2p";
    const senderName = (input.senderName ?? "").trim() || "产品经理小王";
    const chatName =
      (input.chatName ?? "").trim() || (chatType === "group" ? "项目发布同步群" : senderName);
    const messageText =
      (input.messageText ?? "").trim() ||
      "下午 3 点的版本评审你能准时参加吗？另外接口文档这边需要你确认一下字段改动。";

    const aiRes = await this.ai.draftFeishuReply({
      chatName,
      chatType,
      senderName,
      messageText,
      urgentKeywords: this.configManager.config.filters.urgentKeywords,
      customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
    });

    const nowIso = new Date().toISOString();
    let draft = this.storage.insertCopilotDraft({
      feishuMessageId: `sim_${crypto.randomBytes(8).toString("hex")}`,
      chatId: `sim_chat_${chatType}`,
      chatName,
      chatType,
      senderId: "sim_sender",
      senderName,
      originalText: messageText,
      messageCreatedAt: nowIso,
      urgency: aiRes.urgency,
      aiSummary: aiRes.summary,
      aiReason: aiRes.reason,
      suggestedReply: aiRes.suggestedReply,
      editedReply: "",
      cardMessageId: "",
      replyMessageId: "",
      status: "pending",
      errorMessage: "",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const shouldSendCard = input.sendCard !== false;
    if (shouldSendCard && this.feishu.canSend()) {
      // Ensure WSClient is up so clicking the card buttons works immediately
      if (this.configManager.config.feishuCopilot.wsCallbacksEnabled) {
        this.ensureWsConnected();
      }
      const card = FeishuClient.buildCopilotDraftCard(
        draft,
        this.configManager.config.feishu.domain,
      );
      const cardMessageId = await this.feishu.sendCard(card);
      draft = this.storage.updateCopilotDraft(draft.id, { cardMessageId }) ?? draft;
    }

    this.bus.emit({ type: "copilot", data: { event: "draft_created", draft } });
    return draft;
  }

  // ---- Background polling loop ----

  protected override async runLoop(signal: AbortSignal): Promise<void> {
    this.ensureWsConnected();
    this.touchHeartbeat();

    while (!signal.aborted) {
      const cfg = this.configManager.config.feishuCopilot;
      if (cfg.wsCallbacksEnabled) {
        this.ensureWsConnected();
      } else {
        this.stopWsClient();
      }

      const auth = this.feishuUser.getSafeStatus();
      const ws = this.getWsState();

      if (!auth.authorized) {
        this.statusMessage = `等待飞书用户态 OAuth 授权（WS 长连接：${ws.wsState}）`;
        this.touchHeartbeat();
      } else {
        try {
          const res = await this.scanUnreadMessages();
          this.lastError = null;
          this.statusMessage = `${res.message}（WS 长连接：${this.getWsState().wsState}）`;
          this.touchHeartbeat();
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.statusMessage = `扫描遇到异常：${this.lastError}`;
          this.touchHeartbeat();
        }
      }

      const waitMs = Math.max(5, cfg.pollIntervalSeconds) * 1000;
      await sleepWithAbort(waitMs, signal);
    }

    this.stopWsClient();
  }
}
