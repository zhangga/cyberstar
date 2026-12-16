import crypto from "node:crypto";
import fs from "node:fs";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  getFeishuReactionPreset,
  normalizeFeishuEmojiType,
  type CopilotChatType,
  type CopilotDraftRecord,
  type CopilotFocusState,
  type CopilotRewriteStyle,
  type CopilotStatusResponse,
  type FeishuCalendarEventItem,
  type FeishuCopilotConfig,
} from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import { getRewriteStyleMeta, type AITriageClient } from "../core/ai.js";
import { parseAiCommandText, type AiCommandRunner } from "../core/aiCommandRunner.js";
import type { EventBus } from "../core/bus.js";
import {
  detectSchedulingIntent,
  formatCalendarPromptBlock,
} from "../core/calendarHelper.js";
import { FeishuAPIError, FeishuClient } from "../core/feishu.js";
import {
  parseFeishuMessageContent,
  type FeishuMessageMention,
  type FeishuUserClient,
  type FeishuUserMessageItem,
} from "../core/feishuUser.js";
import type { FeishuWebSender } from "../core/feishuWebSender.js";
import type { MemoryCore } from "../core/memory.js";
import type { ProjectInvestigator } from "../core/projectInvestigator.js";
import { BasePlugin } from "../core/plugin.js";
import type { Storage } from "../storage.js";

const AI_COMMAND_BASELINE_KV = "ai_command_baseline_ms";
const REACTION_RECALL_BASELINE_KV = "copilot_reaction_recall_baseline_ms";

function shouldAutoInvestigateQuestion(text: string): boolean {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length < 4) return false;
  if (/^(收到|好的|嗯|ok|okay|谢谢|感谢|明白了|了解|辛苦了)[!！。.~～]*$/i.test(clean)) {
    return false;
  }
  return (
    /[?？]|谁|哪|什么|怎么|为啥|为什么|报错|异常|失败|崩|卡|提交|commit|svn|git|日志|版本|分支|改动|改了|代码|配置|接口|函数|文件|查一下|查下|看下|帮我看|定位|原因|排查/i.test(
      clean,
    ) ||
    /[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|go|py|cpp|h|cs|java|json|yaml|yml|md|ps1|sh)/i.test(clean) ||
    /[a-z][A-Z][a-z]/.test(clean)
  );
}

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
  aiCommandsTriggered?: number;
  reactionRecalled?: number;
  drafts: CopilotDraftRecord[];
  message: string;
  error?: string;
}

const FOCUS_UNTIL_KV_KEY = "copilot_focus_until_ms";

function parseClockMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = String(hhmm ?? "")
    .trim()
    .match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const h = Number.parseInt(m[1], 10);
  const min = Number.parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

export function evaluateCopilotFocusState(
  cfg: Pick<
    FeishuCopilotConfig,
    "quietHoursEnabled" | "quietWorkStart" | "quietWorkEnd" | "quietWeekends"
  >,
  manualMutedUntilMs: number | null,
  now: Date = new Date(),
): CopilotFocusState {
  const nowMs = now.getTime();
  if (manualMutedUntilMs && manualMutedUntilMs > nowMs) {
    return {
      active: true,
      reason: "manual",
      mutedUntil: new Date(manualMutedUntilMs).toISOString(),
      remainingMinutes: Math.max(1, Math.ceil((manualMutedUntilMs - nowMs) / 60_000)),
    };
  }
  if (cfg.quietHoursEnabled) {
    const day = now.getDay();
    if (cfg.quietWeekends && (day === 0 || day === 6)) {
      return {
        active: true,
        reason: "weekend",
        mutedUntil: null,
        remainingMinutes: 0,
      };
    }
    const startMin = parseClockMinutes(cfg.quietWorkStart, 9 * 60);
    const endMin = parseClockMinutes(cfg.quietWorkEnd, 20 * 60 + 30);
    const curMin = now.getHours() * 60 + now.getMinutes();
    const inWorkWindow =
      startMin <= endMin
        ? curMin >= startMin && curMin < endMin
        : curMin >= startMin || curMin < endMin;
    if (!inWorkWindow) {
      return {
        active: true,
        reason: "off_hours",
        mutedUntil: null,
        remainingMinutes: 0,
      };
    }
  }
  return {
    active: false,
    reason: "none",
    mutedUntil: null,
    remainingMinutes: 0,
  };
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
  private cachedBotFingerprint = "";
  private scanInFlight: { dryRun: boolean; promise: Promise<CopilotScanResult> } | null = null;
  private calendarCache: {
    days: number;
    fetchedAtMs: number;
    events: FeishuCalendarEventItem[];
  } | null = null;
  private digestFlushInFlight: Promise<{
    ok: boolean;
    count: number;
    cardMessageId: string;
    message: string;
  }> | null = null;
  private readonly inFlightDraftOps = new Set<number>();
  private lastScanAt: string | null = null;
  private lastScanSummary = "尚未执行扫描";
  private lastDigestAt: string | null = null;
  private lastDigestMs = 0;
  private lastPruneMs = 0;

  constructor(
    configManager: ConfigManager,
    storage: Storage,
    bus: EventBus,
    private readonly feishu: FeishuClient,
    private readonly feishuUser: FeishuUserClient,
    private readonly webSender: FeishuWebSender,
    private readonly ai: AITriageClient,
    private readonly memory?: MemoryCore,
    private readonly investigator?: ProjectInvestigator,
    private readonly aiCommands?: AiCommandRunner,
  ) {
    super(configManager, storage, bus);
    if (this.aiCommands) {
      this.aiCommands.setExternalChatSender(async (opts) => {
        if (this.resolveDeliveryChannel() === "web_browser") {
          const fillOnly = this.configManager.config.feishuCopilot.webAutoFillOnly;
          const res = await this.webSender.sendMessageToChat({
            chatId: opts.chatId,
            chatName: opts.chatName,
            senderName: opts.senderName ?? "",
            chatType: opts.chatType,
            text: opts.text,
            fillOnly,
          });
          return `${res.filledOnly ? "web_fill" : "web"}_${res.strategy}_${Date.now()}`;
        }
        return this.feishuUser.sendChatMessageAsUser(opts.chatId, opts.text, crypto.randomUUID());
      });
    }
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

  getFocusState(now: Date = new Date()): CopilotFocusState {
    const untilMs = this.storage.getKv<number>(FOCUS_UNTIL_KV_KEY);
    const validUntil = typeof untilMs === "number" && Number.isFinite(untilMs) ? untilMs : null;
    if (validUntil && validUntil <= now.getTime()) {
      this.storage.deleteKv(FOCUS_UNTIL_KV_KEY);
    }
    return evaluateCopilotFocusState(this.configManager.config.feishuCopilot, validUntil, now);
  }

  setFocusMute(minutes: number): CopilotFocusState {
    const clean = Number.isFinite(minutes) ? Math.round(minutes) : 0;
    if (clean <= 0) {
      this.storage.deleteKv(FOCUS_UNTIL_KV_KEY);
    } else {
      const clamped = Math.min(24 * 60, clean);
      this.storage.setKv(FOCUS_UNTIL_KV_KEY, Date.now() + clamped * 60_000);
    }
    const state = this.getFocusState();
    this.bus.emit({ type: "copilot", data: { event: "focus_updated", focus: state } });
    return state;
  }

  /**
   * Read upcoming primary-calendar events safely (with 2-minute cache).
   * Returns `{ events: [], connected: false }` if user OAuth lacks calendar scope.
   */
  async loadUpcomingCalendarEventsSafe(
    days = 3,
    now = new Date(),
    forceRefresh = false,
  ): Promise<{ events: FeishuCalendarEventItem[]; connected: boolean }> {
    const auth = this.feishuUser.getSafeStatus();
    if (!auth.authorized || !auth.tokenValid || !auth.canReadCalendarViaOpenApi) {
      return { events: [], connected: false };
    }
    const clampedDays = Math.max(1, Math.min(7, Math.round(days)));
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const endMs = dayStart + clampedDays * 86_400_000;
    if (
      !forceRefresh &&
      this.calendarCache &&
      this.calendarCache.days >= clampedDays &&
      Date.now() - this.calendarCache.fetchedAtMs < 2 * 60_000
    ) {
      const filtered = this.calendarCache.events.filter(
        (ev) => ev.endMs > dayStart && ev.startMs < endMs,
      );
      return { events: filtered, connected: true };
    }
    try {
      const events = await this.feishuUser.listCalendarEvents(dayStart, endMs);
      this.calendarCache = { days: clampedDays, fetchedAtMs: Date.now(), events };
      return { events, connected: true };
    } catch {
      return { events: [], connected: false };
    }
  }

  async buildCalendarContextForMessage(
    messageText: string,
    now = new Date(),
  ): Promise<{ promptBlock: string; eventCount: number; used: boolean }> {
    const cfg = this.configManager.config.feishuCopilot;
    if (!cfg.calendarAwareDrafts) {
      return { promptBlock: "", eventCount: 0, used: false };
    }
    const intent = detectSchedulingIntent(messageText);
    if (!intent.needed) {
      return { promptBlock: "", eventCount: 0, used: false };
    }
    const { events, connected } = await this.loadUpcomingCalendarEventsSafe(
      intent.lookaheadDays,
      now,
    );
    if (!connected) {
      return { promptBlock: "", eventCount: 0, used: false };
    }
    const promptBlock = formatCalendarPromptBlock(events, {
      now,
      lookaheadDays: intent.lookaheadDays,
      workStart: cfg.quietWorkStart || "09:30",
      workEnd: cfg.quietWorkEnd || "19:00",
    });
    return { promptBlock, eventCount: events.length, used: true };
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
      focus: this.getFocusState(),
      lastScanAt: this.lastScanAt,
      lastScanSummary: this.lastScanSummary,
      lastDigestAt: this.lastDigestAt,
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
      "im.message.receive_v1": async (raw: unknown) => {
        void this.handleWsMessageReceive(raw).catch(() => {});
      },
    });

    const client = new lark.WSClient({
      appId: feishuCfg.appId,
      appSecret: feishuCfg.appSecret,
      domain: feishuCfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.warn,
      autoReconnect: true,
      handshakeTimeoutMs: 15_000,
      wsConfig: { pingTimeout: 15 },
      onReady: () => {
        if (this.wsClient !== client) return;
        this.wsState = "connected";
        this.wsError = null;
        this.bus.emit({ type: "copilot", data: { event: "ws_state", wsState: "connected" } });
      },
      onReconnecting: () => {
        if (this.wsClient !== client) return;
        this.wsState = "reconnecting";
        this.bus.emit({ type: "copilot", data: { event: "ws_state", wsState: "reconnecting" } });
      },
      onReconnected: () => {
        if (this.wsClient !== client) return;
        this.wsState = "connected";
        this.wsError = null;
        this.bus.emit({ type: "copilot", data: { event: "ws_state", wsState: "connected" } });
      },
      onError: (err: Error) => {
        if (this.wsClient !== client) return;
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
      if (this.wsClient !== client) return;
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

  async shutdown(): Promise<void> {
    this.stopWsClient();
    this.feishuUser.dispose();
    await this.webSender.close().catch(() => {});
  }

  // ---- Real-time WSClient handler for im.message.receive_v1 (/ai commands) ----

  async handleWsMessageReceive(raw: unknown): Promise<void> {
    if (!this.aiCommands || !this.configManager.config.aiCommand.enabled) return;

    const outer = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const evt = (
      outer.event && typeof outer.event === "object" ? outer.event : outer
    ) as Record<string, unknown>;

    const sender = (evt.sender ?? {}) as Record<string, unknown>;
    const senderIdObj = (sender.sender_id ?? {}) as Record<string, unknown>;
    const senderOpenId = String(senderIdObj.open_id ?? "");
    const senderType = String(sender.sender_type ?? "");
    if (senderType && senderType !== "user") return;

    // Strict owner guard: only allow the authorized user to trigger /ai commands
    const authStatus = this.feishuUser.getSafeStatus();
    const feishuCfg = this.configManager.config.feishu;
    const expectedOpenId =
      authStatus.openId ||
      (feishuCfg.receiveIdType === "open_id" ? feishuCfg.receiveId.trim() : "");
    if (!expectedOpenId || !senderOpenId || senderOpenId !== expectedOpenId) {
      return;
    }

    const msg = (evt.message ?? {}) as Record<string, unknown>;
    const messageId = String(msg.message_id ?? "").trim();
    const chatId = String(msg.chat_id ?? "").trim();
    if (!messageId || !chatId) return;

    const msgType = String(msg.message_type ?? "text");
    const rawContent = String(msg.content ?? "");
    const rawMentions = Array.isArray(msg.mentions) ? msg.mentions : [];
    const mentions: FeishuMessageMention[] = rawMentions
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      .map((m) => {
        const idObj = (m.id && typeof m.id === "object" ? m.id : {}) as Record<string, unknown>;
        return {
          key: String(m.key ?? ""),
          id: String(idObj.open_id ?? m.id ?? ""),
          idType: idObj.open_id ? "open_id" : "",
          name: String(m.name ?? ""),
        };
      });

    const text = parseFeishuMessageContent(msgType, rawContent, mentions);
    const parsed = parseAiCommandText(text, this.configManager.config.aiCommand.prefix);
    if (!parsed.matched) return;

    const chatType: CopilotChatType = String(msg.chat_type ?? "") === "group" ? "group" : "p2p";
    const isBotDm = chatType === "p2p";
    const recentSameChatDraft = !isBotDm
      ? this.storage.listCopilotDrafts({ chatId, limit: 1 })[0]
      : undefined;

    await this.aiCommands.enqueueCommand({
      feishuMessageId: messageId,
      sourceChannel: "ws_event",
      chatId,
      chatName: isBotDm ? "CyberStar 机器人" : recentSameChatDraft?.chatName || chatId,
      chatType,
      isBotDm,
      parentMessageId: String(msg.parent_id ?? ""),
      rootMessageId: String(msg.root_id ?? ""),
      rawText: text,
      sendCard: true,
    });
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

    // Fail-closed owner guard: require a known owner open_id AND matching operator open_id
    const authStatus = this.feishuUser.getSafeStatus();
    const feishuCfg = this.configManager.config.feishu;
    const expectedOpenId =
      authStatus.openId ||
      (feishuCfg.receiveIdType === "open_id" ? feishuCfg.receiveId.trim() : "");
    if (!expectedOpenId || !operatorOpenId || operatorOpenId !== expectedOpenId) {
      return {
        toast: { type: "warning", content: "仅限本人账号操作该副驾草稿卡片" },
      };
    }

    const actionKind =
      String(actionValue.action ?? "") ||
      (actionName.startsWith("btn_aicmd_commit_") || "commit_message" in formValue
        ? "ai_cmd_commit"
        : actionName.startsWith("btn_aicmd_reply_") || "chat_reply_text" in formValue
          ? "ai_cmd_notify_chat"
          : actionName.startsWith("btn_send_") || "reply_text" in formValue
            ? "send_reply"
            : "");

    // Handle interactive Memory commitment closure / snooze actions on Morning Briefing & Recap cards
    if (actionKind === "memory_mark_done" || actionKind === "memory_snooze_tomorrow") {
      if (!this.memory) {
        return { toast: { type: "error", content: "数字记忆模块未启用" } };
      }
      const memoryId = Number(actionValue.memoryId ?? 0);
      if (!Number.isFinite(memoryId) || memoryId <= 0) {
        return { toast: { type: "error", content: "无效的待办 ID" } };
      }
      const cardKind = String(actionValue.cardKind ?? "recap") === "morning" ? "morning" : "recap";
      const updated =
        actionKind === "memory_mark_done"
          ? this.memory.markCommitmentDone(memoryId)
          : this.memory.snoozeCommitmentToTomorrow(memoryId);
      if (!updated) {
        return { toast: { type: "warning", content: `未找到待办 #${memoryId}` } };
      }

      const { host, port } = this.configManager.config.server;
      const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      const consoleUrl = `http://${safeHost}:${port}`;

      const refreshedCard =
        cardKind === "morning"
          ? FeishuClient.buildMorningBriefingCard(
              this.memory.buildMorningBriefing({
                ...(await (async () => {
                  const cal = await this.loadUpcomingCalendarEventsSafe(1);
                  return { todayEvents: cal.events, calendarConnected: cal.connected };
                })()),
              }),
              { consoleUrl },
            )
          : FeishuClient.buildMemoryRecapCard(this.memory.buildDailyRecap(), { consoleUrl });

      return {
        toast: {
          type: actionKind === "memory_mark_done" ? "success" : "info",
          content:
            actionKind === "memory_mark_done"
              ? `✅ 已闭环待办：${updated.title.slice(0, 32)}`
              : `⏰ 已顺延至明天提醒：${updated.title.slice(0, 32)}`,
        },
        card: {
          type: "raw",
          data: refreshedCard,
        },
      };
    }

    // Handle /ai command card actions
    if (actionKind.startsWith("ai_cmd_")) {
      if (!this.aiCommands) {
        return { toast: { type: "error", content: "/ai 代码执行模块未启用" } };
      }

      let commandId = Number(actionValue.commandId ?? 0);
      if (!Number.isFinite(commandId) || commandId <= 0) {
        const m = actionName.match(/^btn_aicmd_(?:commit|reply)_(\d+)$/);
        if (m) commandId = Number(m[1]);
      }
      let cmd = commandId > 0 ? this.storage.getAiCommand(commandId) : null;
      if (!cmd && cardMessageId) {
        cmd = this.storage.getAiCommandByCardMessageId(cardMessageId);
      }
      if (!cmd) {
        return { toast: { type: "error", content: "未找到对应的 /ai 任务记录" } };
      }
      if (cardMessageId && cmd.cardMessageId && cardMessageId !== cmd.cardMessageId) {
        return { toast: { type: "warning", content: "卡片与目标 /ai 任务不匹配，已拒绝操作" } };
      }

      if (actionKind === "ai_cmd_cancel") {
        const updated = await this.aiCommands.cancelCommand(cmd.id, { skipPatchCard: true });
        return {
          toast: { type: "info", content: `已取消 /ai 任务 #${cmd.id}` },
          card: {
            type: "raw",
            data: FeishuClient.buildAiCommandCard(updated, feishuCfg.domain),
          },
        };
      }

      if (actionKind === "ai_cmd_retry") {
        const reset = await this.aiCommands.retryCommand(cmd.id);
        return {
          toast: { type: "info", content: `已重新启动 /ai 任务 #${cmd.id}...` },
          card: {
            type: "raw",
            data: FeishuClient.buildAiCommandCard(reset, feishuCfg.domain),
          },
        };
      }

      if (actionKind === "ai_cmd_revert") {
        try {
          const updated = await this.aiCommands.revertCommand(cmd.id, { skipPatchCard: true });
          return {
            toast: { type: "info", content: `已撤销任务 #${cmd.id} 的代码改动` },
            card: {
              type: "raw",
              data: FeishuClient.buildAiCommandCard(updated, feishuCfg.domain),
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { toast: { type: "error", content: `撤销失败：${msg.slice(0, 60)}` } };
        }
      }

      if (actionKind === "ai_cmd_commit" || actionKind === "ai_cmd_commit_local") {
        const submittedMsg =
          typeof formValue.commit_message === "string" ? formValue.commit_message.trim() : "";
        const finalMsg = submittedMsg || cmd.commitMessage;
        const push = actionKind === "ai_cmd_commit";

        const committing = this.storage.updateAiCommand(cmd.id, {
          status: "committing",
          commitMessage: finalMsg,
          errorMessage: "",
        })!;
        this.bus.emit({ type: "ai_command", data: { event: "updated", command: committing } });
        // Run git/svn commit asynchronously to stay well under Feishu's 3-second callback SLA
        void this.aiCommands
          .commitCommand(cmd.id, { commitMessage: finalMsg, push })
          .catch(() => {});
        return {
          toast: {
            type: "info",
            content:
              cmd.vcsType === "svn"
                ? "正在执行 SVN Commit..."
                : push
                  ? "正在执行 Commit 并 Push..."
                  : "正在执行本地 Commit...",
          },
          card: {
            type: "raw",
            data: FeishuClient.buildAiCommandCard(committing, feishuCfg.domain),
          },
        };
      }

      if (actionKind === "ai_cmd_push") {
        void this.aiCommands.pushCommand(cmd.id).catch(() => {});
        return {
          toast: { type: "info", content: "正在推送本地提交到远端 (git push)..." },
        };
      }

      if (actionKind === "ai_cmd_notify_chat") {
        const submittedReply =
          typeof formValue.chat_reply_text === "string" ? formValue.chat_reply_text.trim() : "";
        const finalReply = submittedReply || cmd.suggestedChatReply;
        if (!finalReply.trim()) {
          return { toast: { type: "warning", content: "回复内容不能为空" } };
        }
        if (this.resolveDeliveryChannel() === "web_browser") {
          void this.aiCommands.notifyLinkedChat(cmd.id, finalReply).catch(() => {});
          return {
            toast: {
              type: "info",
              content: `正在通过飞书网页版发送修复结果到「${cmd.linkedChatName || "原会话"}」...`,
            },
          };
        }
        try {
          const updated = await this.aiCommands.notifyLinkedChat(cmd.id, finalReply, {
            skipPatchCard: true,
          });
          return {
            toast: {
              type: "success",
              content: `已同步修复结果到「${cmd.linkedChatName || "原会话"}」`,
            },
            card: {
              type: "raw",
              data: FeishuClient.buildAiCommandCard(updated, feishuCfg.domain),
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { toast: { type: "error", content: `同步失败：${msg.slice(0, 60)}` } };
        }
      }
    }

    if (actionKind === "dismiss_digest") {
      const rawIds = String(actionValue.draftIds ?? "")
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
      const updatedList: CopilotDraftRecord[] = [];
      for (const id of rawIds) {
        const d = this.storage.getCopilotDraft(id);
        if (!d) continue;
        const u =
          d.status === "pending"
            ? this.storage.updateCopilotDraft(id, {
                status: "dismissed",
                digestState: "sent",
                errorMessage: "",
              })!
            : d;
        updatedList.push(u);
      }
      this.bus.emit({ type: "copilot", data: { event: "digest_dismissed", draftIds: rawIds } });
      const { host, port } = this.configManager.config.server;
      const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      return {
        toast: { type: "info", content: `已忽略汇总中的 ${updatedList.length} 条低优消息` },
        card: {
          type: "raw",
          data: FeishuClient.buildCopilotDigestCard(updatedList, {
            consoleUrl: `http://${safeHost}:${port}`,
            dismissed: true,
          }),
        },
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
    if (cardMessageId && draft.cardMessageId && cardMessageId !== draft.cardMessageId) {
      return {
        toast: { type: "warning", content: "卡片与目标副驾草稿不匹配，已拒绝操作" },
      };
    }

    if (actionKind === "investigate") {
      if (!this.investigator) {
        return { toast: { type: "warning", content: "本地工程排查引擎未启用" } };
      }
      void this.investigateAndPatchDraft(draft.id).catch(() => {});
      return {
        toast: { type: "info", content: "正在只读排查本地关联工程并更新卡片..." },
      };
    }

    if (actionKind === "rewrite") {
      const rawStyle = String(actionValue.style ?? "");
      const style: CopilotRewriteStyle =
        rawStyle === "concise" || rawStyle === "polite" || rawStyle === "defer"
          ? rawStyle
          : "concise";
      const styleMeta = getRewriteStyleMeta(style);

      // If LLM is enabled, run asynchronously to stay well under Feishu's 3-second callback timeout,
      // then patch the card in-place with the newly generated draft.
      if (this.ai.isReady()) {
        void this.regenerateDraft(draft.id, undefined, style).catch(() => {});
        return {
          toast: { type: "info", content: `正在按「${styleMeta.label}」风格重写草稿...` },
        };
      }

      const updated = await this.regenerateDraft(draft.id, undefined, style, {
        skipPatchCard: true,
      });
      return {
        toast: { type: "success", content: `已切换为「${styleMeta.label}」风格草稿` },
        card: {
          type: "raw",
          data: FeishuClient.buildCopilotDraftCard(updated, feishuCfg.domain),
        },
      };
    }

    if (actionKind === "react") {
      const rawEmoji = String(actionValue.emojiType ?? "THUMBSUP").trim();
      const normEmoji = normalizeFeishuEmojiType(rawEmoji) || rawEmoji;
      const preset = getFeishuReactionPreset(normEmoji);
      const isSim = draft.feishuMessageId.startsWith("sim_");
      try {
        const updated = await this.reactToDraft(draft.id, normEmoji, { skipPatchCard: true });
        const display = preset ? `${preset.emoji} ${preset.label}` : normEmoji;
        return {
          toast: {
            type: "success",
            content: isSim ? `演练成功：已模拟表情回复 ${display}` : `已表情回复 ${display}`,
          },
          card: {
            type: "raw",
            data: FeishuClient.buildCopilotDraftCard(updated, feishuCfg.domain),
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          toast: { type: "error", content: `表情回复失败：${errMsg.slice(0, 60)}` },
        };
      }
    }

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
        if (this.inFlightDraftOps.has(draft.id) || draft.status === "sending") {
          return {
            toast: { type: "info", content: "该草稿正在发送中，请勿重复点击" },
          };
        }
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

  private deterministicUuid(seed: string): string {
    const h = crypto.createHash("sha256").update(seed).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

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
    if (this.inFlightDraftOps.has(draftId)) {
      throw new Error(`草稿 #${draftId} 正在发送中，请勿重复操作`);
    }

    const replyText = (customReplyText ?? draft.editedReply ?? draft.suggestedReply).trim();
    if (!replyText) {
      throw new Error("回复内容不能为空");
    }

    this.inFlightDraftOps.add(draftId);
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
        const uuid = this.deterministicUuid(`draft_reply:${draft.id}:${replyText}`);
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
              this.deterministicUuid(`draft_chat:${draft.id}:${replyText}`),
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
      if (this.memory) {
        void this.memory.onReplySent(updated).catch(() => {});
      }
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
    } finally {
      this.inFlightDraftOps.delete(draftId);
    }
  }

  async reactToDraft(
    draftId: number,
    emojiType: string,
    opts: { skipPatchCard?: boolean } = {},
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    if (draft.status === "sent" && draft.reactionSent) {
      return draft;
    }
    if (this.inFlightDraftOps.has(draftId)) {
      throw new Error(`草稿 #${draftId} 正在处理中，请勿重复点击`);
    }
    const normalized = normalizeFeishuEmojiType(emojiType) || emojiType.trim();
    if (!normalized) {
      throw new Error("请选择有效的表情类型");
    }

    this.inFlightDraftOps.add(draftId);
    try {
      const isSimulated = draft.feishuMessageId.startsWith("sim_");
      let replyMessageId = "";

      if (isSimulated) {
        replyMessageId = `sim_reaction_${normalized}_${crypto.randomBytes(4).toString("hex")}`;
      } else {
        const res = await this.feishuUser.addMessageReactionAsUser(
          draft.feishuMessageId,
          normalized,
        );
        replyMessageId = `reaction_${res.emojiType}_${res.reactionId || Date.now()}`;
      }

      const updated = this.storage.updateCopilotDraft(draft.id, {
        reactionSent: normalized,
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
          // Non-fatal: reaction already added cleanly
        }
      }

      this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
      return updated;
    } finally {
      this.inFlightDraftOps.delete(draftId);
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
    rewriteStyle?: CopilotRewriteStyle,
    opts: { skipPatchCard?: boolean } = {},
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }

    const memCtx = this.memory?.buildDraftMemoryContext({
      chatId: draft.chatId,
      chatName: draft.chatName,
      chatType: draft.chatType,
      senderName: draft.senderName,
      messageText: draft.originalText,
    });

    const aiRes = await this.ai.draftFeishuReply({
      chatName: draft.chatName,
      chatType: draft.chatType,
      senderName: draft.senderName,
      messageText: draft.originalText,
      urgentKeywords: this.configManager.config.filters.urgentKeywords,
      customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
      extraInstruction,
      rewriteStyle,
      memoryContext: memCtx?.promptBlock,
      enableEmojiReactions: this.configManager.config.feishuCopilot.enableEmojiReactions,
    });

    const updated = this.storage.updateCopilotDraft(draft.id, {
      urgency: aiRes.urgency,
      aiSummary: aiRes.summary,
      aiReason: aiRes.reason,
      suggestedReply: aiRes.suggestedReply,
      suggestedReaction: aiRes.suggestedReaction ?? "",
      editedReply: "",
      status: draft.status === "sent" ? "sent" : "pending",
      errorMessage: "",
    })!;

    if (
      !opts.skipPatchCard &&
      updated.cardMessageId &&
      updated.status === "pending" &&
      this.feishu.isConfigured()
    ) {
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

  async investigateAndPatchDraft(draftId: number): Promise<CopilotDraftRecord | null> {
    if (!this.investigator) return null;
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) return null;

    const inv = await this.investigator.investigate({
      question: draft.originalText,
      chatName: draft.chatName,
      senderName: draft.senderName,
      maxSteps: 6,
    });
    if (!inv.ok) {
      return draft;
    }

    const locText =
      inv.locations.length > 0
        ? ` · 定位：${inv.locations
            .slice(0, 2)
            .map((l) => `${l.project}/${l.relPath}:${l.line}`)
            .join("、")}`
        : "";
    const projNames = inv.projectsInspected.map((p) => p.name).join("、");
    const updated = this.storage.updateCopilotDraft(draft.id, {
      aiSummary: inv.summary || draft.aiSummary,
      aiReason: `🔍 已查本地工程 ${projNames}（${inv.steps.length}步）${locText}`,
      suggestedReply: inv.suggestedReply || draft.suggestedReply,
      editedReply: "",
    });
    if (!updated) return null;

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

  /**
   * Flush all queued low-urgency drafts into a single batched Feishu Digest card.
   */
  async flushLowUrgencyDigest(opts: { dryRun?: boolean } = {}): Promise<{
    ok: boolean;
    count: number;
    cardMessageId: string;
    message: string;
  }> {
    if (this.digestFlushInFlight) {
      return this.digestFlushInFlight;
    }
    this.digestFlushInFlight = this.doFlushLowUrgencyDigest(opts).finally(() => {
      this.digestFlushInFlight = null;
    });
    return this.digestFlushInFlight;
  }

  private async doFlushLowUrgencyDigest(opts: { dryRun?: boolean } = {}): Promise<{
    ok: boolean;
    count: number;
    cardMessageId: string;
    message: string;
  }> {
    const queued = this.storage.listQueuedDigestDrafts(30);
    if (queued.length === 0) {
      return {
        ok: true,
        count: 0,
        cardMessageId: "",
        message: "当前没有待汇总的低优未读消息",
      };
    }

    let cardMessageId = "";
    const { host, port } = this.configManager.config.server;
    const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    if (!opts.dryRun && this.feishu.canSend()) {
      if (this.configManager.config.feishuCopilot.wsCallbacksEnabled) {
        this.ensureWsConnected();
      }
      const card = FeishuClient.buildCopilotDigestCard(queued, {
        consoleUrl: `http://${safeHost}:${port}`,
      });
      cardMessageId = await this.feishu.sendCard(card);
    }

    for (const d of queued) {
      this.storage.updateCopilotDraft(d.id, {
        digestState: "sent",
        ...(cardMessageId && !d.cardMessageId ? { cardMessageId } : {}),
      });
    }

    this.lastDigestMs = Date.now();
    this.lastDigestAt = new Date(this.lastDigestMs).toISOString();
    this.bus.emit({
      type: "copilot",
      data: { event: "digest_flushed", count: queued.length, cardMessageId },
    });

    return {
      ok: true,
      count: queued.length,
      cardMessageId,
      message: `已将 ${queued.length} 条低优未读合并推送为 1 张汇总摘要卡`,
    };
  }

  pruneExpiredDrafts(): { deletedDrafts: number; retentionHours: number } {
    const cfg = this.configManager.config.feishuCopilot;
    const retentionHours = cfg.draftRetentionHours;
    if (retentionHours <= 0) {
      return { deletedDrafts: 0, retentionHours: 0 };
    }
    const minSeenHours = Math.max(168, Math.ceil(cfg.lookbackMinutes / 60) + 2);
    const { deletedDrafts } = this.storage.pruneExpiredCopilotDrafts(
      retentionHours,
      minSeenHours,
    );
    if (deletedDrafts > 0) {
      this.bus.emit({
        type: "copilot",
        data: { event: "drafts_pruned", deleted: deletedDrafts, retentionHours },
      });
    }
    return { deletedDrafts, retentionHours };
  }

  // ---- Unread message scanner (User identity: covers all P2P & groups without bot membership) ----

  private async resolveBotOpenId(): Promise<string> {
    const feishuCfg = this.configManager.config.feishu;
    const fp = `${feishuCfg.domain}:${feishuCfg.appId}`;
    if (this.cachedBotOpenId && this.cachedBotFingerprint === fp) {
      return this.cachedBotOpenId;
    }
    this.cachedBotOpenId = "";
    this.cachedBotFingerprint = fp;
    if (!this.feishu.isConfigured()) return "";
    const info = await this.feishu.verifyBot();
    if (info.ok && info.botOpenId) {
      this.cachedBotOpenId = info.botOpenId;
    }
    return this.cachedBotOpenId;
  }

  async scanUnreadMessages(opts: { dryRun?: boolean; signal?: AbortSignal } = {}): Promise<CopilotScanResult> {
    const wantDryRun = Boolean(opts.dryRun);
    if (this.scanInFlight) {
      if (this.scanInFlight.dryRun === wantDryRun) {
        return this.scanInFlight.promise;
      }
      // Wait for prior scan with different mode to settle before running requested mode
      await this.scanInFlight.promise.catch(() => {});
    }
    const promise = this.doScanUnreadMessages(opts).finally(() => {
      if (this.scanInFlight?.promise === promise) {
        this.scanInFlight = null;
      }
    });
    this.scanInFlight = { dryRun: wantDryRun, promise };
    return promise;
  }

  private async doScanUnreadMessages(opts: { dryRun?: boolean; signal?: AbortSignal }): Promise<CopilotScanResult> {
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
    this.pruneExpiredDrafts();
    const types: CopilotChatType[] = [];
    if (cfg.includeP2P) types.push("p2p");
    if (cfg.includeGroups) types.push("group");
    if (types.length === 0) types.push("p2p", "group");

    const botOpenId = await this.resolveBotOpenId();
    const ignoredSet = new Set(cfg.ignoredChatIds.map((s) => s.trim()).filter(Boolean));
    const aiCmdEnabled = Boolean(this.aiCommands && this.configManager.config.aiCommand.enabled);
    const reactionRecallEnabled = Boolean(cfg.reactionRecallEnabled && auth.openId);
    const recallEmoji =
      normalizeFeishuEmojiType(cfg.reactionRecallEmoji) ||
      cfg.reactionRecallEmoji.trim() ||
      "Typing";
    const recallPreset = getFeishuReactionPreset(recallEmoji);
    const recallLabel = recallPreset ? `${recallPreset.emoji} ${recallPreset.label}` : recallEmoji;

    const keepMutedLimit =
      cfg.excludeMuted && (cfg.scanMutedForMentions || aiCmdEnabled || reactionRecallEnabled) && cfg.includeGroups
        ? Math.min(20, Math.max(cfg.maxChatsPerScan, 10))
        : 0;

    const chats = await this.feishuUser.listUserChats({
      types,
      pageSize: cfg.maxChatsPerScan,
      excludeMuted: cfg.excludeMuted,
      keepMutedLimit,
    });

    const eligibleChats = chats.filter(
      (c) => !ignoredSet.has(c.chatId) && (!botOpenId || c.p2pTargetId !== botOpenId),
    );
    const botDmChats = chats.filter(
      (c) => !ignoredSet.has(c.chatId) && Boolean(botOpenId && c.p2pTargetId === botOpenId),
    );

    const lookbackStartMs = Date.now() - cfg.lookbackMinutes * 60_000;
    const aiCmdCfg = this.configManager.config.aiCommand;
    let commandCutoffMs = Date.now();
    if (this.aiCommands && aiCmdCfg.enabled) {
      let baselineMs = this.storage.getKv<number>(AI_COMMAND_BASELINE_KV, null);
      if (!baselineMs || !Number.isFinite(baselineMs)) {
        // 2-minute grace window on first activation: catches just-sent /ai messages & tests, skips ancient history
        baselineMs = Date.now() - 2 * 60_000;
        this.storage.setKv(AI_COMMAND_BASELINE_KV, baselineMs);
      }
      commandCutoffMs = Math.max(baselineMs, Date.now() - aiCmdCfg.lookbackMinutes * 60_000);
    }

    let recallBaselineMs = Date.now();
    if (reactionRecallEnabled) {
      let storedRecallBaseline = this.storage.getKv<number>(REACTION_RECALL_BASELINE_KV, null);
      if (!storedRecallBaseline || !Number.isFinite(storedRecallBaseline)) {
        // 2-minute grace window on first activation: skips old historical reactions, catches just-clicked reactions & tests
        storedRecallBaseline = Date.now() - 2 * 60_000;
        this.storage.setKv(REACTION_RECALL_BASELINE_KV, storedRecallBaseline);
      }
      recallBaselineMs = storedRecallBaseline;
    }

    let aiCommandsTriggered = 0;
    const detectSelfAiCommands = async (
      chat: (typeof chats)[number],
      asc: FeishuUserMessageItem[],
      isBotDm: boolean,
    ) => {
      if (!this.aiCommands || !aiCmdCfg.enabled || !auth.openId) return;
      for (let i = 0; i < asc.length; i++) {
        const m = asc[i];
        if (m.deleted || m.msgType === "system" || !m.text.trim()) continue;
        if (m.senderId !== auth.openId) continue;
        if (m.createdAtMs < commandCutoffMs) continue;
        if (this.storage.hasAiCommandByMessageId(m.messageId)) continue;
        if (!parseAiCommandText(m.text, aiCmdCfg.prefix).matched) continue;

        const recentMessages = asc
          .slice(Math.max(0, i - 8), i)
          .filter((prev) => !prev.deleted && prev.msgType !== "system" && prev.text.trim())
          .map((prev) => ({
            senderName: prev.senderName || (prev.senderId === auth.openId ? "我" : "对方"),
            text: prev.text,
            isSelf: prev.senderId === auth.openId,
          }));

        const created = await this.aiCommands.enqueueCommand({
          feishuMessageId: m.messageId,
          sourceChannel: "polling",
          chatId: chat.chatId,
          chatName: isBotDm ? "CyberStar 机器人" : chat.name,
          chatType: chat.chatType,
          isBotDm,
          parentMessageId: m.parentId,
          rootMessageId: m.rootId,
          rawText: m.text,
          recentMessages,
          sendCard: !opts.dryRun,
          dryRun: opts.dryRun,
        });
        if (created) {
          aiCommandsTriggered += 1;
        }
      }
    };

    const isMentionHit = (m: FeishuUserMessageItem): boolean =>
      Boolean(m.mentionedMe || (cfg.includeMentionAll && m.mentionedAll));

    type ChatCandidate = {
      chat: (typeof eligibleChats)[number];
      allRecent: FeishuUserMessageItem[];
      candidates: FeishuUserMessageItem[];
      hasMentionCandidate: boolean;
    };

    const chatCandidates: ChatCandidate[] = [];
    const allCandidateIds: string[] = [];
    const reactionProbeChats: Array<{
      chat: (typeof eligibleChats)[number];
      asc: FeishuUserMessageItem[];
      probeMessages: FeishuUserMessageItem[];
    }> = [];
    const allReactionProbeIds: string[] = [];

    // Fetch recent messages across eligible chats in bounded parallel waves (5 at a time)
    // so scanning separated P2P + unmuted/muted groups completes in ~2s instead of ~10s.
    const fetchedChats: Array<{
      chat: (typeof eligibleChats)[number];
      asc: FeishuUserMessageItem[];
    }> = [];
    let fatalScopeErr: unknown = null;
    const chatWaveSize = 5;
    for (let i = 0; i < eligibleChats.length && !fatalScopeErr; i += chatWaveSize) {
      const wave = eligibleChats.slice(i, i + chatWaveSize);
      const waveResults = await Promise.all(
        wave.map(async (chat) => {
          try {
            const rootMsgs = await this.feishuUser.listChatMessages(chat.chatId, {
              pageSize: cfg.messagesPerChat,
              onlyThreadRoots: !cfg.includeThreadReplies,
            });
            const msgById = new Map<string, FeishuUserMessageItem>();
            for (const m of rootMsgs) {
              msgById.set(m.messageId, m);
            }
            if (cfg.includeThreadReplies) {
              const threadIds = Array.from(
                new Set(rootMsgs.map((m) => m.threadId).filter(Boolean)),
              ).slice(0, 4);
              for (const tid of threadIds) {
                try {
                  const threadMsgs = await this.feishuUser.listThreadMessages(tid, chat.chatId, {
                    pageSize: 10,
                  });
                  for (const tm of threadMsgs) {
                    if (!msgById.has(tm.messageId)) {
                      msgById.set(tm.messageId, tm);
                    }
                  }
                } catch {
                  // Ignore per-thread fetch errors so other messages remain unaffected
                }
              }
            }
            const asc = Array.from(msgById.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
            return { chat, asc };
          } catch (err) {
            if (err instanceof FeishuAPIError && (err.code === 99991679 || err.code === 99991672)) {
              fatalScopeErr = err;
            }
            return null;
          }
        }),
      );
      for (const r of waveResults) {
        if (r) fetchedChats.push(r);
      }
    }
    if (fatalScopeErr) {
      throw fatalScopeErr;
    }

    for (const { chat, asc } of fetchedChats) {
      await detectSelfAiCommands(chat, asc, false);

      if (reactionRecallEnabled) {
        const probeMessages = asc.filter((m) => {
          if (m.deleted || m.msgType === "system" || !m.text.trim()) return false;
          if (botOpenId && m.senderId === botOpenId) return false;
          // Skip messages that already have an active pushed pending draft
          const existing = this.storage.getCopilotDraftByMessageId(m.messageId);
          if (existing && existing.status === "pending" && existing.digestState !== "queued") {
            return false;
          }
          return true;
        });
        if (probeMessages.length > 0) {
          reactionProbeChats.push({ chat, asc, probeMessages });
          for (const pm of probeMessages) allReactionProbeIds.push(pm.messageId);
        }
      }

      const candidates = asc.filter((m) => {
        if (m.deleted) return false;
        if (m.msgType === "system") return false;
        if (!m.text.trim()) return false;
        if (m.createdAtMs < lookbackStartMs) return false;
        if (auth.openId && m.senderId === auth.openId) return false;
        if (botOpenId && m.senderId === botOpenId) return false;
        if (this.storage.hasCopilotDraftByMessageId(m.messageId)) return false;

        const mentionHit = isMentionHit(m);
        if (m.senderType && m.senderType !== "user") {
          if (!(cfg.includeBotMentions && mentionHit)) return false;
        }
        if (chat.isMuted) {
          if (!(cfg.scanMutedForMentions && mentionHit)) return false;
        }
        return true;
      });

      if (candidates.length > 0) {
        const hasMentionCandidate = candidates.some((m) => isMentionHit(m));
        chatCandidates.push({ chat, allRecent: asc, candidates, hasMentionCandidate });
        for (const c of candidates) allCandidateIds.push(c.messageId);
      }
    }

    // Also scan P2P chat with CyberStar bot itself for user-sent /ai commands (e.g. follow-up on Draft cards)
    if (this.aiCommands && aiCmdCfg.enabled && auth.openId && botDmChats.length > 0) {
      for (const botChat of botDmChats) {
        try {
          const botMsgs = await this.feishuUser.listChatMessages(botChat.chatId, {
            pageSize: Math.min(cfg.messagesPerChat, 12),
            onlyThreadRoots: false,
          });
          const ascBot = [...botMsgs].sort((a, b) => a.createdAtMs - b.createdAtMs);
          await detectSelfAiCommands(botChat, ascBot, true);
        } catch {
          // Non-fatal: keep main copilot scan healthy
        }
      }
    }

    let unreadFound = 0;
    let draftsCreated = 0;
    let skippedByAi = 0;
    let reactionRecalled = 0;
    const createdDrafts: CopilotDraftRecord[] = [];
    const recalledMessageIds = new Set<string>();

    // Phase A: Recall read (or previously skipped) messages tagged by the user with the trigger emoji (default: Typing 敲键盘)
    if (reactionRecallEnabled && allReactionProbeIds.length > 0) {
      const reactionsMap = await this.feishuUser.batchQueryMessageReactions(
        allReactionProbeIds,
        recallEmoji,
      );

      for (const entry of reactionProbeChats) {
        if (draftsCreated >= cfg.maxNewDraftsPerScan) break;

        for (let idx = 0; idx < entry.probeMessages.length; idx++) {
          if (draftsCreated >= cfg.maxNewDraftsPerScan) break;
          const msg = entry.probeMessages[idx];
          const reactions = reactionsMap.get(msg.messageId);
          if (!reactions || reactions.length === 0) continue;

          const myReaction = reactions.find((r) => {
            if (r.operatorId !== auth.openId) return false;
            if (r.operatorType && r.operatorType !== "user") return false;
            if (r.emojiType && r.emojiType.toLowerCase() !== recallEmoji.toLowerCase()) return false;
            if (this.storage.hasRecalledReaction(r.reactionId)) return false;
            const effectiveTimeMs = r.actionTimeMs > 0 ? r.actionTimeMs : msg.createdAtMs;
            if (effectiveTimeMs < recallBaselineMs) return false;
            // Don't re-recall a draft that was already recalled and handled AFTER this reaction timestamp
            const prevDraft = this.storage.getCopilotDraftByMessageId(msg.messageId);
            if (
              prevDraft &&
              prevDraft.status === "sent" &&
              prevDraft.aiReason.includes("表情捞回]")
            ) {
              const prevHandledMs = Date.parse(prevDraft.updatedAt);
              if (Number.isFinite(prevHandledMs) && effectiveTimeMs <= prevHandledMs) {
                return false;
              }
            }
            return true;
          });
          if (!myReaction) continue;

          recalledMessageIds.add(msg.messageId);

          const ascIdx = entry.asc.findIndex((x) => x.messageId === msg.messageId);
          const contextSlice =
            ascIdx >= 0 ? entry.asc.slice(Math.max(0, ascIdx - 5), ascIdx + 1) : entry.asc.slice(-6);
          const recentContext = contextSlice.map((m) => ({
            senderName: m.senderName || (m.senderId === auth.openId ? "我" : "对方"),
            text: m.text,
            isSelf: Boolean(auth.openId && m.senderId === auth.openId),
          }));

          const memCtx = this.memory?.buildDraftMemoryContext({
            chatId: entry.chat.chatId,
            chatName: entry.chat.name,
            chatType: entry.chat.chatType,
            senderName: msg.senderName || entry.chat.name,
            messageText: msg.text,
          });
          const calCtx = await this.buildCalendarContextForMessage(msg.text);

          const memCfg = this.configManager.config.memory;
          const canAutoInvestigate = Boolean(
            this.investigator &&
              memCfg.enabled &&
              memCfg.injectProjectsIntoDrafts &&
              memCfg.autoInvestigateOnDraft &&
              (memCtx?.matchedProjects.length ?? 0) > 0 &&
              this.ai.isReady() &&
              shouldAutoInvestigateQuestion(msg.text),
          );

          let aiRes: {
            shouldNotify: boolean;
            urgency: "high" | "normal" | "low";
            summary: string;
            suggestedReply: string;
            suggestedReaction?: string;
            reason: string;
          };
          let autoInvTag = "";

          if (canAutoInvestigate && this.investigator && memCtx) {
            const inv = await this.investigator.investigate({
              question: msg.text,
              chatName: entry.chat.name,
              senderName: msg.senderName || entry.chat.name,
              projectIds: memCtx.matchedProjects.slice(0, 2).map((p) => p.project.id),
              maxSteps: 5,
            });
            if (inv.ok && inv.suggestedReply) {
              const locStr =
                inv.locations.length > 0
                  ? `（${inv.locations
                      .slice(0, 2)
                      .map((l) => `${l.relPath}:${l.line}`)
                      .join("、")}）`
                  : "";
              autoInvTag = `🔍 已自动查本地工程 ${inv.projectsInspected.map((p) => p.name).join("、")}${locStr}`;
              aiRes = {
                shouldNotify: true,
                urgency: "normal",
                summary: inv.summary || msg.text.slice(0, 50),
                suggestedReply: inv.suggestedReply,
                reason: autoInvTag,
              };
            } else {
              aiRes = await this.ai.draftFeishuReply({
                chatName: entry.chat.name,
                chatType: entry.chat.chatType,
                senderName: msg.senderName || entry.chat.name,
                messageText: msg.text,
                recentContext,
                urgentKeywords: this.configManager.config.filters.urgentKeywords,
                customSystemPrompt: cfg.systemPrompt,
                mentionHint: `用户主动给这条消息贴了「${recallLabel}」表情要求 CyberStar 捞回处理，请认真分析并起草回复`,
                memoryContext: memCtx.promptBlock,
                calendarContext: calCtx.promptBlock || undefined,
                enableEmojiReactions: cfg.enableEmojiReactions,
              });
            }
          } else {
            aiRes = await this.ai.draftFeishuReply({
              chatName: entry.chat.name,
              chatType: entry.chat.chatType,
              senderName: msg.senderName || entry.chat.name,
              messageText: msg.text,
              recentContext,
              urgentKeywords: this.configManager.config.filters.urgentKeywords,
              customSystemPrompt: cfg.systemPrompt,
              mentionHint: `用户主动给这条消息贴了「${recallLabel}」表情要求 CyberStar 捞回处理，请认真分析并起草回复`,
              memoryContext: memCtx?.promptBlock,
              calendarContext: calCtx.promptBlock || undefined,
              enableEmojiReactions: cfg.enableEmojiReactions,
            });
          }

          const recallPrefix = `[${recallLabel}·表情捞回] `;
          const projectSuffix = !autoInvTag && memCtx?.projectHint ? ` · ${memCtx.projectHint}` : "";
          const calSuffix = calCtx.used ? " · 📅 已结合飞书日程" : "";
          const finalReason = `${recallPrefix}${aiRes.reason}${projectSuffix}${calSuffix}`;
          const nowIso = new Date().toISOString();

          const existing = this.storage.getCopilotDraftByMessageId(msg.messageId);
          let draft: CopilotDraftRecord;
          if (existing) {
            draft = this.storage.updateCopilotDraft(existing.id, {
              urgency: aiRes.urgency,
              aiSummary: aiRes.summary,
              aiReason: finalReason,
              suggestedReply: aiRes.suggestedReply,
              suggestedReaction: cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
              editedReply: "",
              reactionSent: "",
              status: "pending",
              digestState: "none",
              errorMessage: "",
            })!;
          } else {
            draft = this.storage.insertCopilotDraft({
              feishuMessageId: msg.messageId,
              chatId: entry.chat.chatId,
              chatName: entry.chat.name,
              chatType: entry.chat.chatType,
              senderId: msg.senderId,
              senderName: msg.senderName || entry.chat.name,
              originalText: msg.text,
              messageCreatedAt: msg.createdAtIso,
              urgency: aiRes.urgency,
              aiSummary: aiRes.summary,
              aiReason: finalReason,
              suggestedReply: aiRes.suggestedReply,
              suggestedReaction: cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
              editedReply: "",
              cardMessageId: "",
              replyMessageId: "",
              reactionSent: "",
              status: "pending",
              digestState: "none",
              errorMessage: "",
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }

          this.storage.markCopilotMessagesSeen([msg.messageId], draft.id);
          this.storage.markReactionRecalled(myReaction.reactionId, msg.messageId, draft.id);

          if (!opts.dryRun && this.feishu.canSend()) {
            try {
              const card = FeishuClient.buildCopilotDraftCard(
                draft,
                this.configManager.config.feishu.domain,
              );
              const cardMessageId = await this.feishu.sendCard(card);
              draft = this.storage.updateCopilotDraft(draft.id, { cardMessageId }) ?? draft;
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              draft =
                this.storage.updateCopilotDraft(draft.id, {
                  errorMessage: `表情捞回卡片推送失败：${errMsg}`,
                }) ?? draft;
            }
          }

          reactionRecalled += 1;
          draftsCreated += 1;
          createdDrafts.push(draft);
          this.bus.emit({
            type: "copilot",
            data: { event: existing ? "draft_updated" : "draft_created", draft },
          });
        }
      }
    }

    // Phase B: Standard unread message scan
    if (allCandidateIds.length > 0) {
      const readMap = await this.feishuUser.batchGetReadStatus(allCandidateIds);

      // Process chats containing @me / @all hits FIRST so maxNewDraftsPerScan never crowds them out
      chatCandidates.sort((a, b) => Number(b.hasMentionCandidate) - Number(a.hasMentionCandidate));

      for (const entry of chatCandidates) {
        if (draftsCreated >= cfg.maxNewDraftsPerScan) break;

        const unreadInChat = entry.candidates.filter(
          (m) => !recalledMessageIds.has(m.messageId) && readMap.get(m.messageId) === false,
        );
        if (unreadInChat.length === 0) continue;

        unreadFound += unreadInChat.length;
        const directMentionMsgs = unreadInChat.filter((m) => m.mentionedMe);
        const mentionAllMsgs = cfg.includeMentionAll
          ? unreadInChat.filter((m) => m.mentionedAll)
          : [];
        const hasDirectMention = directMentionMsgs.length > 0;
        const hasMentionAllHit = mentionAllMsgs.length > 0;
        const isForceMention = hasDirectMention || hasMentionAllHit;

        // Anchor on the latest mention message if any, otherwise the latest unread message
        const anchor =
          (directMentionMsgs[directMentionMsgs.length - 1] ??
            mentionAllMsgs[mentionAllMsgs.length - 1]) ||
          unreadInChat[unreadInChat.length - 1];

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

        const mentionHint = hasDirectMention
          ? `对方在消息中明确 @了用户本人${entry.chat.isMuted ? "（免打扰群因 @我 强制放行）" : ""}`
          : hasMentionAllHit
            ? `对方在消息中 @了所有人${entry.chat.isMuted ? "（免打扰群因 @所有人 放行）" : ""}`
            : "";

        const memCtx = this.memory?.buildDraftMemoryContext({
          chatId: entry.chat.chatId,
          chatName: entry.chat.name,
          chatType: entry.chat.chatType,
          senderName: anchor.senderName || entry.chat.name,
          messageText: combinedText,
        });

        const memCfg = this.configManager.config.memory;
        const canAutoInvestigate = Boolean(
          this.investigator &&
            memCfg.enabled &&
            memCfg.injectProjectsIntoDrafts &&
            memCfg.autoInvestigateOnDraft &&
            (memCtx?.matchedProjects.length ?? 0) > 0 &&
            this.ai.isReady() &&
            shouldAutoInvestigateQuestion(combinedText),
        );

        let aiRes: {
          shouldNotify: boolean;
          urgency: "high" | "normal" | "low";
          summary: string;
          suggestedReply: string;
          suggestedReaction?: string;
          reason: string;
        };
        let autoInvTag = "";
        const calCtx = await this.buildCalendarContextForMessage(combinedText);

        if (canAutoInvestigate && this.investigator && memCtx) {
          const inv = await this.investigator.investigate({
            question: combinedText,
            chatName: entry.chat.name,
            senderName: anchor.senderName || entry.chat.name,
            projectIds: memCtx.matchedProjects.slice(0, 2).map((p) => p.project.id),
            maxSteps: 5,
          });
          if (inv.ok && inv.suggestedReply) {
            const urgentHit = this.configManager.config.filters.urgentKeywords.some(
              (kw) => kw.trim() && combinedText.includes(kw.trim()),
            );
            const locStr =
              inv.locations.length > 0
                ? `（${inv.locations
                    .slice(0, 2)
                    .map((l) => `${l.relPath}:${l.line}`)
                    .join("、")}）`
                : "";
            autoInvTag = `🔍 已自动查本地工程 ${inv.projectsInspected.map((p) => p.name).join("、")}${locStr}`;
            aiRes = {
              shouldNotify: true,
              urgency: isForceMention || urgentHit ? "high" : "normal",
              summary: inv.summary || combinedText.slice(0, 50),
              suggestedReply: inv.suggestedReply,
              reason: autoInvTag,
            };
          } else {
            aiRes = await this.ai.draftFeishuReply({
              chatName: entry.chat.name,
              chatType: entry.chat.chatType,
              senderName: anchor.senderName || entry.chat.name,
              messageText: combinedText,
              recentContext,
              urgentKeywords: this.configManager.config.filters.urgentKeywords,
              customSystemPrompt: cfg.systemPrompt,
              mentionHint,
              memoryContext: memCtx.promptBlock,
              calendarContext: calCtx.promptBlock || undefined,
              enableEmojiReactions: cfg.enableEmojiReactions,
            });
          }
        } else {
          aiRes = await this.ai.draftFeishuReply({
            chatName: entry.chat.name,
            chatType: entry.chat.chatType,
            senderName: anchor.senderName || entry.chat.name,
            messageText: combinedText,
            recentContext,
            urgentKeywords: this.configManager.config.filters.urgentKeywords,
            customSystemPrompt: cfg.systemPrompt,
            mentionHint,
            memoryContext: memCtx?.promptBlock,
            calendarContext: calCtx.promptBlock || undefined,
            enableEmojiReactions: cfg.enableEmojiReactions,
          });
        }

        const nowIso = new Date().toISOString();
        // Hard guarantee: @me (and optional @all) are NEVER suppressed by AI or buried in digest queue
        const shouldNotify = isForceMention ? true : aiRes.shouldNotify;
        const finalUrgency = isForceMention ? "high" : aiRes.urgency;
        if (!shouldNotify) {
          skippedByAi += 1;
        }
        const focusState = this.getFocusState();
        const deferredByFocus =
          focusState.active &&
          shouldNotify &&
          !(cfg.quietAllowUrgentMentions && (isForceMention || finalUrgency === "high"));
        const deferToDigest =
          deferredByFocus ||
          (!isForceMention &&
            shouldNotify &&
            finalUrgency === "low" &&
            cfg.lowUrgencyDigestEnabled);

        const mentionPrefix = hasDirectMention
          ? `[@我${entry.chat.isMuted ? "·免打扰群" : ""}] `
          : hasMentionAllHit
            ? `[@所有人${entry.chat.isMuted ? "·免打扰群" : ""}] `
            : "";
        const projectSuffix = !autoInvTag && memCtx?.projectHint ? ` · ${memCtx.projectHint}` : "";
        const calSuffix = calCtx.used ? " · 📅 已结合飞书日程" : "";

        let draft = this.storage.insertCopilotDraft({
          feishuMessageId: anchor.messageId,
          chatId: entry.chat.chatId,
          chatName: entry.chat.name,
          chatType: entry.chat.chatType,
          senderId: anchor.senderId,
          senderName: anchor.senderName || entry.chat.name,
          originalText: combinedText,
          messageCreatedAt: anchor.createdAtIso,
          urgency: finalUrgency,
          aiSummary: aiRes.summary,
          aiReason: shouldNotify
            ? deferredByFocus
              ? `${mentionPrefix}${aiRes.reason}（专注/免打扰模式已暂存汇总队列）${projectSuffix}${calSuffix}`
              : deferToDigest
                ? `${mentionPrefix}${aiRes.reason}（低优已收入定时汇总队列）${projectSuffix}${calSuffix}`
                : `${mentionPrefix}${aiRes.reason}${projectSuffix}${calSuffix}`
            : `AI 判定低噪跳过：${aiRes.reason}`,
          suggestedReply: aiRes.suggestedReply,
          suggestedReaction: cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
          editedReply: "",
          cardMessageId: "",
          replyMessageId: "",
          reactionSent: "",
          status: shouldNotify ? "pending" : "dismissed",
          digestState: deferToDigest ? "queued" : "none",
          errorMessage: "",
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        // Mark ALL grouped unread message IDs as seen so earlier messages in the same batch
        // will never trigger duplicate drafts on the next poll cycle.
        this.storage.markCopilotMessagesSeen(
          unreadInChat.map((m) => m.messageId),
          draft.id,
        );

        if (this.memory && draft.urgency === "high" && shouldNotify) {
          void this.memory.onIncomingImportantDraft(draft).catch(() => {});
        }

        if (shouldNotify && !deferToDigest && !opts.dryRun && this.feishu.canSend()) {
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
    const recallSuffix = reactionRecalled > 0 ? `，表情捞回 ${reactionRecalled} 条` : "";
    const cmdSuffix = aiCommandsTriggered > 0 ? `，触发 ${aiCommandsTriggered} 条 /ai 指令` : "";
    this.lastScanSummary = `已扫描 ${eligibleChats.length} 个会话，发现 ${unreadFound} 条未读，新增 ${draftsCreated} 份草稿${recallSuffix}${cmdSuffix}`;
    this.stats = {
      scannedChats: eligibleChats.length,
      unreadFound,
      lastCreatedDrafts: draftsCreated,
      reactionRecalled,
      aiCommandsTriggered,
      wsState: this.getWsState().wsState,
    };

    return {
      ok: true,
      scannedChats: eligibleChats.length,
      unreadFound,
      draftsCreated,
      skippedByAi,
      reactionRecalled,
      aiCommandsTriggered,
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
    respectDigest?: boolean;
  }): Promise<CopilotDraftRecord> {
    const chatType: CopilotChatType = input.chatType === "group" ? "group" : "p2p";
    const senderName = (input.senderName ?? "").trim() || "产品经理小王";
    const chatName =
      (input.chatName ?? "").trim() || (chatType === "group" ? "项目发布同步群" : senderName);
    const messageText =
      (input.messageText ?? "").trim() ||
      "下午 3 点的版本评审你能准时参加吗？另外接口文档这边需要你确认一下字段改动。";

    const memCtx = this.memory?.buildDraftMemoryContext({
      chatName,
      chatType,
      senderName,
      messageText,
    });

    const memCfg = this.configManager.config.memory;
    const canAutoInvestigate = Boolean(
      this.investigator &&
        memCfg.enabled &&
        memCfg.injectProjectsIntoDrafts &&
        memCfg.autoInvestigateOnDraft &&
        (memCtx?.matchedProjects.length ?? 0) > 0 &&
        this.ai.isReady() &&
        shouldAutoInvestigateQuestion(messageText),
    );

    let aiRes: {
      shouldNotify: boolean;
      urgency: "high" | "normal" | "low";
      summary: string;
      suggestedReply: string;
      suggestedReaction?: string;
      reason: string;
    };
    let autoInvUsed = false;
    const simCalCtx = await this.buildCalendarContextForMessage(messageText);

    if (canAutoInvestigate && this.investigator && memCtx) {
      const inv = await this.investigator.investigate({
        question: messageText,
        chatName,
        senderName,
        projectIds: memCtx.matchedProjects.slice(0, 2).map((p) => p.project.id),
        maxSteps: 5,
      });
      if (inv.ok && inv.suggestedReply) {
        autoInvUsed = true;
        const urgentHit = this.configManager.config.filters.urgentKeywords.some(
          (kw) => kw.trim() && messageText.includes(kw.trim()),
        );
        const locStr =
          inv.locations.length > 0
            ? `（${inv.locations
                .slice(0, 2)
                .map((l) => `${l.relPath}:${l.line}`)
                .join("、")}）`
            : "";
        aiRes = {
          shouldNotify: true,
          urgency: urgentHit ? "high" : "normal",
          summary: inv.summary || messageText.slice(0, 50),
          suggestedReply: inv.suggestedReply,
          reason: `🔍 已自动查本地工程 ${inv.projectsInspected.map((p) => p.name).join("、")}${locStr}`,
        };
      } else {
        aiRes = await this.ai.draftFeishuReply({
          chatName,
          chatType,
          senderName,
          messageText,
          urgentKeywords: this.configManager.config.filters.urgentKeywords,
          customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
          memoryContext: memCtx.promptBlock,
          calendarContext: simCalCtx.promptBlock || undefined,
          enableEmojiReactions: this.configManager.config.feishuCopilot.enableEmojiReactions,
        });
      }
    } else {
      aiRes = await this.ai.draftFeishuReply({
        chatName,
        chatType,
        senderName,
        messageText,
        urgentKeywords: this.configManager.config.filters.urgentKeywords,
        customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
        memoryContext: memCtx?.promptBlock,
        calendarContext: simCalCtx.promptBlock || undefined,
        enableEmojiReactions: this.configManager.config.feishuCopilot.enableEmojiReactions,
      });
    }

    const cfg = this.configManager.config.feishuCopilot;
    const deferToDigest = Boolean(
      input.respectDigest && aiRes.urgency === "low" && cfg.lowUrgencyDigestEnabled,
    );

    const simProjectSuffix = !autoInvUsed && memCtx?.projectHint ? ` · ${memCtx.projectHint}` : "";
    const simCalSuffix = simCalCtx.used ? " · 📅 已结合飞书日程" : "";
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
      aiReason: deferToDigest
        ? `${aiRes.reason}（低优已收入定时汇总队列）${simProjectSuffix}${simCalSuffix}`
        : `${aiRes.reason}${simProjectSuffix}${simCalSuffix}`,
      suggestedReply: aiRes.suggestedReply,
      suggestedReaction: cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
      editedReply: "",
      cardMessageId: "",
      replyMessageId: "",
      reactionSent: "",
      status: "pending",
      digestState: deferToDigest ? "queued" : "none",
      errorMessage: "",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const shouldSendCard = input.sendCard !== false && !deferToDigest;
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
    this.pruneExpiredDrafts();
    this.touchHeartbeat();

    // Gently pre-warm silent headless Feishu Web session if user already logged in before
    const initCfg = this.configManager.config.feishuCopilot;
    if (
      this.resolveDeliveryChannel() === "web_browser" &&
      initCfg.webHeadlessSend &&
      !initCfg.webCdpUrl.trim() &&
      fs.existsSync(this.webSender.profileDir) &&
      this.webSender.getStatus().state === "closed"
    ) {
      void this.webSender.switchToHeadless().catch(() => {});
    }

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
          // Periodically prune expired drafts & old events even when daemon runs for weeks
          if (Date.now() - this.lastPruneMs >= 60 * 60_000) {
            this.pruneExpiredDrafts();
            this.lastPruneMs = Date.now();
          }

          const res = await this.scanUnreadMessages({ signal });
          this.lastError = null;

          // Flush queued digest automatically when not in Focus/Quiet mode
          const focusNow = this.getFocusState();
          if (!focusNow.active && cfg.lowUrgencyDigestEnabled) {
            const intervalMs = Math.max(5, cfg.digestIntervalMinutes) * 60_000;
            if (this.lastDigestMs === 0) {
              this.lastDigestMs = Date.now();
            } else if (Date.now() - this.lastDigestMs >= intervalMs) {
              await this.flushLowUrgencyDigest().catch(() => {});
            }
          }

          // Run scheduled Morning Briefing & evening Daily Starlight Recap once per day
          if (this.memory) {
            await this.memory
              .maybeRunScheduledMorningBriefing({
                loadTodayEvents: () => this.loadUpcomingCalendarEventsSafe(1),
              })
              .catch(() => {});
            await this.memory.maybeRunScheduledDailyRecap().catch(() => {});
          }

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
