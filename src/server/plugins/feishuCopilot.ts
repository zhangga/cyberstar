import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  applyAiGeneratedTag,
  getFeishuReactionPreset,
  normalizeFeishuEmojiType,
  stripAiGeneratedTag,
  type CopilotChatType,
  type CopilotDraftRecord,
  type CopilotDraftResult,
  type CopilotFocusState,
  type CopilotRewriteStyle,
  type CopilotStatusResponse,
  type DraftRefineMode,
  type DraftRefineResult,
  type ExtensionConfig,
  type FeishuCalendarEventItem,
  type FeishuCopilotConfig,
  type NetworkProbeKind,
  type NetworkProbeResult,
  type ProjectInvestigationResult,
  type ProjectMatchHit,
  type ResolvedLinkSummary,
} from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import { getRewriteStyleMeta, type AITriageClient } from "../core/ai.js";
import {
  AI_TEMP_IMAGE_DIR,
  parseAiCommandText,
  type AiCommandRunner,
} from "../core/aiCommandRunner.js";
import type { EventBus } from "../core/bus.js";
import {
  detectSchedulingIntent,
  formatCalendarPromptBlock,
} from "../core/calendarHelper.js";
import { draftCardLinks, FeishuAPIError, FeishuClient } from "../core/feishu.js";
import {
  extractFeishuMessageImageKeys,
  extractLinksFromText,
  injectFileContentsIntoText,
  injectImageDescriptionsIntoText,
  isReadableTextAttachment,
  parseFeishuMessageContent,
  stripHttpUrls,
  type FeishuMessageFileRef,
  type FeishuMessageImageRef,
  type FeishuMessageLinkRef,
  type FeishuMessageMention,
  type FeishuUserChatItem,
  type FeishuUserClient,
  type FeishuUserMessageItem,
} from "../core/feishuUser.js";
import {
  detectHistorySearchIntent,
  formatHistorySearchPromptBlock,
} from "../core/historySearchHelper.js";
import { planDraftRefineAction } from "../core/draftRefineHelper.js";
import {
  assertLinkContextCurrent,
  canReadPublicly,
  formatResolvedLinksPromptBlock,
  selectAutoResolvableLinks,
  selectManualResolvableLinks,
  type LinkResolverService,
} from "../core/linkResolver.js";
import {
  detectNetworkProbeSuggestion,
  runSafeNetworkProbe,
  validateProbeTarget,
} from "../core/netProbe.js";
import type { FeishuWebSender } from "../core/feishuWebSender.js";
import type { MemoryCore } from "../core/memory.js";
import { parseKnowledgeCommand } from "../core/knowledge.js";
import type { ProfileDistiller } from "../core/profileDistiller.js";
import type { LocalProjectIndex } from "../core/projectIndex.js";
import type { InvestigationInput, ProjectInvestigator } from "../core/projectInvestigator.js";
import { BasePlugin } from "../core/plugin.js";
import {
  asksForProjectLookup,
  evaluateMessageAddressing,
  isUncertainOrFillerReply,
} from "../core/replyPolicy.js";
import type { Storage } from "../storage.js";
import { shouldQueueNotification } from "../core/notificationPolicy.js";
import { forgetReplyHabit, getReplyHabits, recordReplyHabit, shouldDigestByHabit } from "../core/replyHabits.js";
import { chatLearningEnabled, replyHabitLearningEnabled } from "../../shared/schemas.js";
import { learnFromChat } from "../core/chatLearning.js";
import { redactSecrets } from "../core/security.js";

const AI_COMMAND_BASELINE_KV = "ai_command_baseline_ms";
const KNOWLEDGE_MESSAGES_KV = "knowledge_command_message_ids";
const KNOWLEDGE_CARD_PREFIX = "数字记忆 · ";
const REACTION_RECALL_BASELINE_KV = "copilot_reaction_recall_baseline_ms";

// An explicit blank means the user cleared the editor. Only absent inputs may use the suggestion.
function resolveReplyText(input: unknown, fallback: string): string {
  if (input === undefined) return fallback.trim();
  return typeof input === "string" ? input.trim() : "";
}

function isEligibleBareBotDmInstruction(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (/https?:\/\//i.test(clean)) return true;
  if (clean.length <= 12 && /^(?:好的?|嗯+|哦+|ok|okay|收到|谢谢|感谢|明白|了解|知道了|赞|棒|哈哈|👍|👌)[!！。.~～\s]*$/i.test(clean)) {
    return false;
  }
  return clean.length >= 2;
}
const DRAFT_FOLLOWUP_BASELINE_KV = "copilot_draft_followup_baseline_ms";
const INCONCLUSIVE_PROJECT_REPLY = "从现有代码还不能确认这一点。";

function formatLocalHostPlatform(): string {
  if (process.platform === "win32") return "Windows";
  if (process.platform === "darwin") return "macOS";
  return "Linux";
}

function formatAutoInvestigation(inv: ProjectInvestigationResult): string {
  const names = inv.projectsInspected.map((p) => p.name).join("、");
  const locations = inv.locations.slice(0, 2).map((l) => `${l.project}/${l.relPath}:${l.line}`);
  return `🔍 已自动查本地工程 ${names}${locations.length ? `（${locations.join("、")}）` : ""}`;
}

function shouldAutoInvestigateQuestion(text: string, excludeFileNames: string[] = []): boolean {
  // A query string, a GitHub hostname or a mixed-case handle is not a code question.
  let clean = stripHttpUrls(text)
    // Strip read-only chat attachment excerpt blocks so script attachments don't trigger false repo lookups
    .replace(/\[文件内容摘要（[\s\S]*?\]/g, " ")
    .replace(/\[文件\]\s*\S+/g, " ");
  for (const fname of excludeFileNames) {
    const f = fname.trim();
    if (f) clean = clean.split(f).join(" ");
  }
  clean = clean.replace(/\s+/g, " ").trim();
  if (clean.length < 4) return false;
  if (/^(收到|好的|嗯|ok|okay|谢谢|感谢|明白了|了解|辛苦了)[!！。.~～]*$/i.test(clean)) {
    return false;
  }
  return (
    /[?？]|谁|哪|什么|怎么|为啥|为什么|报错|异常|失败|崩|卡|提交|commit|svn|git|日志|版本|分支|改动|改了|代码|源码|调用链|协议名|协议号|配置|接口|函数|文件|查一下|查下|看下|帮我看|定位|原因|排查/i.test(
      clean,
    ) ||
    /(?:(?:是不是|是否)\s*(?:没有?|有)|有没(?:有)?)\s*数据/.test(clean) ||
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
  resolvedByReply?: number;
  aiCommandsTriggered?: number;
  reactionRecalled?: number;
  drafts: CopilotDraftRecord[];
  message: string;
  error?: string;
}

const FOCUS_UNTIL_KV_KEY = "copilot_focus_until_ms";
const LAST_DIGEST_SLOT_KEY = "copilot_last_digest_slot_ms";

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
  private readonly externalCardActionHandlers = new Map<
    string,
    (ctx: {
      actionKind: string;
      actionValue: Record<string, unknown>;
      formValue: Record<string, unknown>;
      cardMessageId: string;
    }) => Promise<Record<string, unknown>>
  >();

  /**
   * Register a decoupled card callback handler for another plugin (matched by `actionKind` prefix).
   */
  registerCardActionHandler(
    prefix: string,
    handler: (ctx: {
      actionKind: string;
      actionValue: Record<string, unknown>;
      formValue: Record<string, unknown>;
      cardMessageId: string;
    }) => Promise<Record<string, unknown>>,
  ): void {
    this.externalCardActionHandlers.set(prefix, handler);
  }
  private readonly inFlightDraftOps = new Set<number>();
  private readonly draftCardPatches = new Map<string, Promise<void>>();
  private readonly activeLinkJobs = new Set<number>();
  private readonly activeRefineJobs = new Set<number>();
  private profileDistiller?: ProfileDistiller;
  private lastScanAt: string | null = null;
  private lastScanSummary = "尚未执行扫描";
  private lastDigestAt: string | null = null;
  private lastDigestMs = 0;
  private lastDigestCheckMs = 0;
  private lastPruneMs = 0;

  setProfileDistiller(distiller: ProfileDistiller): void {
    this.profileDistiller = distiller;
  }

  async resolveBotOpenIdSafe(): Promise<string> {
    return this.resolveBotOpenId().catch(() => "");
  }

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
    private readonly linkResolver?: LinkResolverService,
    private readonly projectIndex?: LocalProjectIndex,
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
          if (!res.delivered && !res.filledOnly) throw new Error("网页版尚未确认发送");
          return `${res.filledOnly ? "web_fill" : "web"}_${res.strategy}_${Date.now()}`;
        }
        return this.feishuUser.sendChatMessageAsUser(opts.chatId, opts.text, crypto.randomUUID());
      }, () => this.resolveDeliveryChannel() === "web_browser" && this.configManager.config.feishuCopilot.webAutoFillOnly,
      async (command) => {
        const draft = this.storage.getCopilotDraft(command.linkedDraftId);
        if (!draft || draft.chatId !== command.linkedChatId || draft.feishuMessageId.startsWith("sim_")) return;
        // The runner may guess a recent draft as context. Only count and close explicit links.
        const explicit = command.sourceChannel === "draft_card" ||
          (draft.cardMessageId && draft.digestState !== "sent" && command.parentMessageId === draft.cardMessageId) ||
          parseAiCommandText(command.rawText, this.configManager.config.aiCommand.prefix).explicitDraftId === draft.id;
        if (!explicit) return;
        this.storage.activity.outcome(draft.id, "ai");
        if (!this.configManager.config.feishuCopilot.autoResolveReplies || draft.status !== "pending" ||
            this.inFlightDraftOps.has(draft.id) || (draft.autoResolveAfter ?? 0) > Date.parse(command.createdAt)) return;
        await this.setDraftResolution(draft.id, "task");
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

  private formatImageEnrichSuffix(info: {
    recognizedCount: number;
    failedCount: number;
    lastFailureReason: string;
    filesReadCount?: number;
  }): string {
    const parts: string[] = [];
    if (info.recognizedCount > 0) {
      parts.push(`🖼️ 已识别 ${info.recognizedCount} 张图片`);
    } else if (info.failedCount > 0) {
      const raw = info.lastFailureReason || "";
      const shortReason =
        /image_url|input_image|vision|multimodal|not support|unsupported|HTTP 400|HTTP 415|HTTP 422/i.test(
          raw,
        )
          ? "当前模型可能不支持识图"
          : /99991679|99991672|scope|权限/i.test(raw)
            ? "缺少消息读取权限"
            : raw.replace(/\s+/g, " ").trim().slice(0, 36) || "下载或识图失败";
      parts.push(`⚠️ 图片暂未识别（${shortReason}）`);
    }
    if ((info.filesReadCount ?? 0) > 0) {
      parts.push(`📄 已读 ${info.filesReadCount} 个文本附件`);
    }
    return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  }

  private formatAgentsGuideSuffix(agentsGuideProjects: string[]): string {
    if (agentsGuideProjects.length === 0) return "";
    return ` · 📖 已参考 ${agentsGuideProjects.slice(0, 2).join("、")}/AGENTS.md`;
  }

  private buildDraftContextWithAgents(input: {
    chatId?: string;
    chatName: string;
    chatType: CopilotChatType;
    senderId?: string;
    senderName: string;
    messageText: string;
    excludeFileNames?: string[];
  }): {
    memoryPromptBlock?: string;
    matchedProjects: ProjectMatchHit[];
    projectHint: string;
    projectAgentsContext?: string;
    agentsGuideProjects: string[];
  } {
    const memCtx = this.memory?.buildDraftMemoryContext(input);
    let matchedProjects = memCtx?.matchedProjects ?? [];
    let projectHint = memCtx?.projectHint ?? "";
    let projectAgentsContext = memCtx?.projectAgentsContext ?? "";
    let agentsGuideProjects = memCtx?.agentsGuideProjects ?? [];

    // Also load configured project AGENTS.md even when Digital Memory is disabled
    if (
      matchedProjects.length === 0 &&
      this.projectIndex &&
      this.configManager.config.memory.injectProjectsIntoDrafts !== false
    ) {
      matchedProjects = this.projectIndex.matchProjectsForMessage({
        chatName: input.chatName,
        senderName: input.senderName,
        messageText: input.messageText,
        excludeFileNames: input.excludeFileNames,
        limit: 2,
      });
      if (matchedProjects.length > 0) {
        const agentsRes = this.projectIndex.buildProjectsAgentsPromptBlock(
          matchedProjects.map((h) => h.project),
        );
        projectAgentsContext = agentsRes.promptBlock;
        agentsGuideProjects = agentsRes.projectNames;
        const primary = matchedProjects[0];
        const topFiles = primary.matchedFiles.slice(0, 2).map((f) => f.relPath);
        projectHint =
          topFiles.length > 0
            ? `📁 关联工程：${primary.project.name}（${topFiles.join("、")}）`
            : `📁 关联工程：${primary.project.name}`;
      }
    }

    return {
      memoryPromptBlock: memCtx?.promptBlock || undefined,
      matchedProjects,
      projectHint,
      projectAgentsContext: projectAgentsContext || undefined,
      agentsGuideProjects,
    };
  }

  private buildDraftCard(
    draft: CopilotDraftRecord,
    extraOpts: { refineExpanded?: boolean } = {},
  ): Record<string, unknown> {
    const cfg = this.configManager.config.feishuCopilot;
    const availableProjects = extraOpts.refineExpanded
      ? this.storage
          .listLocalProjects({ enabledOnly: true })
          .map((p) => ({ id: p.id, name: p.name }))
      : undefined;
    return FeishuClient.buildCopilotDraftCard(draft, this.configManager.config.feishu.domain, {
      extensions: this.configManager.config.extensions,
      webFillOnly: cfg.webAutoFillOnly && this.resolveDeliveryChannel() === "web_browser",
      enableQuickNetworkProbe: cfg.enableQuickNetworkProbe,
      enableLinkResolution: cfg.enableLinkResolution,
      enableActionExecution: Boolean(
        this.aiCommands &&
          this.configManager.config.aiCommand.enabled &&
          this.configManager.config.aiCommand.allowExternalActionExecution,
      ),
      appendAiGeneratedTag: cfg.appendAiGeneratedTag,
      aiGeneratedTagText: cfg.aiGeneratedTagText,
      refineExpanded: extraOpts.refineExpanded,
      availableProjects,
    });
  }

  private collectMessageLinks(
    text: string,
    extraLinks?: FeishuMessageLinkRef[],
  ): FeishuMessageLinkRef[] {
    const out: FeishuMessageLinkRef[] = [];
    const seen = new Set<string>();
    for (const ref of [...(extraLinks ?? []), ...extractLinksFromText(text)]) {
      const url = ref.url.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push(ref);
      if (out.length >= 8) break;
    }
    return out;
  }

  private buildCachedLinkContext(
    text: string,
    extraLinks?: FeishuMessageLinkRef[],
  ): { promptBlock: string; hits: ResolvedLinkSummary[]; extensions?: ExtensionConfig } {
    const cfg = this.configManager.config.feishuCopilot;
    if (!cfg.enableLinkResolution) {
      return { promptBlock: "", hits: [] };
    }
    const candidates = selectManualResolvableLinks(
      this.collectMessageLinks(text, extraLinks),
      cfg.linkResolverDomains,
      3,
      this.configManager.config.extensions,
    );
    if (candidates.length === 0) {
      return { promptBlock: "", hits: [] };
    }
    const hits: ResolvedLinkSummary[] = [];
    for (const link of candidates) {
      const cached = this.linkResolver?.getCachedSummary(link.normalizedUrl);
      if (cached && cached.ok) {
        hits.push({ ...cached, url: link.url, cached: true });
      }
    }
    return {
      promptBlock: formatResolvedLinksPromptBlock(hits),
      hits,
      extensions: hits.length ? this.configManager.config.extensions : undefined,
    };
  }

  private async incomingLinkContext(input: {
    messages: FeishuUserMessageItem[];
    quoted?: FeishuUserMessageItem | null;
    enrichedById: ReadonlyMap<string, FeishuUserMessageItem>;
    chatName: string;
    senderName: string;
    auto: boolean;
  }) {
    const { feishuCopilot: cfg, extensions } = this.configManager.config;
    // Use original text plus structured links from expanded forwards. Do not
    // visit URLs discovered in screenshots, file excerpts or nearby history.
    const sources = input.quoted ? [...input.messages, input.quoted] : input.messages;
    const text = sources.map(m => m.text).join("\n");
    const refs = sources.flatMap(m => input.enrichedById.get(m.messageId)?.links ?? m.links ?? []);
    const { hits } = this.buildCachedLinkContext(text, refs);
    let failure = "";
    if (input.auto && cfg.enableLinkResolution && cfg.autoResolveInternalLinks && this.linkResolver) {
      const targets = selectAutoResolvableLinks(
        this.collectMessageLinks(text, refs), cfg.linkResolverDomains, 2, extensions, "directed",
      ).filter(link => !hits.some(hit => hit.normalizedUrl === link.normalizedUrl));
      if (targets.length) {
        try {
          const batch = await this.linkResolver.resolveLinks({
            links: targets, chatName: input.chatName, senderName: input.senderName, messageSnippet: text,
          });
          hits.push(...batch.results.filter(r => r.ok));
          if (batch.failedCount) {
            const failed = batch.results.find(r => !r.ok);
            failure = failed?.engine === "web" ? failed.error || "未读到公开正文" : "请检查访问权限或本地 Agent";
          }
        } catch {
          failure = "读取失败，可手动重试";
        }
        assertLinkContextCurrent(extensions, this.configManager.config.extensions);
      }
    }
    const tag = hits.every(r => r.cached) ? "（缓存）" : "";
    const suffix = (hits.length ? ` · 🔗 已解析 ${hits.length} 个链接${tag}` : "") +
      (failure ? ` · ⚠️ 链接暂未解析（${failure}）` : "");
    return {
      promptBlock: [
        formatResolvedLinksPromptBlock(hits),
        failure && "有链接未读到正文。只依据已核实的信息回复，不能按网址或之前的话题猜测内容。",
      ].filter(Boolean).join("\n"),
      suffix,
      extensions: hits.length ? extensions : undefined,
    };
  }

  private maybeScheduleAutoLinkResolution(
    draft: CopilotDraftRecord,
    opts: { dryRun?: boolean; extraLinks?: FeishuMessageLinkRef[] },
  ): void {
    const cfg = this.configManager.config.feishuCopilot;
    if (
      !this.linkResolver ||
      !cfg.enableLinkResolution ||
      !cfg.autoResolveInternalLinks ||
      opts.dryRun ||
      draft.status !== "pending" ||
      this.activeLinkJobs.has(draft.id)
    ) {
      return;
    }
    if (!this.linkResolver.getConfiguredEngine()) {
      return;
    }
    const candidates = selectAutoResolvableLinks(
      this.collectMessageLinks(draft.originalText, opts.extraLinks),
      cfg.linkResolverDomains,
      2,
      this.configManager.config.extensions,
    );
    if (candidates.length === 0) {
      return;
    }
    const hasUncached = candidates.some((c) => !this.linkResolver?.getCachedSummary(c.normalizedUrl));
    if (!hasUncached) {
      return;
    }
    void this.resolveLinksForDraft(draft.id, {
      mode: "auto",
      extraLinks: opts.extraLinks,
    }).catch(() => {});
  }

  private async buildHistoryContextForMessage(
    messageText: string,
    excludeMessageIds: Set<string>,
  ): Promise<{ promptBlock: string; hitCount: number; query: string }> {
    const cfg = this.configManager.config.feishuCopilot;
    if (!cfg.enableHistorySearch) {
      return { promptBlock: "", hitCount: 0, query: "" };
    }
    const auth = this.feishuUser.getSafeStatus();
    if (!auth.authorized || !auth.tokenValid || !auth.canSearchMessagesViaOpenApi) {
      return { promptBlock: "", hitCount: 0, query: "" };
    }
    const intent = detectHistorySearchIntent(messageText);
    if (!intent.needed || !intent.query) {
      return { promptBlock: "", hitCount: 0, query: "" };
    }
    try {
      const items = await this.feishuUser.searchMessagesAsUser(intent.query, {
        daysBack: 30,
        maxResults: 5,
        excludeMessageIds,
      });
      if (items.length === 0) {
        return { promptBlock: "", hitCount: 0, query: intent.query };
      }
      return {
        promptBlock: formatHistorySearchPromptBlock(intent.query, items),
        hitCount: items.length,
        query: intent.query,
      };
    } catch {
      return { promptBlock: "", hitCount: 0, query: intent.query };
    }
  }

  private async resolveQuotedParentItem(
    targetMsgs: FeishuUserMessageItem[],
    knownMessages: FeishuUserMessageItem[],
    chatId: string,
  ): Promise<FeishuUserMessageItem | null> {
    const parentId = targetMsgs.map((m) => m.parentId?.trim() || "").find(Boolean) ?? "";
    if (!parentId) return null;
    if (targetMsgs.some((m) => m.messageId === parentId)) return null;
    const localHit = knownMessages.find((m) => m.messageId === parentId);
    if (localHit && !localHit.deleted) return localHit;
    if (!this.feishuUser.getSafeStatus().authorized) return null;
    try {
      const fetched = await this.feishuUser.getMessageItems(parentId, chatId);
      const hit = fetched.find((it) => it.messageId === parentId) ?? fetched[0] ?? null;
      return hit && !hit.deleted && hit.msgType !== "system" ? hit : null;
    } catch {
      return null;
    }
  }

  private buildOtherMentionsHint(
    msgs: FeishuUserMessageItem[],
    chatType: CopilotChatType,
    auth: { openId: string; userName: string },
  ): string {
    if (chatType !== "group") return "";
    const otherNames = new Set<string>();
    for (const m of msgs) {
      for (const mt of m.mentions ?? []) {
        if (mt.key === "@_all" || mt.id === "all" || mt.id === "@_all") continue;
        if (auth.openId && mt.id === auth.openId) continue;
        const name = mt.name.trim();
        if (name && (!auth.userName || name !== auth.userName)) {
          otherNames.add(`@${name}`);
        }
      }
    }
    if (otherNames.size === 0) return "";
    const selfLabel = auth.userName ? `（${auth.userName}）` : "";
    return `注意：这是一条群聊消息，对方明确 @的是其他人（${Array.from(otherNames).slice(0, 4).join("、")}），并未 @用户本人${selfLabel}，请准确区分对话对象，避免把发给别人的排障/请求误判为给本人。`;
  }

  /**
   * Enrich chat messages containing Feishu images, small readable text attachments, or
   * `merge_forward` bundles by downloading resources as the user, consulting the SQLite cache,
   * and calling multimodal AI recognition with bounded concurrency and fail-silent isolation.
   */
  private async enrichMessagesWithImageRecognition(
    messages: FeishuUserMessageItem[],
    opts: {
      chatName: string;
      maxImages?: number;
      priorityMessageIds?: Set<string>;
    },
  ): Promise<{
    enriched: FeishuUserMessageItem[];
    recognizedCount: number;
    failedCount: number;
    lastFailureReason: string;
    filesReadCount: number;
  }> {
    const cfg = this.configManager.config.feishuCopilot;
    const canImages = Boolean(cfg.enableImageRecognition && this.ai.isReady());
    const canFiles = Boolean(cfg.enableFileReading);
    if ((!canImages && !canFiles) || messages.length === 0) {
      return {
        enriched: messages,
        recognizedCount: 0,
        failedCount: 0,
        lastFailureReason: "",
        filesReadCount: 0,
      };
    }

    const working = messages.map((m) => ({
      ...m,
      ...(m.images ? { images: m.images.map((ref) => ({ ...ref })) } : {}),
      ...(m.files ? { files: m.files.map((ref) => ({ ...ref })) } : {}),
    }));

    // Best-effort expansion for `merge_forward` messages in the priority set so forwarded screenshots/files are readable
    for (const m of working) {
      if (m.msgType !== "merge_forward") continue;
      if (opts.priorityMessageIds && !opts.priorityMessageIds.has(m.messageId)) continue;
      try {
        const items = await this.feishuUser.getMessageItems(m.messageId, m.chatId);
        const children = items
          .filter((it) => it.messageId !== m.messageId && !it.deleted && it.msgType !== "system")
          .sort((a, b) => a.createdAtMs - b.createdAtMs)
          .slice(0, 8);
        if (children.length > 0) {
          const mergedLines: string[] = [];
          const mergedImages: FeishuMessageImageRef[] = [];
          const mergedFiles: FeishuMessageFileRef[] = [];
          const mergedLinks: FeishuMessageLinkRef[] = [];
          for (const ch of children) {
            const label = ch.senderName ? `${ch.senderName}: ${ch.text}` : ch.text;
            if (label.trim()) mergedLines.push(label.trim());
            for (const ref of ch.images ?? []) {
              // Feishu requires the top-level merge_forward container message_id to download child resources
              mergedImages.push({ messageId: m.messageId, imageKey: ref.imageKey });
            }
            for (const fref of ch.files ?? []) {
              mergedFiles.push({
                messageId: m.messageId,
                fileKey: fref.fileKey,
                fileName: fref.fileName,
              });
            }
            for (const lref of ch.links ?? []) {
              if (!mergedLinks.some((x) => x.url === lref.url)) {
                mergedLinks.push({ ...lref });
              }
            }
          }
          if (mergedLines.length > 0) {
            m.text = `[合并转发]\n${mergedLines.join("\n")}`;
          }
          if (mergedImages.length > 0) {
            m.images = mergedImages.slice(0, 8);
          }
          if (mergedFiles.length > 0) {
            m.files = mergedFiles.slice(0, 4);
          }
          if (mergedLinks.length > 0) {
            m.links = mergedLinks.slice(0, 8);
          }
        }
      } catch {
        // Keep `[合并转发消息]` gracefully when expansion fails
      }
    }

    const CONTEXT_MEDIA_RECENCY_MS = 10 * 60_000;
    let latestPriorityMs = 0;
    for (const m of working) {
      const isPriority = !opts.priorityMessageIds || opts.priorityMessageIds.has(m.messageId);
      if (isPriority && m.createdAtMs > latestPriorityMs) {
        latestPriorityMs = m.createdAtMs;
      }
    }

    // ---- Stage 1: Small readable text/script/log file attachments (read-only, zero AI calls) ----
    const fileKeysRead = new Set<string>();
    if (canFiles && working.some((m) => (m.files?.length ?? 0) > 0)) {
      const fileDescByKey = new Map<string, string>();
      const fileTasks: Array<{ messageId: string; fileKey: string; fileName: string }> = [];
      const queuedFileKeys = new Set<string>();
      const maxFiles = 2;

      const filePriority: FeishuUserMessageItem[] = [];
      const fileContext: FeishuUserMessageItem[] = [];
      for (const m of working) {
        if (!m.files || m.files.length === 0) continue;
        if (!opts.priorityMessageIds || opts.priorityMessageIds.has(m.messageId)) {
          filePriority.push(m);
        } else {
          fileContext.push(m);
        }
      }
      const orderedFileEntries = [
        ...filePriority.reverse().map((msg) => ({ msg, allowDownload: true })),
        ...fileContext.reverse().map((msg) => ({
          msg,
          allowDownload:
            latestPriorityMs <= 0 || latestPriorityMs - msg.createdAtMs <= CONTEXT_MEDIA_RECENCY_MS,
        })),
      ];

      for (const { msg: m, allowDownload } of orderedFileEntries) {
        for (const fref of m.files ?? []) {
          if (!fref.fileKey || !isReadableTextAttachment(fref.fileName)) continue;
          if (fileDescByKey.has(fref.fileKey)) continue;
          const cacheKey = `file:${fref.fileKey}`;
          const cached = this.storage.getCachedImageDescription(cacheKey);
          if (cached) {
            fileDescByKey.set(fref.fileKey, cached);
            continue;
          }
          if (!allowDownload || queuedFileKeys.has(fref.fileKey) || fileTasks.length >= maxFiles) {
            continue;
          }
          queuedFileKeys.add(fref.fileKey);
          fileTasks.push({
            messageId: fref.messageId || m.messageId,
            fileKey: fref.fileKey,
            fileName: fref.fileName,
          });
        }
      }

      await Promise.all(
        fileTasks.map(async (task) => {
          try {
            const dl = await this.feishuUser.downloadMessageTextFile(
              task.messageId,
              task.fileKey,
              task.fileName,
            );
            if (dl.content) {
              fileDescByKey.set(task.fileKey, dl.content);
              this.storage.setCachedImageDescription(`file:${task.fileKey}`, dl.content, {
                mimeType: "text/plain",
                sizeBytes: dl.sizeBytes,
              });
            }
          } catch {
            // Fail-silent: keep `[文件] name` untouched on download/binary/size errors
          }
        }),
      );

      for (const m of working) {
        if (!m.files || m.files.length === 0) continue;
        const perFileEntries = m.files.map((fref) => {
          const content = fileDescByKey.get(fref.fileKey) ?? null;
          if (content) fileKeysRead.add(fref.fileKey);
          return { fileName: fref.fileName, content };
        });
        m.text = injectFileContentsIntoText(m.text, perFileEntries);
      }
    }

    // ---- Stage 2: Image vision recognition ----
    const hasAnyImage = canImages && working.some((m) => (m.images?.length ?? 0) > 0);
    if (!hasAnyImage) {
      return {
        enriched: working,
        recognizedCount: 0,
        failedCount: 0,
        lastFailureReason: "",
        filesReadCount: fileKeysRead.size,
      };
    }

    const descByKey = new Map<string, string>();
    const uncachedTasks: Array<{
      messageId: string;
      imageKey: string;
      senderName: string;
      accompanyingText: string;
    }> = [];
    const queuedKeys = new Set<string>();
    const maxImages = Math.max(1, Math.min(opts.maxImages ?? 3, 6));

    const priorityMsgs: FeishuUserMessageItem[] = [];
    const contextMsgs: FeishuUserMessageItem[] = [];
    for (const m of working) {
      if (!m.images || m.images.length === 0) continue;
      if (!opts.priorityMessageIds || opts.priorityMessageIds.has(m.messageId)) {
        priorityMsgs.push(m);
      } else {
        contextMsgs.push(m);
      }
    }
    const orderedEntries: Array<{ msg: FeishuUserMessageItem; allowDownload: boolean }> = [
      ...priorityMsgs.reverse().map((msg) => ({ msg, allowDownload: true })),
      ...contextMsgs.reverse().map((msg) => ({
        msg,
        allowDownload:
          latestPriorityMs <= 0 || latestPriorityMs - msg.createdAtMs <= CONTEXT_MEDIA_RECENCY_MS,
      })),
    ];

    for (const { msg: m, allowDownload } of orderedEntries) {
      for (const ref of m.images ?? []) {
        if (!ref.imageKey || descByKey.has(ref.imageKey)) continue;
        const cached = this.storage.getCachedImageDescription(ref.imageKey);
        if (cached) {
          descByKey.set(ref.imageKey, cached);
          continue;
        }
        if (!allowDownload) continue;
        if (queuedKeys.has(ref.imageKey) || uncachedTasks.length >= maxImages) continue;
        queuedKeys.add(ref.imageKey);
        uncachedTasks.push({
          messageId: ref.messageId || m.messageId,
          imageKey: ref.imageKey,
          senderName: m.senderName || opts.chatName,
          accompanyingText: m.text,
        });
      }
    }

    let failedCount = 0;
    let lastFailureReason = "";
    const concurrency = 2;
    for (let i = 0; i < uncachedTasks.length; i += concurrency) {
      const batch = uncachedTasks.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (task) => {
          try {
            const downloaded = await this.feishuUser.downloadMessageImage(
              task.messageId,
              task.imageKey,
            );
            const rec = await this.ai.recognizeChatImage({
              image: { mimeType: downloaded.mimeType, data: downloaded.data },
              chatName: opts.chatName,
              senderName: task.senderName,
              accompanyingText: task.accompanyingText,
            });
            if (rec.ok && rec.description) {
              descByKey.set(task.imageKey, rec.description);
              this.storage.setCachedImageDescription(task.imageKey, rec.description, {
                mimeType: downloaded.mimeType,
                sizeBytes: downloaded.sizeBytes,
              });
            } else {
              failedCount += 1;
              lastFailureReason = rec.error || "图片识别返回空内容";
            }
          } catch (err) {
            failedCount += 1;
            lastFailureReason = err instanceof Error ? err.message : String(err);
          }
        }),
      );
    }

    const recognizedKeys = new Set<string>();
    for (const m of working) {
      if (!m.images || m.images.length === 0) continue;
      const perImageDescs = m.images.map((ref) => {
        const d = descByKey.get(ref.imageKey);
        if (d) recognizedKeys.add(ref.imageKey);
        return d ?? null;
      });
      m.text = injectImageDescriptionsIntoText(m.text, perImageDescs);
    }

    return {
      enriched: working,
      recognizedCount: recognizedKeys.size,
      failedCount,
      lastFailureReason,
      filesReadCount: fileKeysRead.size,
    };
  }

  /**
   * On-demand image enrichment when regenerating or investigating an older draft whose
   * `originalText` still has raw `[图片]` placeholders.
   */
  private async maybeEnrichLegacyImageDraft(
    draft: CopilotDraftRecord,
  ): Promise<CopilotDraftRecord> {
    if (
      !draft.originalText.includes("[图片]") ||
      draft.feishuMessageId.startsWith("sim_") ||
      !this.configManager.config.feishuCopilot.enableImageRecognition ||
      !this.ai.isReady() ||
      !this.feishuUser.getSafeStatus().authorized
    ) {
      return draft;
    }

    try {
      const items = await this.feishuUser.getMessageItems(draft.feishuMessageId, draft.chatId);
      const target = items.find((it) => it.messageId === draft.feishuMessageId) ?? items[0];
      if (!target) return draft;

      const { enriched, recognizedCount } = await this.enrichMessagesWithImageRecognition(
        [target],
        {
          chatName: draft.chatName,
          priorityMessageIds: new Set([target.messageId]),
          maxImages: 3,
        },
      );
      if (recognizedCount <= 0) return draft;

      const enrichedText = enriched[0]?.text ?? "";
      if (!enrichedText || enrichedText === target.text) return draft;

      const perImageDescs = (target.images ?? []).map(
        (ref) => this.storage.getCachedImageDescription(ref.imageKey) ?? null,
      );
      const nextOriginalText =
        draft.originalText.trim() === "[图片]" || draft.originalText.trim() === target.text.trim()
          ? enrichedText
          : target.text && draft.originalText.includes(target.text)
            ? draft.originalText.replace(target.text, enrichedText)
            : injectImageDescriptionsIntoText(draft.originalText, perImageDescs);

      this.assertDraftCurrent(draft);
      return (
        this.storage.updateCopilotDraft(draft.id, { originalText: nextOriginalText }) ?? {
          ...draft,
          originalText: nextOriginalText,
        }
      );
    } catch {
      return draft;
    }
  }

  /**
   * Download raw Feishu image attachments to a temporary directory for native multimodal CLI passthrough (`codex -i` / `agy --add-dir`).
   * Files under `AI_TEMP_IMAGE_DIR` are automatically cleaned up by `AiCommandRunner` once the turn completes.
   */
  private async downloadImagesToTempPaths(refs: FeishuMessageImageRef[]): Promise<string[]> {
    if (refs.length === 0 || !this.feishuUser.getSafeStatus().authorized) return [];
    const seen = new Set<string>();
    const uniqueRefs = refs
      .filter((r) => {
        const key = `${r.messageId}:${r.imageKey}`;
        if (!r.messageId || !r.imageKey || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 4);
    if (uniqueRefs.length === 0) return [];

    try {
      fs.mkdirSync(AI_TEMP_IMAGE_DIR, { recursive: true, mode: 0o700 });
    } catch {
      return [];
    }

    const savedPaths: string[] = [];
    for (const ref of uniqueRefs) {
      try {
        const downloaded = await this.feishuUser.downloadMessageImage(ref.messageId, ref.imageKey, {
          maxBytes: 8 * 1024 * 1024,
        });
        if (!downloaded || !downloaded.data?.length) continue;
        const mime = downloaded.mimeType.toLowerCase();
        const ext = mime.includes("jpeg") || mime.includes("jpg")
          ? ".jpg"
          : mime.includes("webp")
            ? ".webp"
            : mime.includes("gif")
              ? ".gif"
              : ".png";
        const filename = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`;
        const absPath = path.join(AI_TEMP_IMAGE_DIR, filename);
        fs.writeFileSync(absPath, downloaded.data);
        savedPaths.push(absPath);
      } catch {
        // Non-fatal: continue with other images or text fallback
      }
    }
    return savedPaths;
  }

  private isKnowledgeHistory(message: FeishuUserMessageItem, seen: string[]): boolean {
    if (seen.includes(message.messageId)) return true;
    if (message.msgType === "interactive" && message.text.includes(KNOWLEDGE_CARD_PREFIX)) return true;
    const parsed = parseAiCommandText(message.text, this.configManager.config.aiCommand.prefix);
    return Boolean(parseKnowledgeCommand(parsed.matched ? parsed.instruction : message.text));
  }

  // Both callers have verified the sender's identity. Never use the configured
  // notification target (which may be a group) for private glossary results.
  private async handleKnowledgeMessage(
    instruction: string, messageId: string, owner: string, privateRoot: boolean, dryRun = false,
  ): Promise<boolean> {
    if (!privateRoot || !messageId || !this.memory) return Boolean(parseKnowledgeCommand(instruction));
    const seen = this.storage.getKv<string[]>(KNOWLEDGE_MESSAGES_KV) ?? [];
    if (seen.includes(messageId)) return true;
    const result = this.memory.runKnowledgeCommand(instruction, { dryRun });
    if (!result) return false;
    if (dryRun) return true;
    // Finish both synchronous writes before yielding to the other delivery channel.
    this.storage.setKv(KNOWLEDGE_MESSAGES_KV, [...seen.slice(-1023), messageId]);
    try {
      const category = result.item?.category;
      const label = !category || result.items?.some(m => m.category !== category) ? "记忆管理"
        : category === "term" ? "术语库" : category === "project_rule" ? "工程定位规则"
        : category === "fact" ? "项目事实" : "个人偏好";
      const cardId = await this.feishu.sendCard({
        header: { title: { tag: "plain_text", content: KNOWLEDGE_CARD_PREFIX + label } },
        elements: [{ tag: "div", text: { tag: "plain_text", content: result.message } }],
      }, { receiveId: owner, receiveIdType: "open_id" });
      if (cardId) {
        const latest = this.storage.getKv<string[]>(KNOWLEDGE_MESSAGES_KV) ?? [];
        this.storage.setKv(KNOWLEDGE_MESSAGES_KV, [...latest.slice(-1023), cardId]);
      }
    } catch {
      console.warn("[CyberStar] 记忆回执未送达，请在数字记忆中查看结果。");
    }
    return true;
  }

  // ---- Real-time WSClient handler for im.message.receive_v1 (/ai commands & Draft card follow-ups) ----

  async handleWsMessageReceive(raw: unknown): Promise<void> {
    const outer = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const evt = (
      outer.event && typeof outer.event === "object" ? outer.event : outer
    ) as Record<string, unknown>;

    const sender = (evt.sender ?? {}) as Record<string, unknown>;
    const senderIdObj = (sender.sender_id ?? {}) as Record<string, unknown>;
    const senderOpenId = String(senderIdObj.open_id ?? "");
    const senderType = String(sender.sender_type ?? "");
    if (senderType && senderType !== "user") return;

    // Strict owner guard: only allow the authorized user to trigger /ai commands or Draft follow-ups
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
    const chatType: CopilotChatType = String(msg.chat_type ?? "") === "group" ? "group" : "p2p";
    const isBotDm = chatType === "p2p";
    const parentMessageId = String(msg.parent_id ?? "").trim();
    const rootMessageId = String(msg.root_id ?? "").trim();

    const aiCmdCfg = this.configManager.config.aiCommand;
    const parsed = parseAiCommandText(text, aiCmdCfg.prefix);
    const inlineImageKeys = extractFeishuMessageImageKeys(msgType, rawContent);

    if (aiCmdCfg.enabled && (parsed.matched || (isBotDm && aiCmdCfg.allowBareBotDm && !parentMessageId)) &&
        await this.handleKnowledgeMessage(parsed.matched ? parsed.instruction : text, messageId, senderOpenId,
          msg.chat_type === "p2p" && !parentMessageId && (msgType === "text" || msgType === "post"))) return;

    // Universal Bot DM quote-reply to an existing /ai card -> approve action OR resume same agent session!
    if (isBotDm && parentMessageId && this.aiCommands && aiCmdCfg.enabled) {
      const linkedCmd = this.storage.getAiCommandByCardMessageId(parentMessageId);
      if (linkedCmd) {
        const followUpText = (parsed.matched ? parsed.instruction : text).trim();
        const inlineImageRefs: FeishuMessageImageRef[] = inlineImageKeys.map((imageKey) => ({
          messageId,
          imageKey,
        }));
        const imagePaths = await this.downloadImagesToTempPaths(inlineImageRefs);

        const EXPLICIT_ACTION_APPROVAL_RE =
          /^(?:确认|同意|执行|批准|可以|行|好的?[,，\s]*(?:执行|开始|确认|写入)?|确认执行|确认并执行|按方案执行|直接执行|ok|yes)[!！。.~～\s]*$/i;

        if (
          linkedCmd.taskMode === "action" &&
          linkedCmd.status === "awaiting_confirm" &&
          imagePaths.length === 0 &&
          aiCmdCfg.allowExternalActionExecution &&
          EXPLICIT_ACTION_APPROVAL_RE.test(followUpText)
        ) {
          void this.aiCommands.executeConfirmedAction(linkedCmd.id).catch((err) => {
            console.error(`[CyberStar] /ai 任务 #${linkedCmd.id} 引用确认执行失败：`, err);
          });
          return;
        }

        const isContinuable =
          linkedCmd.status === "awaiting_confirm" ||
          linkedCmd.status === "completed" ||
          linkedCmd.status === "committed" ||
          linkedCmd.status === "failed" ||
          linkedCmd.status === "cancelled";
        if (isContinuable && (followUpText || imagePaths.length > 0)) {
          await this.aiCommands.continueCommand(linkedCmd.id, followUpText, { imagePaths });
          return;
        }
      }
    }

    let isBareBotDmCmd = false;
    if (!parsed.matched) {
      // 1) Direct quote-reply to a Copilot draft card in Bot DM -> multi-turn draft refinement!
      if (isBotDm && parentMessageId) {
        if (this.storage.isCopilotDigestCard(parentMessageId)) return;
        const linkedDraft = this.storage.getCopilotDraftByCardMessageId(parentMessageId);
        if (linkedDraft) {
          await this.handleBotDmDraftFollowup({
            draft: linkedDraft,
            messageId,
            chatId,
            msgType,
            text,
            senderOpenId,
            senderName: authStatus.userName || "我",
            inlineImageKeys,
          });
          return;
        }
      }

      // 2) Direct natural-language message in CyberStar Bot DM (strictly owner-only) -> run as /ai command!
      if (
        isBotDm &&
        this.aiCommands &&
        aiCmdCfg.enabled &&
        aiCmdCfg.allowBareBotDm &&
        isEligibleBareBotDmInstruction(text)
      ) {
        isBareBotDmCmd = true;
      } else {
        return;
      }
    }

    if (!this.aiCommands || !aiCmdCfg.enabled) return;

    const recentSameChatDraft = !isBotDm
      ? this.storage.listCopilotDrafts({ chatId, limit: 1 })[0]
      : undefined;
    const chatName = isBotDm ? "CyberStar 机器人" : recentSameChatDraft?.chatName || chatId;

    let enrichedText = text;
    let recentMessages: Array<{ senderName: string; text: string; isSelf?: boolean }> | undefined;

    const toEnrich: FeishuUserMessageItem[] = [];
    const rawImageRefs: FeishuMessageImageRef[] = inlineImageKeys.map((imageKey) => ({
      messageId,
      imageKey,
    }));
    const priorityIds = new Set<string>([messageId]);

    if (parentMessageId) {
      const isKnownCard =
        Boolean(this.storage.getCopilotDraftByCardMessageId(parentMessageId)) ||
        Boolean(this.storage.getAiCommandByCardMessageId(parentMessageId));
      if (!isKnownCard && this.feishuUser.getSafeStatus().authorized) {
        try {
          const parentItems = await this.feishuUser.getMessageItems(parentMessageId, chatId);
          const parentMsg = parentItems.find((it) => it.messageId === parentMessageId) ?? parentItems[0];
          if (parentMsg && !parentMsg.deleted &&
              !this.isKnowledgeHistory(parentMsg, this.storage.getKv<string[]>(KNOWLEDGE_MESSAGES_KV) ?? [])) {
            toEnrich.push(parentMsg);
            priorityIds.add(parentMsg.messageId);
            if (parentMsg.images && parentMsg.images.length > 0) {
              rawImageRefs.push(...parentMsg.images);
            }
          }
        } catch {
          // Non-fatal: proceed without parent message lookup
        }
      }
    }

    if (inlineImageKeys.length > 0) {
      toEnrich.push({
        messageId,
        chatId,
        msgType,
        text,
        senderId: senderOpenId,
        senderType: senderType || "user",
        senderName: authStatus.userName || "我",
        createdAtMs: Date.now(),
        createdAtIso: new Date().toISOString(),
        deleted: false,
        threadId: String(msg.thread_id ?? ""),
        images: inlineImageKeys.map((imageKey) => ({ messageId, imageKey })),
      });
    }

    if (toEnrich.length > 0) {
      const { enriched } = await this.enrichMessagesWithImageRecognition(toEnrich, {
        chatName,
        priorityMessageIds: priorityIds,
        maxImages: 3,
      });
      const selfEnriched = enriched.find((m) => m.messageId === messageId);
      if (selfEnriched?.text) {
        enrichedText = selfEnriched.text;
      }
      const parentEnriched = parentMessageId
        ? enriched.find((m) => m.messageId === parentMessageId)
        : undefined;
      if (parentEnriched?.text.trim()) {
        recentMessages = [
          {
            senderName:
              parentEnriched.senderName || (parentEnriched.senderId === authStatus.openId ? "我" : "对方"),
            text: parentEnriched.text,
            isSelf: Boolean(authStatus.openId && parentEnriched.senderId === authStatus.openId),
          },
        ];
      }
    }

    const imagePaths = await this.downloadImagesToTempPaths(rawImageRefs);
    const prefixStr = aiCmdCfg.prefix || "/ai";
    const finalRawText = isBareBotDmCmd ? `${prefixStr} ${enrichedText}` : enrichedText;

    await this.aiCommands.enqueueCommand({
      feishuMessageId: messageId,
      sourceChannel: "ws_event",
      chatId,
      chatName,
      chatType,
      isBotDm,
      parentMessageId,
      rootMessageId,
      rawText: finalRawText,
      ...(recentMessages ? { recentMessages } : {}),
      ...(imagePaths.length > 0 ? { imagePaths } : {}),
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

    // A rewrite submit includes reply_text too. Its button name takes precedence over send.
    const rewriteButton = actionName.match(/^btn_rewrite_(\d+)_(concise|polite|defer)$/);
    if (actionName.startsWith("btn_rewrite_") && !rewriteButton) {
      return { toast: { type: "warning", content: "改写按钮已失效，请刷新卡片" } };
    }
    const actionKind = rewriteButton ? "rewrite" :
      String(actionValue.action ?? "") ||
      (actionName.startsWith("btn_meego_publish_") || "meego_comment" in formValue
        ? "meego_publish"
        : actionName.startsWith("btn_aicmd_exec_") || "action_user_note" in formValue
          ? "ai_cmd_execute_action"
          : actionName.startsWith("btn_aicmd_commit_") || "commit_message" in formValue
            ? "ai_cmd_commit"
            : actionName.startsWith("btn_aicmd_reply_") || "chat_reply_text" in formValue
              ? "ai_cmd_notify_chat"
              : actionName.startsWith("btn_refine_") ||
                  "refine_instruction" in formValue ||
                  "refine_project" in formValue
                ? "submit_refine"
                : actionName.startsWith("btn_send_") || "reply_text" in formValue
                  ? "send_reply"
                  : "");

    for (const [prefix, handler] of this.externalCardActionHandlers.entries()) {
      if (actionKind.startsWith(prefix)) {
        return handler({
          actionKind,
          actionValue,
          formValue,
          cardMessageId,
        });
      }
    }

    // Switching range refreshes the existing card, never sends a new reminder.
    const trendDays = String(actionValue.days) === "30" ? 30 : String(actionValue.days) === "7" ? 7 : 1;
    if (actionKind === "value_trend") {
      if (!this.memory || !["1", "7", "30"].includes(String(actionValue.days))) {
        return { toast: { type: "warning", content: "无法读取这个统计周期" } };
      }
      const { host, port } = this.configManager.config.server;
      const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      return { card: { type: "raw", data: FeishuClient.buildMemoryRecapCard(this.memory.buildDailyRecap(), {
        privateTarget: this.configManager.config.feishu.receiveIdType !== "chat_id",
        consoleUrl: `http://${safeHost}:${port}`, trendDays,
      }) } };
    }

    if (actionKind === "memory_mark_done" || actionKind === "memory_snooze_tomorrow" || actionKind === "memory_helped") {
      if (!this.memory) {
        return { toast: { type: "error", content: "数字记忆模块未启用" } };
      }
      const memoryId = Number(actionValue.memoryId ?? 0);
      if (!Number.isFinite(memoryId) || memoryId <= 0) {
        return { toast: { type: "error", content: "无效的待办 ID" } };
      }
      const cardKind = String(actionValue.cardKind ?? "recap") === "morning" ? "morning" : "recap";
      const previous = this.storage.getMemory(memoryId);
      if (!previous || previous.status !== "open" || previous.category !== "commitment" ||
          (actionValue.expectedUpdatedAt && actionValue.expectedUpdatedAt !== previous.updatedAt)) {
        return { toast: { type: "warning", content: "这项待办已变更，请查看最新状态" } };
      }
      const feedback = actionKind === "memory_helped";
      const updated = feedback
        ? this.memory.markHelped(memoryId, String(actionValue.expectedUpdatedAt ?? "")) ? previous : null
        : actionKind === "memory_mark_done"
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
              { consoleUrl, privateTarget: this.configManager.config.feishu.receiveIdType !== "chat_id" },
            )
          : FeishuClient.buildMemoryRecapCard(this.memory.buildDailyRecap(), {
            consoleUrl, trendDays, privateTarget: this.configManager.config.feishu.receiveIdType !== "chat_id",
          });

      return {
        toast: {
          type: actionKind === "memory_mark_done" ? "success" : "info",
          content: feedback
            ? "已记录「差点忘了」，待办仍保留。"
            : actionKind === "memory_mark_done"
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
        const m = actionName.match(/^btn_aicmd_(?:commit|reply|exec)_(\d+)$/);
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

      const fillOnly = this.resolveDeliveryChannel() === "web_browser" && this.configManager.config.feishuCopilot.webAutoFillOnly;
      const expectedDelivery = fillOnly ? "fill_only" : "send";
      if ((actionValue.expectedTurn !== undefined && Number(actionValue.expectedTurn) !== cmd.turnCount) ||
          (actionValue.expectedDelivery !== undefined && actionValue.expectedDelivery !== expectedDelivery)) {
        return {
          toast: { type: "warning", content: "任务或发送方式已变更，请核对更新后的卡片再操作" },
          card: { type: "raw", data: FeishuClient.buildAiCommandCard(cmd, feishuCfg.domain, fillOnly) },
        };
      }

      if (actionKind === "ai_cmd_execute_action" || actionKind === "ai_cmd_exec_retry") {
        if (!this.configManager.config.aiCommand.allowExternalActionExecution) {
          return {
            toast: {
              type: "warning",
              content: "已在配置中关闭「确认后执行外部动作」，请先在控制台开启",
            },
          };
        }
        if (cmd.taskMode !== "action" || !cmd.actionPlan) {
          return { toast: { type: "warning", content: "当前任务无待确认的执行方案" } };
        }
        if (cmd.actionExecuted && cmd.status === "completed") {
          return { toast: { type: "info", content: `任务 #${cmd.id} 已执行完成，无需重复操作` } };
        }
        if (cmd.status === "executing") {
          return { toast: { type: "info", content: `任务 #${cmd.id} 正在执行中，请勿重复点击` } };
        }

        const isRetry = actionKind === "ai_cmd_exec_retry";
        if (isRetry ? cmd.status !== "failed" && cmd.status !== "cancelled" : cmd.status !== "awaiting_confirm") {
          return {
            toast: { type: "warning", content: "方案状态已变更，请核对最新卡片后再操作" },
            card: { type: "raw", data: FeishuClient.buildAiCommandCard(cmd, feishuCfg.domain, fillOnly) },
          };
        }

        const finalNote =
          typeof formValue.action_user_note === "string"
            ? formValue.action_user_note.trim()
            : cmd.actionUserNote;

        const executing = this.storage.updateAiCommand(cmd.id, {
          status: "executing",
          actionUserNote: finalNote,
          errorMessage: "",
        })!;
        this.bus.emit({ type: "ai_command", data: { event: "updated", command: executing } });

        // Run local CLI agent execution asynchronously to stay well under Feishu's 3-second callback SLA
        void this.aiCommands
          .executeConfirmedAction(cmd.id, { userNote: finalNote, expectedTurn: cmd.turnCount })
          .catch(() => {});

        return {
          toast: {
            type: "info",
            content: `✅ 已确认！正在调用本地 Agent 执行动作并回读验收，完成后自动刷新卡片...`,
          },
          card: {
            type: "raw",
            data: FeishuClient.buildAiCommandCard(executing, feishuCfg.domain),
          },
        };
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
        if (cmd.replyFilled || cmd.replySent) {
          return {
            toast: {
              type: "info",
              content: cmd.replyFilled ? "已填入网页版，请在原会话核对发送状态" : "本轮结果已同步",
            },
            card: { type: "raw", data: FeishuClient.buildAiCommandCard(cmd, feishuCfg.domain) },
          };
        }
        const finalReply = resolveReplyText(
          "chat_reply_text" in formValue ? formValue.chat_reply_text : action.input_value,
          cmd.suggestedChatReply,
        );
        if (!finalReply) {
          return { toast: { type: "warning", content: "回复内容不能为空" } };
        }
        if (this.resolveDeliveryChannel() === "web_browser") {
          void this.aiCommands.notifyLinkedChat(cmd.id, finalReply, { expectedTurn: cmd.turnCount, expectedDelivery }).catch(() => {});
          return {
            toast: {
              type: "info",
              content: this.configManager.config.feishuCopilot.webAutoFillOnly
                ? "正在填入网页版，请核对后手动发送"
                : `正在通过飞书网页版发送修复结果到「${cmd.linkedChatName || "原会话"}」...`,
            },
          };
        }
        try {
          const updated = await this.aiCommands.notifyLinkedChat(cmd.id, finalReply, {
            skipPatchCard: true,
            expectedTurn: cmd.turnCount,
            expectedDelivery,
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
      let dismissed = 0;
      for (const id of new Set(rawIds)) {
        const d = this.storage.getCopilotDraft(id);
        if (!d || (cardMessageId && d.cardMessageId !== cardMessageId) ||
            (d.digestState !== "sent" && d.digestState !== "queued")) continue;
        const u =
          d.status === "pending" && !d.replyMessageId.startsWith("web_fill_") && !this.inFlightDraftOps.has(id)
            ? this.storage.updateCopilotDraft(id, {
                status: "dismissed",
                digestState: "sent",
                errorMessage: "",
              })!
            : d;
        if (u !== d) {
          dismissed++;
          if (!d.feishuMessageId.startsWith("sim_")) this.storage.activity.outcome(d.id, "dismissed");
        }
        updatedList.push(u);
      }
      this.bus.emit({ type: "copilot", data: { event: "digest_dismissed", draftIds: rawIds } });
      const { host, port } = this.configManager.config.server;
      const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      return {
        toast: { type: "info", content: `已忽略汇总中的 ${dismissed} 条待处理消息` },
        card: {
          type: "raw",
          data: FeishuClient.buildCopilotDigestCard(updatedList, {
            consoleUrl: `http://${safeHost}:${port}`,
            dismissed: true,
          }),
        },
      };
    }

    // Resolve draft ID from actionName ("btn_send_12" / "btn_refine_12"), actionValue.draftId, or cardMessageId
    let draftId = Number(rewriteButton?.[1] ?? actionValue.draftId ?? 0);
    if (!Number.isFinite(draftId) || draftId <= 0) {
      const m = actionName.match(/^btn_(?:send|refine)_(\d+)(?:_(?:send|fill_only))?$/);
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

    if (draft.digestState === "sent") {
      return { toast: { type: "info", content: "请在工作台处理汇总中的单条消息" } };
    }
    if (actionKind === "resolve" || actionKind === "reopen") {
      if (!cardMessageId || cardMessageId !== draft.cardMessageId) {
        return { toast: { type: "warning", content: "卡片已失效，请从工作台操作" } };
      }
      try {
        const updated = await this.setDraftResolution(draft.id, actionKind === "resolve" ? "manual" : "", true);
        return {
          toast: { type: "success", content: actionKind === "resolve" ? "已处理，未发送消息" : "已恢复到待处理" },
          card: { type: "raw", data: this.buildDraftCard(updated) },
        };
      } catch (err) {
        return { toast: { type: "warning", content: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (draft.status === "resolved") {
      return {
        toast: { type: "info", content: "这条消息已处理，请先恢复再操作" },
        card: { type: "raw", data: this.buildDraftCard(draft) },
      };
    }
    if (
      actionKind !== "dismiss" && actionKind !== "send_reply" &&
      (this.inFlightDraftOps.has(draft.id) || !this.isEditable(draft))
    ) {
      return {
        toast: { type: "warning", content: "草稿已处理或正在发送，请检查最新状态" },
        card: { type: "raw", data: this.buildDraftCard(draft) },
      };
    }

    if (actionKind === "plan_action") {
      if (!this.aiCommands || !this.configManager.config.aiCommand.enabled) {
        return { toast: { type: "warning", content: "/ai 动作执行模块未启用" } };
      }
      if (!this.configManager.config.aiCommand.allowExternalActionExecution) {
        return {
          toast: { type: "warning", content: "当前配置已关闭「确认后执行外部动作」" },
        };
      }
      if (!draftCardLinks(draft.originalText, this.configManager.config.extensions).actionLabel) {
        return { toast: { type: "warning", content: "当前设置下该草稿不再支持拟定执行方案" } };
      }
      const prefixStr = this.configManager.config.aiCommand.prefix || "/ai";
      const created = await this.aiCommands.enqueueCommand({
        feishuMessageId: `draft_action_${draft.id}_${Date.now()}`,
        sourceChannel: "draft_card",
        chatId: draft.chatId,
        chatName: draft.chatName || draft.senderName || "飞书会话",
        chatType: draft.chatType,
        isBotDm: false,
        rawText: `${prefixStr} #${draft.id} 请结合草稿 #${draft.id} 中的消息和链接，先只读核验本人相关记录与本机信息，拟定待确认的执行方案（确认后再代为写入/更新）`,
        explicitDraftId: draft.id,
        explicitTaskMode: "action",
        sendCard: true,
      });
      if (!created) {
        return { toast: { type: "warning", content: "派发动作规划任务失败" } };
      }
      return {
        toast: {
          type: "info",
          content: `🤖 已派发任务 #${created.id}：本地 Agent 将先只读核验并推送「待确认执行方案卡片」`,
        },
      };
    }

    if (actionKind === "open_refine") {
      return {
        card: {
          type: "raw",
          data: this.buildDraftCard(draft, { refineExpanded: true }),
        },
      };
    }

    if (actionKind === "close_refine") {
      return {
        card: {
          type: "raw",
          data: this.buildDraftCard(draft, { refineExpanded: false }),
        },
      };
    }

    if (actionKind === "submit_refine") {
      const instruction =
        typeof formValue.refine_instruction === "string"
          ? formValue.refine_instruction.trim()
          : "";
      const projectChoice =
        typeof formValue.refine_project === "string" ? formValue.refine_project.trim() : "auto";

      let mode: DraftRefineMode = "auto";
      const projectIds: number[] = [];
      if (projectChoice === "none") {
        mode = "rewrite";
      } else if (projectChoice.startsWith("project:")) {
        const pid = Number.parseInt(projectChoice.slice("project:".length), 10);
        if (Number.isFinite(pid) && pid > 0) {
          projectIds.push(pid);
          mode = "investigate";
        }
      }

      if (!instruction && projectIds.length === 0) {
        return {
          toast: {
            type: "warning",
            content: "请输入补充/纠偏指示，或下拉选择要切换排查的本地工程",
          },
        };
      }
      if (this.activeRefineJobs.has(draft.id)) {
        return {
          toast: { type: "info", content: "该草稿正在按上一条指示推进中，请稍候片刻..." },
        };
      }

      const finalInstruction =
        instruction ||
        `请改在指定工程中重新排查原消息问题并给出更准确的回复草稿`;
      void this.refineDraft(draft.id, {
        instruction: finalInstruction,
        projectIds: projectIds.length > 0 ? projectIds : undefined,
        mode,
        source: "card",
      }).catch(() => {});

      return {
        toast: {
          type: "info",
          content: "🚀 正在按你的指示继续推进草稿，完成后将原位刷新卡片...",
        },
        card: {
          type: "raw",
          data: this.buildDraftCard(draft, { refineExpanded: false }),
        },
      };
    }

    if (actionKind === "resolve_links") {
      const cfg = this.configManager.config.feishuCopilot;
      if (!cfg.enableLinkResolution) {
        return { toast: { type: "warning", content: "本地 Agent 链接解析已在配置中关闭" } };
      }
      if (!this.linkResolver) {
        return { toast: { type: "warning", content: "链接解析服务未初始化" } };
      }
      if (this.activeLinkJobs.has(draft.id)) {
        return { toast: { type: "info", content: "该草稿正在解析链接，请稍候片刻..." } };
      }
      const engineSpec = this.linkResolver.getConfiguredEngine();
      if (!engineSpec && !draftCardLinks(draft.originalText, this.configManager.config.extensions).links.some(canReadPublicly)) {
        return {
          toast: {
            type: "warning",
            content: "未检测到本地 CLI Agent，请先在 /ai 设置中选择 Codex CLI 或 Antigravity CLI",
          },
        };
      }
      const forceRefresh =
        actionValue.forceRefresh === "1" || actionValue.forceRefresh === true;
      const engineLabel = engineSpec?.engine === "agy_cli" ? "Antigravity CLI" : "Codex CLI";
      void this.resolveLinksForDraft(draft.id, {
        mode: "manual",
        forceRefresh,
        updateCardOnFailure: true,
      }).catch(() => {});
      return {
        toast: {
          type: "info",
          content: engineSpec
            ? `🔗 正在通过本地 ${engineLabel} 只读解析链接并更新草稿，完成后自动刷新卡片...`
            : "🔗 正在读取公开网页，完成后自动刷新卡片...",
        },
      };
    }

    if (actionKind === "net_probe") {
      if (!this.configManager.config.feishuCopilot.enableQuickNetworkProbe) {
        return { toast: { type: "warning", content: "卡片只读网络自检已在配置中关闭" } };
      }
      const rawKind = String(actionValue.kind ?? "").trim();
      const kind: NetworkProbeKind | null =
        rawKind === "ping" || rawKind === "dns" || rawKind === "http" ? rawKind : null;
      const target = String(actionValue.target ?? "").trim();
      if (!kind || !target || !validateProbeTarget(kind, target).ok) {
        return { toast: { type: "error", content: "探测参数无效，已安全拦截" } };
      }
      void this.runNetworkProbeForDraft(draft.id, kind, target).catch(() => {});
      return {
        toast: {
          type: "info",
          content: `🧪 正在本机执行只读 ${kind.toUpperCase()} 探测（${target.slice(0, 40)}），完成后自动回填草稿...`,
        },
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
      const rawStyle = rewriteButton?.[2] ?? String(actionValue.style ?? "");
      const replyText = typeof formValue.reply_text === "string" ? formValue.reply_text : undefined;
      const style: CopilotRewriteStyle =
        rawStyle === "concise" || rawStyle === "polite" || rawStyle === "defer"
          ? rawStyle
          : "concise";
      const styleMeta = getRewriteStyleMeta(style);

      // If LLM is enabled, run asynchronously to stay well under Feishu's 3-second callback timeout,
      // then patch the card in-place with the newly generated draft.
      if (this.ai.isReady()) {
        void this.regenerateDraft(draft.id, undefined, style, { replyText }).catch(() => {});
        return {
          toast: { type: "info", content: `正在按「${styleMeta.label}」风格重写草稿...` },
        };
      }

      try {
        const updated = await this.regenerateDraft(draft.id, undefined, style, {
          skipPatchCard: true,
          replyText,
        });
        return {
          toast: { type: "success", content: `已切换为「${styleMeta.label}」风格模板` },
          card: { type: "raw", data: this.buildDraftCard(updated) },
        };
      } catch (err) {
        // Replacing the card here would reset the user's unsaved form input.
        return { toast: { type: "warning", content: err instanceof Error ? err.message : String(err) } };
      }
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
            data: this.buildDraftCard(updated),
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
      if (this.inFlightDraftOps.has(draft.id) || draft.status === "sending" || draft.status === "sent") {
        return { toast: { type: "warning", content: "草稿已发送或正在发送，无法忽略" } };
      }
      const updated = await this.dismissDraft(draft.id, { skipPatchCard: true });
      return {
        toast: {
          type: "info",
          content: updated.replyMessageId.startsWith("web_fill_") ? "已标记处理完成" : "已忽略该条消息",
        },
        card: {
          type: "raw",
          data: this.buildDraftCard(updated),
        },
      };
    }

    if (actionKind === "send_reply") {
      if (draft.status === "sent" || draft.status === "dismissed") {
        return { toast: { type: "info", content: "该草稿已处理" } };
      }
      if (draft.replyMessageId.startsWith("web_fill_")) {
        return { toast: { type: "info", content: "已填入网页版，请核对后手动发送" } };
      }
      const finalReply = resolveReplyText(
        "reply_text" in formValue ? formValue.reply_text : action.input_value,
        draft.editedReply || draft.suggestedReply,
      );
      if (!finalReply) {
        return {
          toast: { type: "warning", content: "回复内容不能为空" },
        };
      }

      const isSim = draft.feishuMessageId.startsWith("sim_");
      if (this.inFlightDraftOps.has(draft.id) || draft.status === "sending") {
        return { toast: { type: "info", content: "该草稿正在发送中，请勿重复点击" } };
      }
      const viaWeb = !isSim && this.resolveDeliveryChannel() === "web_browser";
      const expectedDelivery = viaWeb && this.configManager.config.feishuCopilot.webAutoFillOnly
        ? "fill_only" : "send";
      // A legacy card does not identify which action the owner saw. Refresh it before delivery.
      if (!isSim && actionName !== `btn_send_${draft.id}_${expectedDelivery}`) {
        return {
          toast: { type: "warning", content: "发送方式需重新确认。未发送，请核对更新后的卡片。" },
          card: { type: "raw", data: this.buildDraftCard({ ...draft, editedReply: finalReply }) },
        };
      }
      if (viaWeb) {
        // Run Playwright delivery asynchronously so we stay well within Feishu's 3-second callback SLA,
        // then patch the Feishu card in-place when finished.
        void this.approveAndSendDraft(draft.id, finalReply, { expectedDelivery }).catch(() => {});
        const sendingDraft = this.storage.getCopilotDraft(draft.id) ?? draft;
        return {
          toast: {
            type: "info",
            content: expectedDelivery === "fill_only" ? "正在填入网页版，请核对后手动发送" : "已确认，正在通过飞书网页版发送...",
          },
          card: {
            type: "raw",
            data: this.buildDraftCard(sendingDraft),
          },
        };
      }

      try {
        const updated = await this.approveAndSendDraft(draft.id, finalReply, {
          skipPatchCard: true,
          expectedDelivery,
        });
        return {
          toast: {
            type: "success",
            content: isSim ? "演练回调成功：已确认模拟回复" : "已以本人身份发送回复",
          },
          card: {
            type: "raw",
            data: this.buildDraftCard(updated),
          },
        };
      } catch (err) {
        const failed = this.storage.getCopilotDraft(draft.id) ?? draft;
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          toast: { type: "error", content: `发送失败：${errMsg.slice(0, 60)}` },
          card: {
            type: "raw",
            data: this.buildDraftCard(failed),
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

  // A digest's message ID belongs to the whole batch. Never replace it with a single draft.
  private async patchDraftCard(draft: CopilotDraftRecord, linkExtensions?: ExtensionConfig): Promise<void> {
    const key = draft.cardMessageId;
    if (!key || draft.digestState === "sent" || !this.feishu.isConfigured()) return;
    // Serialize edits to each card, and drop superseded revisions while waiting on Feishu.
    const previous = this.draftCardPatches.get(key);
    const patch = (async () => {
      if (previous) await previous;
      assertLinkContextCurrent(linkExtensions, this.configManager.config.extensions);
      const current = this.storage.getCopilotDraft(draft.id);
      if (current?.cardMessageId !== key || current.updatedAt !== draft.updatedAt || current.digestState === "sent") return;
      await this.feishu.patchCard(key, this.buildDraftCard(current));
    })().catch(() => {
      // A remote refresh must never roll back a local change or trigger a resend.
    });
    this.draftCardPatches.set(key, patch);
    try {
      await patch;
    } finally {
      if (this.draftCardPatches.get(key) === patch) this.draftCardPatches.delete(key);
    }
  }

  private async sendDraftCard(draft: CopilotDraftRecord): Promise<CopilotDraftRecord> {
    let id: string;
    try {
      id = await this.feishu.sendCard(this.buildDraftCard(draft));
    } catch (err) {
      // A delayed push error belongs to the old revision. Keep any newer action undoable.
      const current = this.storage.getCopilotDraft(draft.id);
      if (current && current.updatedAt !== draft.updatedAt) return current;
      throw err;
    }
    if (id && !draft.feishuMessageId.startsWith("sim_")) this.storage.activity.pushed(draft.id);
    const current = this.storage.bindDraftCard(draft.id, id);
    if (current && current.updatedAt !== draft.updatedAt) void this.patchDraftCard(current);
    return current ?? draft;
  }

  private recordHabit(draft: CopilotDraftRecord, action: "send" | "reaction" | "dismiss" | "reply", text?: string, at?: number) {
    if (!replyHabitLearningEnabled(this.configManager.config.memory)) return;
    try {
      recordReplyHabit(this.storage, draft, action, {
        text, at, suggested: draft.suggestedReply, addressed: draft.addressed,
        aiTag: this.configManager.config.feishuCopilot.aiGeneratedTagText,
      });
    } catch {
      // Failure to store optional personalization must not turn a delivered reply into a failed send.
      console.warn("[CyberStar] 未能更新个人习惯");
    }
  }

  async setDraftResolution(
    id: number, resolution: NonNullable<CopilotDraftRecord["resolution"]>, skipPatchCard = false,
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(id);
    if (!draft || this.inFlightDraftOps.has(id) || (resolution
      ? draft.status !== "pending" && draft.status !== "failed"
      : draft.status !== "resolved")) {
      throw new Error("草稿状态已变化，请刷新后重试");
    }
    const detachDigest = !resolution && draft.digestState === "sent";
    const updated = this.storage.updateCopilotDraft(id, {
      status: resolution ? "resolved" : draft.errorMessage ? "failed" : "pending",
      resolution,
      autoResolveAfter: resolution ? draft.autoResolveAfter : Date.now(),
      // Reopening is local. An old queued reminder must not fire again.
      digestState: draft.digestState === "queued" || detachDigest ? "none" : draft.digestState,
      ...(detachDigest ? { cardMessageId: "" } : {}),
      // Retain delivery failure details for undo, but not a stale push warning.
      errorMessage: resolution && draft.status === "pending" ? "" : draft.errorMessage,
    })!;
    if (resolution !== "task" && !draft.feishuMessageId.startsWith("sim_")) {
      this.storage.activity.outcome(id, resolution || "undo");
    }
    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    if (!resolution && draft.resolution === "reply") forgetReplyHabit(this.storage, id);
    if (!skipPatchCard || this.draftCardPatches.has(updated.cardMessageId)) void this.patchDraftCard(updated);
    return updated;
  }

  private isEditable(draft: CopilotDraftRecord): boolean {
    return (draft.status === "pending" || draft.status === "failed") &&
      !draft.replyMessageId.startsWith("web_fill_");
  }

  // Re-read after asynchronous model/tool calls. A reply, dismissal, or another edit wins over
  // a late result. Comparing the text also handles two revisions in the same millisecond.
  private assertDraftCurrent(snapshot: CopilotDraftRecord): void {
    const latest = this.storage.getCopilotDraft(snapshot.id);
    if (!latest || !this.isEditable(latest) || this.inFlightDraftOps.has(snapshot.id) ||
        latest.feishuMessageId !== snapshot.feishuMessageId || latest.status !== snapshot.status ||
        latest.editedReply !== snapshot.editedReply || latest.suggestedReply !== snapshot.suggestedReply ||
        latest.originalText !== snapshot.originalText || latest.replyMessageId !== snapshot.replyMessageId) {
      throw new Error("草稿已变更或正在处理，本次结果未覆盖原稿，请刷新后重试");
    }
  }

  async approveAndSendDraft(
    draftId: number,
    customReplyText?: string,
    opts: { skipPatchCard?: boolean; expectedDelivery?: "fill_only" | "send" } = {},
  ): Promise<CopilotDraftRecord> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    if (draft.status === "sent") {
      if (opts.expectedDelivery) throw new Error("该草稿已在其他地方处理，本次未重复发送。");
      return draft;
    }
    if (draft.status === "dismissed" || draft.status === "resolved") throw new Error("该草稿已处理");
    if (draft.replyMessageId.startsWith("web_fill_")) {
      throw new Error("已填入网页版，请核对后手动发送");
    }
    if (draft.status === "sending" || this.inFlightDraftOps.has(draftId)) {
      throw new Error(`草稿 #${draftId} 正在发送中，请勿重复操作`);
    }

    const rawReplyText = resolveReplyText(customReplyText, draft.editedReply || draft.suggestedReply);
    if (!rawReplyText) {
      throw new Error("回复内容不能为空");
    }
    const copilotCfg = this.configManager.config.feishuCopilot;
    const isSimulated = draft.feishuMessageId.startsWith("sim_");
    const viaWeb = !isSimulated && this.resolveDeliveryChannel() === "web_browser";
    const fillOnly = viaWeb && copilotCfg.webAutoFillOnly;
    if (!isSimulated && opts.expectedDelivery !== undefined &&
        opts.expectedDelivery !== (fillOnly ? "fill_only" : "send")) {
      throw new Error("发送方式已变化，未发送也未填入。请刷新设置后重新确认。");
    }
    const replyText = applyAiGeneratedTag(rawReplyText, {
      enabled: copilotCfg.appendAiGeneratedTag,
      tagText: copilotCfg.aiGeneratedTagText,
    });

    this.inFlightDraftOps.add(draftId);
    let replyMessageId = "";

    try {
      if (isSimulated) {
        replyMessageId = `sim_reply_${crypto.randomBytes(6).toString("hex")}`;
      } else if (viaWeb) {
        const sendingDraft = this.storage.updateCopilotDraft(draft.id, {
          editedReply: replyText,
          status: "sending",
          errorMessage: "",
        });
        this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: sendingDraft } });
        const webRes = await this.webSender.sendMessageToChat({
          chatId: draft.chatId,
          chatName: draft.chatName,
          senderName: draft.senderName,
          chatType: draft.chatType,
          text: replyText,
          fillOnly,
        });
        if (!webRes.delivered && !webRes.filledOnly) throw new Error("网页版尚未确认发送");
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

      const filledOnly = replyMessageId.startsWith("web_fill_");
      const updated = this.storage.updateCopilotDraft(draft.id, {
        editedReply: replyText,
        replyMessageId,
        status: filledOnly ? "pending" : "sent",
        ...(draft.digestState === "queued" ? { digestState: "none" as const } : {}),
        errorMessage: "",
      })!;
      if (!isSimulated && !filledOnly) {
        const tag = copilotCfg.aiGeneratedTagText;
        const edited = stripAiGeneratedTag(replyText, tag) !== stripAiGeneratedTag(draft.suggestedReply, tag);
        this.storage.activity.outcome(draft.id, edited ? "edited" : "adopted");
      }

      if (!opts.skipPatchCard) await this.patchDraftCard(updated);

      this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
      if (!filledOnly) this.recordHabit(updated, "send", replyText);
      if (this.memory && !filledOnly) {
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
      if (!opts.skipPatchCard) await this.patchDraftCard(failed);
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
    if (!this.isEditable(draft)) {
      throw new Error("草稿已处理、已填入或正在发送，未发送表情");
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
        ...(draft.digestState === "queued" ? { digestState: "none" as const } : {}),
        errorMessage: "",
      })!;
      if (!isSimulated) this.storage.activity.outcome(draft.id, "reactions");
      this.recordHabit(updated, "reaction");

      if (!opts.skipPatchCard) await this.patchDraftCard(updated);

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
    if (draft.status === "sent" || draft.status === "sending" || this.inFlightDraftOps.has(draftId)) {
      throw new Error("草稿已发送或正在发送，无法忽略");
    }
    if (draft.status === "dismissed" || draft.status === "resolved") return draft;
    const updated = this.storage.updateCopilotDraft(draft.id, {
      status: "dismissed",
      errorMessage: "",
    })!;
    if (!draft.feishuMessageId.startsWith("sim_")) {
      this.storage.activity.outcome(draft.id, draft.replyMessageId.startsWith("web_fill_") ? "manual" : "dismissed");
    }
    this.recordHabit(updated, "dismiss");

    if (!opts.skipPatchCard) await this.patchDraftCard(updated);

    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    return updated;
  }

  async regenerateDraft(
    draftId: number,
    extraInstruction?: string,
    rewriteStyle?: CopilotRewriteStyle,
    opts: { skipPatchCard?: boolean; replyText?: string } = {},
  ): Promise<CopilotDraftRecord> {
    let draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    this.assertDraftCurrent(draft);
    draft = await this.maybeEnrichLegacyImageDraft(draft);

    const draftCtx = this.buildDraftContextWithAgents({
      chatId: draft.chatId,
      chatName: draft.chatName,
      chatType: draft.chatType,
      senderId: draft.senderId,
      senderName: draft.senderName,
      messageText: draft.originalText,
    });

    const cachedLinks = this.buildCachedLinkContext(draft.originalText);
    // Feishu submits the prefilled suggestion even when the user hasn't edited it.
    const hasManualEdits = !!draft.editedReply ||
      (opts.replyText !== undefined && opts.replyText !== draft.suggestedReply);
    if (hasManualEdits && !this.ai.isReady()) {
      throw new Error("AI 未启用或配置不完整，无法改写，已保留手动编辑的内容");
    }
    const aiRes = await this.ai.draftFeishuReply({
      chatName: draft.chatName,
      chatType: draft.chatType,
      senderName: draft.senderName,
      messageText: draft.originalText,
      selfName: this.feishuUser.getSafeStatus().userName || undefined,
      hostPlatform: formatLocalHostPlatform(),
      urgentKeywords: this.configManager.config.filters.urgentKeywords,
      customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
      extraInstruction,
      rewriteStyle,
      rewriteSource: resolveReplyText(opts.replyText, draft.editedReply || draft.suggestedReply),
      allowSilentSkip: false,
      memoryContext: draftCtx.memoryPromptBlock,
      projectAgentsContext: draftCtx.projectAgentsContext,
      linkContext: cachedLinks.promptBlock || undefined,
      enableEmojiReactions: this.configManager.config.feishuCopilot.enableEmojiReactions,
    });

    assertLinkContextCurrent(cachedLinks.extensions, this.configManager.config.extensions);
    this.assertDraftCurrent(draft);
    const suggestedReply = aiRes.suggestedReply?.trim();
    if (!suggestedReply) throw new Error("AI 未返回有效回复，已保留原稿");
    const updated = this.storage.updateCopilotDraft(draft.id, {
      suggestedReply,
      editedReply: "",
      status: "pending",
      errorMessage: "",
    })!;

    if (!opts.skipPatchCard) await this.patchDraftCard(updated, cachedLinks.extensions);

    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    return updated;
  }

  async investigateAndPatchDraft(draftId: number): Promise<CopilotDraftRecord | null> {
    if (!this.investigator) return null;
    let draft = this.storage.getCopilotDraft(draftId);
    if (!draft) return null;
    this.assertDraftCurrent(draft);
    draft = await this.maybeEnrichLegacyImageDraft(draft);

    const invCtx = this.buildDraftContextWithAgents({
      chatId: draft.chatId,
      chatName: draft.chatName,
      chatType: draft.chatType,
      senderId: draft.senderId,
      senderName: draft.senderName,
      messageText: draft.originalText,
    });

    const check = {
      question: draft.originalText,
      chatName: draft.chatName,
      senderName: draft.senderName,
      memoryContext: invCtx.memoryPromptBlock,
      maxSteps: 6,
    };
    const inv = await this.investigator.investigate(check);
    if (!inv.ok) {
      return draft;
    }

    const { draft: updated } = await this.applyDraftInvestigation(draft, inv, check);
    await this.patchDraftCard(updated);
    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    return updated;
  }

  // Either the investigator or the writer can identify a remaining lookup. Give them one
  // shared retry, then withhold any request to have a colleague do that lookup.
  private async finishDraftInvestigation<T extends { suggestedReply: string }>(
    check: InvestigationInput,
    first: ProjectInvestigationResult,
    compose: (inv: ProjectInvestigationResult) => Promise<T>,
    ensureCurrent: () => void,
  ) {
    ensureCurrent();
    let lookup = first.nextLookup;
    if (!lookup) {
      const result = await compose(first);
      if (!asksForProjectLookup(result.suggestedReply)) return { inv: first, result };
      lookup = result.suggestedReply;
      ensureCurrent();
    }
    const inv = this.investigator && first.projectsInspected.length
      ? await this.investigator.continueDraftInvestigation(check, first, lookup)
      : first;
    ensureCurrent();
    const result = await compose(inv);
    if (asksForProjectLookup(result.suggestedReply)) {
      return { inv, result: { ...result, suggestedReply: "" } };
    }
    return { inv, result };
  }

  private async draftIncomingReply(
    input: Parameters<AITriageClient["draftFeishuReply"]>[0],
    context: {
      question: string;
      projects: ProjectMatchHit[];
      excludeFileNames?: string[];
      extensions?: ExtensionConfig;
    },
  ): Promise<{ aiRes: CopilotDraftResult; findings?: string }> {
    const cfg = this.configManager.config.memory;
    if (!this.investigator || !cfg.enabled || !cfg.injectProjectsIntoDrafts || !cfg.autoInvestigateOnDraft ||
        !context.projects.length || !this.ai.isReady() ||
        !shouldAutoInvestigateQuestion(context.question, context.excludeFileNames)) {
      return { aiRes: await this.ai.draftFeishuReply(input) };
    }
    const check = {
      question: [context.question, input.linkContext].filter(Boolean).join("\n\n"),
      chatName: input.chatName,
      senderName: input.senderName,
      memoryContext: input.memoryContext,
      projectIds: context.projects.slice(0, 2).map((p) => p.project.id),
      maxSteps: 5,
    };
    const ensureCurrent = () => assertLinkContextCurrent(context.extensions, this.configManager.config.extensions);
    const first = await this.investigator.investigate(check);
    if (!first.ok) {
      ensureCurrent();
      return { aiRes: await this.ai.draftFeishuReply(input) };
    }

    const compose = async (inv: ProjectInvestigationResult): Promise<CopilotDraftResult> => {
      const summary = inv.summary || input.messageText.slice(0, 50);
      const reason = formatAutoInvestigation(inv);
      if (inv.hasClearAnswer !== false && !isUncertainOrFillerReply(inv.suggestedReply)) {
        const urgent = input.explicitlyAddressedToMe !== undefined &&
          input.urgentKeywords?.some((kw) => kw.trim() && input.messageText.includes(kw.trim()));
        return {
          shouldNotify: true, hasClearAnswer: true, urgency: urgent ? "high" : "normal",
          summary, suggestedReply: inv.suggestedReply.trim(), reason,
        };
      }
      if (input.explicitlyAddressedToMe === false && input.allowSilentSkip !== false) {
        return {
          shouldNotify: false, hasClearAnswer: false, urgency: "low", summary,
          suggestedReply: "", suggestedReaction: "", reason: "非明确提问，且排查本地工程后暂无明确答案，无需回复",
        };
      }
      const written = await this.ai.draftFeishuReply({ ...input, investigationSummary: summary });
      return { ...written, summary, reason };
    };
    const { inv, result } = await this.finishDraftInvestigation(check, first, compose, ensureCurrent);
    if (result.shouldNotify && !result.suggestedReply && input.useTemplateFallback !== false) {
      return {
        aiRes: { ...result, hasClearAnswer: false, suggestedReply: INCONCLUSIVE_PROJECT_REPLY, suggestedReaction: "" },
        findings: inv.summary,
      };
    }
    return { aiRes: result, findings: inv.summary };
  }

  private async applyDraftInvestigation(
    draft: CopilotDraftRecord,
    first: ProjectInvestigationResult,
    check: InvestigationInput,
    followup?: { instruction: string; shortInst: string },
  ): Promise<DraftRefineResult> {
    const newReply = (text: string) => {
      const reply = text.trim();
      return reply === draft.suggestedReply.trim() || reply === draft.editedReply.trim() ? "" : reply;
    };
    // The investigator intentionally withholds uncertain answers. For an explicit check,
    // rewrite the latest findings, not the stale reply or the investigator's private analysis.
    const draftReply = async (inv: ProjectInvestigationResult) => {
      const direct = inv.hasClearAnswer === false ? "" : newReply(inv.suggestedReply);
      if (direct || !this.ai.isReady()) return { suggestedReply: direct };
      const rewritten = await this.ai.draftFeishuReply({
        chatName: draft.chatName,
        chatType: draft.chatType,
        senderName: draft.senderName,
        messageText: draft.originalText,
        selfName: this.feishuUser.getSafeStatus().userName || undefined,
        customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
        memoryContext: check.memoryContext,
        rewriteSource: inv.summary,
        extraInstruction: [
          followup ? `用户最新追问：${followup.instruction}` : "",
          !asksForProjectLookup(draft.editedReply || draft.suggestedReply)
            ? `上一版回复（仅供对照，不是事实依据）：${draft.editedReply || draft.suggestedReply}`
            : "",
          "将本轮工程排查摘要改写成给同事的简短回复，直接回应原消息和追问，不要重复上一版。",
          "只陈述本轮已核实的事实，说明还有哪些影响无法确认。不得猜测结论、透露内部路径或转述用户指示。",
        ].filter(Boolean).join("\n"),
        allowSilentSkip: false,
        enableEmojiReactions: false,
      }).catch(() => null);
      return { suggestedReply: rewritten?.suggestedReply.trim() ?? "" };
    };

    const { inv, result } = await this.finishDraftInvestigation(check, first, draftReply, () => this.assertDraftCurrent(draft));
    // Don't re-offer a rejected lookup from a legacy suggestion if both passes were inconclusive.
    const staleLookup = !draft.editedReply && asksForProjectLookup(draft.suggestedReply);
    const suggestedReply = newReply(result.suggestedReply) ||
      (staleLookup && inv.hasClearAnswer === false ? INCONCLUSIVE_PROJECT_REPLY : "");

    const projectsInspected = inv.projectsInspected.map((p) => p.name);
    const names = projectsInspected.join("、");
    const locations = inv.locations.slice(0, 2).map((l) => `${l.project}/${l.relPath}:${l.line}`);
    const error = suggestedReply ? "" : "本轮排查未生成新回复，已保留原稿";
    const aiReason = [
      `${followup ? "💬 已按指示重查工程" : "🔍 已查本地工程"} ${names}（${inv.steps.length}步）`,
      error,
      locations.length ? `定位：${locations.join("、")}` : "",
      followup ? `指示：${followup.shortInst}` : "",
    ].filter(Boolean).join(" · ");

    this.assertDraftCurrent(draft);
    const updated = this.storage.updateCopilotDraft(draft.id, {
      aiSummary: inv.summary || draft.aiSummary,
      aiReason,
      ...(suggestedReply ? { suggestedReply, editedReply: "", suggestedReaction: "" } : {}),
      ...(suggestedReply && followup ? { status: "pending", errorMessage: "" } : {}),
    })!;
    return {
      draft: updated,
      action: "investigate",
      projectsInspected,
      summaryNote: error || `已排查工程 ${names} 并更新草稿`,
      ...(error ? { error } : {}),
    };
  }

  /**
   * Run an explicitly user-confirmed read-only network diagnostic (ping/dns/http) for a draft,
   * then rewrite the suggested reply with real measured results and patch the Feishu card in-place.
   */
  async runNetworkProbeForDraft(
    draftId: number,
    explicitKind?: NetworkProbeKind,
    explicitTarget?: string,
    opts: { skipPatchCard?: boolean } = {},
  ): Promise<{ draft: CopilotDraftRecord; probe: NetworkProbeResult }> {
    const draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }

    this.assertDraftCurrent(draft);
    let kind = explicitKind;
    let target = explicitTarget?.trim();
    if (!kind || !target) {
      const detected = detectNetworkProbeSuggestion(`${draft.originalText}\n${draft.aiSummary}`);
      if (!detected) {
        throw new Error("未在原消息中识别到可探测的 IP、域名或接口地址");
      }
      kind = detected.kind;
      target = detected.target;
    }

    const probe = await runSafeNetworkProbe(kind, target);
    const hostPlatform = formatLocalHostPlatform();
    const selfName = this.feishuUser.getSafeStatus().userName || undefined;

    let nextReply = probe.ok
      ? `刚在 ${hostPlatform} 本机实测了一下：${probe.summary}`
      : `刚在 ${hostPlatform} 本机测了一下（${probe.summary}），麻烦也帮确认下服务端或网络侧状态。`;
    let nextSummary = draft.aiSummary;

    if (this.ai.isReady()) {
      try {
        const probeCtx = this.buildDraftContextWithAgents({
          chatId: draft.chatId,
          chatName: draft.chatName,
          chatType: draft.chatType,
          senderId: draft.senderId,
          senderName: draft.senderName,
          messageText: draft.originalText,
        });
        const aiRes = await this.ai.draftFeishuReply({
          chatName: draft.chatName,
          chatType: draft.chatType,
          senderName: draft.senderName,
          messageText: draft.originalText,
          selfName,
          hostPlatform,
          urgentKeywords: this.configManager.config.filters.urgentKeywords,
          customSystemPrompt: this.configManager.config.feishuCopilot.systemPrompt,
          allowSilentSkip: false,
          projectAgentsContext: probeCtx.projectAgentsContext,
          extraInstruction:
            `用户刚刚在 ${hostPlatform} 本机执行了只读网络探测，真实实测结果如下：\n` +
            `${probe.summary}\n` +
            (probe.detail && probe.detail !== probe.summary
              ? `详细输出片段：\n${probe.detail.slice(0, 450)}\n`
              : "") +
            `请直接基于以上真实实测结果，起草一句自然、简短、可直接发出的中文回复（直接报出真实丢包率/延迟/解析 IP/状态码，不要再说“我先测一下”）。`,
          enableEmojiReactions: false,
        });
        if (aiRes.suggestedReply.trim()) {
          nextReply = aiRes.suggestedReply.trim();
        }
        if (aiRes.summary.trim()) {
          nextSummary = aiRes.summary.trim();
        }
      } catch {
        // Keep deterministic probe reply cleanly
      }
    }

    const cleanedBaseReason = draft.aiReason.replace(/\s*·\s*🧪\s*[^·]+$/u, "").trim();
    const nextReason = `${cleanedBaseReason ? `${cleanedBaseReason} · ` : ""}🧪 ${probe.summary.slice(0, 88)}`;
    this.assertDraftCurrent(draft);
    const updated = this.storage.updateCopilotDraft(draft.id, {
      aiSummary: nextSummary,
      aiReason: nextReason,
      suggestedReply: nextReply,
      editedReply: "",
    })!;

    if (!opts.skipPatchCard) await this.patchDraftCard(updated);
    this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
    return { draft: updated, probe };
  }

  /**
   * Resolve links inside a draft (from text, rich-text links, or interactive card buttons/card_link)
   * using the configured local CLI agent or anonymous HTTP, then regenerate the
   * draft with grounded document/requirement details and patch the Feishu card in-place.
   */
  async resolveLinksForDraft(
    draftId: number,
    opts: {
      mode?: "auto" | "manual";
      forceRefresh?: boolean;
      skipPatchCard?: boolean;
      updateCardOnFailure?: boolean;
      extraLinks?: FeishuMessageLinkRef[];
      extraInstruction?: string;
    } = {},
  ): Promise<{
    draft: CopilotDraftRecord;
    results: ResolvedLinkSummary[];
    engineUsed: string;
    resolvedCount: number;
    fromCacheCount: number;
    error?: string;
  }> {
    const mode = opts.mode ?? "manual";
    let draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    if (mode === "manual") this.assertDraftCurrent(draft);
    if (!this.linkResolver) {
      throw new Error("链接解析服务未初始化");
    }
    if (this.activeLinkJobs.has(draftId)) {
      throw new Error(`草稿 #${draftId} 正在解析链接中，请稍候`);
    }

    const cfg = this.configManager.config.feishuCopilot;
    const allLinks = this.collectMessageLinks(draft.originalText, opts.extraLinks);
    const { extensions } = this.configManager.config;
    const targets =
      mode === "auto"
        ? selectAutoResolvableLinks(allLinks, cfg.linkResolverDomains, 2, extensions)
        : selectManualResolvableLinks(allLinks, cfg.linkResolverDomains, 3, extensions);

    if (targets.length === 0) {
      if (mode === "auto") {
        return {
          draft,
          results: [],
          engineUsed: "none",
          resolvedCount: 0,
          fromCacheCount: 0,
        };
      }
      throw new Error("未在原消息或卡片中识别到可解析的有效 HTTP(S) 链接");
    }

    this.activeLinkJobs.add(draftId);
    try {
      const batch = await this.linkResolver.resolveLinks({
        links: targets,
        chatName: draft.chatName,
        senderName: draft.senderName,
        messageSnippet: draft.originalText,
        forceRefresh: Boolean(opts.forceRefresh),
      });

      assertLinkContextCurrent(extensions, this.configManager.config.extensions);
      if (mode === "manual") this.assertDraftCurrent(draft);
      const latest = this.storage.getCopilotDraft(draftId);
      if (!latest) {
        return {
          draft,
          results: batch.results,
          engineUsed: batch.engineUsed,
          resolvedCount: batch.resolvedCount,
          fromCacheCount: batch.fromCacheCount,
          ...(batch.error ? { error: batch.error } : {}),
        };
      }
      // A manual rewrite may have completed while links were being fetched.
      if (mode === "auto" && (latest.status !== "pending" || !this.isEditable(latest) ||
          this.inFlightDraftOps.has(draft.id) || latest.suggestedReply !== draft.suggestedReply)) {
        return {
          draft: latest,
          results: batch.results,
          engineUsed: batch.engineUsed,
          resolvedCount: batch.resolvedCount,
          fromCacheCount: batch.fromCacheCount,
        };
      }
      draft = latest;

      if (batch.resolvedCount === 0) {
        const failReason =
          batch.error ||
          batch.results.find((r) => r.error)?.error ||
          "未能读取到链接有效内容";
        if (mode === "manual" && opts.updateCardOnFailure) {
          const baseReason = draft.aiReason
            .replace(/\s*·\s*(?:🔗\s*已解析|⚠️\s*链接暂未解析)[^·]*/gu, "")
            .trim();
          const failedDraft =
            this.storage.updateCopilotDraft(draft.id, {
              aiReason: `${baseReason ? `${baseReason} · ` : ""}⚠️ 链接暂未解析（${failReason.slice(0, 64)}）`,
            }) ?? draft;
          if (!opts.skipPatchCard) await this.patchDraftCard(failedDraft, extensions);
          this.bus.emit({
            type: "copilot",
            data: { event: "draft_updated", draft: failedDraft },
          });
          draft = failedDraft;
        }
        return {
          draft,
          results: batch.results,
          engineUsed: batch.engineUsed,
          resolvedCount: 0,
          fromCacheCount: batch.fromCacheCount,
          error: failReason,
        };
      }

      const validResults = batch.results.filter((r) => r.ok);
      const linkContext = formatResolvedLinksPromptBlock(validResults);
      const hostPlatform = formatLocalHostPlatform();
      const selfName = this.feishuUser.getSafeStatus().userName || undefined;
      const linkDraftCtx = this.buildDraftContextWithAgents({
        chatId: draft.chatId,
        chatName: draft.chatName,
        chatType: draft.chatType,
        senderId: draft.senderId,
        senderName: draft.senderName,
        messageText: `${draft.originalText}\n${validResults.map((r) => `${r.title} ${r.summary}`).join("\n")}`,
      });

      const titlesPreview = validResults
        .map((r) => {
          const label = r.title || r.sourceType || "链接";
          return label.length > 26 ? `${label.slice(0, 25)}…` : label;
        })
        .join("、");
      const toolsPreview = Array.from(
        new Set(validResults.map((r) => r.toolUsed).filter(Boolean)),
      ).join("/");

      let nextSummary = draft.aiSummary;
      let nextReply = draft.suggestedReply;
      let nextReaction = draft.suggestedReaction;

      if (this.ai.isReady()) {
        try {
          const aiRes = await this.ai.draftFeishuReply({
            chatName: draft.chatName,
            chatType: draft.chatType,
            senderName: draft.senderName,
            messageText: draft.originalText,
            selfName,
            hostPlatform,
            urgentKeywords: this.configManager.config.filters.urgentKeywords,
            customSystemPrompt: cfg.systemPrompt,
            allowSilentSkip: false,
            memoryContext: linkDraftCtx.memoryPromptBlock,
            projectAgentsContext: linkDraftCtx.projectAgentsContext,
            linkContext,
            extraInstruction:
              "已只读获取原消息或卡片中链接的内容（见 <resolved_links_context>）。" +
              "请直接结合链接里的真实标题、核心方案、字段或待确认项，更新摘要与回复草稿，给出具体、有针对性的中文回复，不要再笼统地说“我先点开看看”。" +
              (opts.extraInstruction?.trim()
                ? `\n\n用户补充指示：${opts.extraInstruction.trim()}`
                : ""),
            enableEmojiReactions: cfg.enableEmojiReactions,
          });
          if (aiRes.summary.trim()) nextSummary = aiRes.summary.trim();
          if (aiRes.suggestedReply.trim()) nextReply = aiRes.suggestedReply.trim();
          if (cfg.enableEmojiReactions && aiRes.suggestedReaction !== undefined) {
            nextReaction = aiRes.suggestedReaction;
          }
        } catch {
          // Fall back to concise deterministic enrichment below
          const primary = validResults[0];
          if (primary?.summary && !nextSummary.includes(primary.title)) {
            nextSummary = `${primary.title ? `【${primary.title}】` : ""}${primary.summary}`.slice(
              0,
              120,
            );
          }
        }
      } else {
        const primary = validResults[0];
        if (primary) {
          nextSummary = `${primary.title ? `【${primary.title}】` : ""}${primary.summary}`.slice(
            0,
            120,
          );
        }
      }

      const cleanedBaseReason = draft.aiReason
        .replace(/\s*·\s*(?:🔗\s*已(?:解析|结合)|⚠️\s*链接暂未解析)[^·]*/gu, "")
        .trim();
      const cacheTag =
        batch.fromCacheCount === validResults.length && validResults.length > 0 ? "·缓存" : "";
      const toolTag = toolsPreview ? `（${toolsPreview}${cacheTag}）` : cacheTag ? "（缓存）" : "";
      const linkReasonTag = `🔗 已解析 ${validResults.length} 个链接${toolTag}：${titlesPreview}`;
      const nextReason = `${cleanedBaseReason ? `${cleanedBaseReason} · ` : ""}${linkReasonTag}`;

      // Re-check right before persisting in case user sent/dismissed while LLM drafted
      assertLinkContextCurrent(extensions, this.configManager.config.extensions);
      if (mode === "manual") this.assertDraftCurrent(draft);
      const freshBeforeSave = this.storage.getCopilotDraft(draftId);
      if (
        mode === "auto" &&
        (!freshBeforeSave || this.inFlightDraftOps.has(draftId) ||
          freshBeforeSave.status !== "pending" || !this.isEditable(freshBeforeSave) ||
          freshBeforeSave.suggestedReply !== draft.suggestedReply)
      ) {
        return {
          draft: freshBeforeSave ?? draft,
          results: batch.results,
          engineUsed: batch.engineUsed,
          resolvedCount: batch.resolvedCount,
          fromCacheCount: batch.fromCacheCount,
        };
      }

      // Preserve user's manual editedReply during silent auto-backfill
      const keepUserEdit =
        mode === "auto" && Boolean(freshBeforeSave?.editedReply?.trim());
      const updated = this.storage.updateCopilotDraft(draft.id, {
        aiSummary: nextSummary,
        aiReason: nextReason,
        suggestedReply: nextReply,
        suggestedReaction: nextReaction,
        ...(keepUserEdit ? {} : { editedReply: "" }),
      })!;

      if (!opts.skipPatchCard) await this.patchDraftCard(updated, extensions);
      this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: updated } });
      return {
        draft: updated,
        results: batch.results,
        engineUsed: batch.engineUsed,
        resolvedCount: batch.resolvedCount,
        fromCacheCount: batch.fromCacheCount,
      };
    } finally {
      this.activeLinkJobs.delete(draftId);
    }
  }

  /**
   * Multi-turn draft refinement / follow-up: lets the user correct a wrong project,
   * ask to investigate deeper, resolve links, run a network probe, or steer the reply
   * from Feishu Card form, Bot DM quote-reply, or the Web Draft Inbox.
   */
  async refineDraft(
    draftId: number,
    input: {
      instruction: string;
      projectIds?: number[];
      mode?: DraftRefineMode;
      source?: "card" | "bot_dm" | "web";
      skipPatchCard?: boolean;
    },
  ): Promise<DraftRefineResult> {
    let draft = this.storage.getCopilotDraft(draftId);
    if (!draft) {
      throw new Error(`草稿 #${draftId} 不存在`);
    }
    this.assertDraftCurrent(draft);
    const instruction = input.instruction.trim();
    const explicitProjectIds = (input.projectIds ?? []).filter(
      (id) => Number.isFinite(id) && id > 0,
    );
    if (!instruction && explicitProjectIds.length === 0) {
      throw new Error("请输入补充指示或指定要排查的本地工程");
    }
    if (this.activeRefineJobs.has(draftId)) {
      throw new Error(`草稿 #${draftId} 正在按上一条指示推进中，请稍候`);
    }

    const effectiveInstruction =
      instruction || "请改在指定工程中重新排查原消息问题，并给出更准确的回复草稿";
    const shortInst =
      effectiveInstruction.replace(/\s+/g, " ").trim().slice(0, 42) +
      (effectiveInstruction.length > 42 ? "…" : "");

    this.activeRefineJobs.add(draftId);
    try {
      draft = await this.maybeEnrichLegacyImageDraft(draft);
      const cfg = this.configManager.config.feishuCopilot;
      const enabledProjects = this.storage.listLocalProjects({ enabledOnly: true });
      const plan = planDraftRefineAction({
        instruction: effectiveInstruction,
        explicitProjectIds,
        mode: input.mode ?? "auto",
        draftOriginalText: draft.originalText,
        draftAiReason: draft.aiReason,
        projects: enabledProjects,
        extraLinkDomains: cfg.linkResolverDomains,
        extensions: this.configManager.config.extensions,
        enableLinkResolution: cfg.enableLinkResolution,
        enableQuickNetworkProbe: cfg.enableQuickNetworkProbe,
      });

      const patchAndEmit = async (nextDraft: CopilotDraftRecord, linkExtensions?: ExtensionConfig): Promise<CopilotDraftRecord> => {
        if (!input.skipPatchCard) await this.patchDraftCard(nextDraft, linkExtensions);
        this.bus.emit({ type: "copilot", data: { event: "draft_updated", draft: nextDraft } });
        return nextDraft;
      };

      // ---- Branch 1: Re-investigate local project(s) with explicit or excluded project targeting ----
      if (plan.action === "investigate") {
        if (!this.investigator) {
          throw new Error("本地工程排查引擎未启用");
        }
        const guidanceLines = [
          `用户最新追问/纠偏指示：${effectiveInstruction}`,
          plan.excludedProjectNames.length > 0
            ? `注意：用户反馈上一轮找错了工程，已排除 ${plan.excludedProjectNames.join("、")}，请改在当前候选工程中重新定位！`
            : "",
        ].filter(Boolean);

        const refineInvCtx = this.buildDraftContextWithAgents({
          chatId: draft.chatId,
          chatName: draft.chatName,
          chatType: draft.chatType,
          senderId: draft.senderId,
          senderName: draft.senderName,
          messageText: `${draft.originalText}\n${effectiveInstruction}`,
        });
        const check = {
          question: [
            draft.originalText,
            draft.aiSummary ? `上一版摘要（仅作线索，需核实）：${draft.aiSummary}` : "",
            !plan.excludeProjectIds.length && draft.aiReason ? `上一轮排查记录（仅作线索）：${draft.aiReason.slice(0, 500)}` : "",
          ].filter(Boolean).join("\n"),
          userGuidance: guidanceLines.join("\n"),
          chatName: draft.chatName,
          senderName: draft.senderName,
          memoryContext: refineInvCtx.memoryPromptBlock,
          projectIds: plan.projectIds.length > 0 ? plan.projectIds : undefined,
          excludeProjectIds:
            plan.excludeProjectIds.length > 0 ? plan.excludeProjectIds : undefined,
          maxSteps: 6,
        };
        const inv = await this.investigator.investigate(check);

        this.assertDraftCurrent(draft);
        if (!inv.ok) {
          const failMsg = inv.error || "本地工程排查未产出有效结果";
          if (input.source === "card" || input.source === "bot_dm") {
            const baseReason = draft.aiReason
              .replace(/\s*·\s*(?:💬\s*[^·]+|⚠️\s*推进失败[^·]*)$/u, "")
              .trim();
            const failedDraft =
              this.storage.updateCopilotDraft(draft.id, {
                aiReason: `${baseReason ? `${baseReason} · ` : ""}⚠️ 推进失败（${failMsg.slice(0, 60)}）`,
              }) ?? draft;
            await patchAndEmit(failedDraft);
            return {
              draft: failedDraft,
              action: "investigate",
              summaryNote: failMsg,
              error: failMsg,
            };
          }
          throw new Error(failMsg);
        }

        const result = await this.applyDraftInvestigation(draft, inv, check, {
          instruction: effectiveInstruction,
          shortInst,
        });
        await patchAndEmit(result.draft);
        return result;
      }

      // ---- Branch 2: Resolve links via configured local CLI Agent ----
      if (plan.action === "resolve_links") {
        const extraLinks = extractLinksFromText(effectiveInstruction);
        const res = await this.resolveLinksForDraft(draft.id, {
          mode: "manual",
          forceRefresh: /刷新|重新解析|重查|再看/.test(effectiveInstruction),
          skipPatchCard: input.skipPatchCard,
          updateCardOnFailure: input.source === "card" || input.source === "bot_dm",
          extraLinks,
          extraInstruction: effectiveInstruction,
        });
        return {
          draft: res.draft,
          action: "resolve_links",
          summaryNote:
            res.resolvedCount > 0
              ? `已通过本地 Agent 解析 ${res.resolvedCount} 个链接并更新草稿`
              : res.error || "未能解析出链接有效内容",
          ...(res.resolvedCount === 0 && res.error ? { error: res.error } : {}),
        };
      }

      // ---- Branch 3: Read-only network diagnostic probe ----
      if (plan.action === "net_probe") {
        const detected = detectNetworkProbeSuggestion(
          `${effectiveInstruction}\n${draft.originalText}\n${draft.aiSummary}`,
        );
        if (detected) {
          const res = await this.runNetworkProbeForDraft(
            draft.id,
            detected.kind,
            detected.target,
            { skipPatchCard: input.skipPatchCard },
          );
          return {
            draft: res.draft,
            action: "net_probe",
            summaryNote: res.probe.summary,
            ...(res.probe.ok ? {} : { error: res.probe.summary }),
          };
        }
      }

      // ---- Branch 4: Contextual multi-turn AI rewrite with full history/calendar/memory/cached-link context ----
      const combinedQuery = `${draft.originalText}\n${effectiveInstruction}`;
      const refineCtx = this.buildDraftContextWithAgents({
        chatId: draft.chatId,
        chatName: draft.chatName,
        chatType: draft.chatType,
        senderId: draft.senderId,
        senderName: draft.senderName,
        messageText: combinedQuery,
      });
      const calCtx = await this.buildCalendarContextForMessage(combinedQuery);
      const histCtx = await this.buildHistoryContextForMessage(
        combinedQuery,
        new Set([draft.feishuMessageId]),
      );
      const cachedLinks = this.buildCachedLinkContext(
        draft.originalText,
        extractLinksFromText(effectiveInstruction),
      );
      const hostPlatform = formatLocalHostPlatform();
      const selfName = this.feishuUser.getSafeStatus().userName || undefined;

      const refinePrompt = [
        "【多轮追问与纠偏要求（最高优先级）】",
        draft.aiSummary ? `上一版 AI 摘要：${draft.aiSummary}` : "",
        draft.suggestedReply ? `上一版草稿回复：${draft.suggestedReply}` : "",
        `用户本人的最新指示：${effectiveInstruction}`,
        "请严格按照用户本人的最新指示修正结论和回复草稿，保留原消息的核心上下文，直接产出可直接发出的自然、简短中文回复。",
      ]
        .filter(Boolean)
        .join("\n");

      const aiRes = await this.ai.draftFeishuReply({
        chatName: draft.chatName,
        chatType: draft.chatType,
        senderName: draft.senderName,
        messageText: draft.originalText,
        selfName,
        hostPlatform,
        urgentKeywords: this.configManager.config.filters.urgentKeywords,
        customSystemPrompt: cfg.systemPrompt,
        extraInstruction: refinePrompt,
        allowSilentSkip: false,
        memoryContext: refineCtx.memoryPromptBlock,
        projectAgentsContext: refineCtx.projectAgentsContext,
        calendarContext: calCtx.promptBlock || undefined,
        historyContext: histCtx.promptBlock || undefined,
        linkContext: cachedLinks.promptBlock || undefined,
        enableEmojiReactions: cfg.enableEmojiReactions,
      });

      const baseReason = draft.aiReason
        .replace(/\s*·\s*(?:💬\s*已按指示[^·]*|⚠️\s*推进失败[^·]*)$/u, "")
        .trim();
      const nextReason = `${baseReason ? `${baseReason} · ` : ""}💬 已按指示推进：${shortInst}`;
      assertLinkContextCurrent(cachedLinks.extensions, this.configManager.config.extensions);
      this.assertDraftCurrent(draft);
      const updated = this.storage.updateCopilotDraft(draft.id, {
        aiSummary: aiRes.summary || draft.aiSummary,
        aiReason: nextReason,
        suggestedReply: aiRes.suggestedReply || draft.suggestedReply,
        suggestedReaction: cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
        editedReply: "",
        status: "pending",
        errorMessage: "",
      })!;

      await patchAndEmit(updated, cachedLinks.extensions);
      return {
        draft: updated,
        action: "rewrite",
        summaryNote: `已按指示重写草稿：${shortInst}`,
      };
    } finally {
      this.activeRefineJobs.delete(draftId);
    }
  }

  private async handleBotDmDraftFollowup(input: {
    draft: CopilotDraftRecord;
    messageId: string;
    chatId: string;
    msgType: string;
    text: string;
    senderOpenId: string;
    senderName: string;
    inlineImageKeys?: string[];
  }): Promise<boolean> {
    if (!input.messageId || !input.text.trim()) return false;
    // Deduplicate across WS real-time events and Bot DM polling fallback
    if (this.storage.hasCopilotDraftByMessageId(input.messageId)) {
      return false;
    }
    this.storage.markCopilotMessagesSeen([input.messageId], input.draft.id);

    let enrichedInstruction = input.text.trim();
    const imgKeys = input.inlineImageKeys ?? [];
    if (imgKeys.length > 0) {
      try {
        const { enriched } = await this.enrichMessagesWithImageRecognition(
          [
            {
              messageId: input.messageId,
              chatId: input.chatId,
              msgType: input.msgType,
              text: enrichedInstruction,
              senderId: input.senderOpenId,
              senderType: "user",
              senderName: input.senderName || "我",
              createdAtMs: Date.now(),
              createdAtIso: new Date().toISOString(),
              deleted: false,
              threadId: "",
              images: imgKeys.map((imageKey) => ({ messageId: input.messageId, imageKey })),
            },
          ],
          {
            chatName: "CyberStar 机器人",
            priorityMessageIds: new Set([input.messageId]),
            maxImages: 3,
          },
        );
        if (enriched[0]?.text?.trim()) {
          enrichedInstruction = enriched[0].text.trim();
        }
      } catch {
        // Proceed with plain text instruction
      }
    }

    // Best-effort 👀 reaction so user sees immediate confirmation in Bot DM
    if (this.feishuUser.getSafeStatus().authorized) {
      void this.feishuUser
        .addMessageReactionAsUser(input.messageId, "OnIt")
        .catch(() => {});
    }

    try {
      const result = await this.refineDraft(input.draft.id, {
        instruction: enrichedInstruction,
        source: "bot_dm",
      });
      if (!result.error && this.feishuUser.getSafeStatus().authorized) {
        void this.feishuUser
          .addMessageReactionAsUser(input.messageId, "DONE")
          .catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Use elapsed slots rather than exact minutes, as one scan can span several minutes. */
  async maybeRunScheduledDigest(now = new Date()): Promise<void> {
    const cfg = this.configManager.config.feishuCopilot;
    const nowMs = now.getTime();
    // Other reminder modes and Focus can queue drafts even when low urgency batching is off.
    if (!this.lastDigestCheckMs) this.lastDigestCheckMs = Math.floor(nowMs / 60_000) * 60_000 - 1;
    if (this.getFocusState(now).active) return;
    if (cfg.digestSchedule === "interval") {
      this.lastDigestCheckMs = nowMs;
      if (!this.lastDigestMs) this.lastDigestMs = nowMs;
      if (nowMs - this.lastDigestMs >= cfg.digestIntervalMinutes * 60_000) {
        const result = await this.flushLowUrgencyDigest();
        // Consume empty intervals too, or the next non-urgent message is sent immediately.
        if (result.ok) this.lastDigestMs = nowMs;
      }
      return;
    }

    // Coalesce multiple missed slots into one digest after quiet hours. Persist consumed
    // slots, even if empty, so a restart during the same minute cannot double-send.
    const lastSlot = Math.max(...cfg.digestTimes.map((time) => {
      const [hour, minute] = time.split(":").map(Number);
      const slot = new Date(nowMs);
      slot.setHours(hour, minute, 0, 0);
      if (slot.getTime() > nowMs) slot.setDate(slot.getDate() - 1);
      return slot.getTime();
    }));
    if (
      lastSlot > this.lastDigestCheckMs &&
      lastSlot > (this.storage.getKv<number>(LAST_DIGEST_SLOT_KEY) ?? 0)
    ) {
      const result = await this.flushLowUrgencyDigest();
      if (!result.ok) return;
      this.storage.setKv(LAST_DIGEST_SLOT_KEY, lastSlot);
    }
    this.lastDigestCheckMs = nowMs;
  }

  /** Flush queued drafts into a single batched Feishu digest card. */
  async flushLowUrgencyDigest(opts: { dryRun?: boolean } = {}): Promise<{
    ok: boolean;
    count: number;
    cardMessageId: string;
    message: string;
  }> {
    if (opts.dryRun) return this.doFlushLowUrgencyDigest(opts);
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
    const queued = this.storage.listQueuedDigestDrafts(15);
    if (queued.length === 0) {
      return {
        ok: true,
        count: 0,
        cardMessageId: "",
        message: "当前没有待汇总的消息",
      };
    }

    if (opts.dryRun) {
      return { ok: true, count: queued.length, cardMessageId: "", message: `仅演练，${queued.length} 条消息仍在汇总队列中` };
    }
    if (!this.feishu.canSend()) {
      return { ok: false, count: 0, cardMessageId: "", message: "飞书接收目标未配置，已保留待汇总消息" };
    }
    const { host, port } = this.configManager.config.server;
    const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    if (this.configManager.config.feishuCopilot.wsCallbacksEnabled) {
      this.ensureWsConnected();
    }
    const card = FeishuClient.buildCopilotDigestCard(queued, {
      consoleUrl: `http://${safeHost}:${port}`,
    });
    const cardMessageId = await this.feishu.sendCard(card);
    const shown = queued.filter((d) => !d.feishuMessageId.startsWith("sim_")).map((d) => d.id);
    if (cardMessageId && shown.length) this.storage.activity.digest(shown);

    for (const d of queued) {
      const current = this.storage.getCopilotDraft(d.id);
      if (current?.status !== "pending" || current.digestState !== "queued") continue;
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
      message: `已将 ${queued.length} 条消息合并推送为 1 张汇总卡`,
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
      cfg.pendingDraftRetentionHours,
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

  /** Both trackers consume the same bounded window, before draft, read-state
   * or urgency filtering. No additional history, AI calls or notifications. */
  private observeWork(
    chats: Array<{ chat: FeishuUserChatItem; asc: FeishuUserMessageItem[] }>, selfId: string, botId: string,
  ): void {
    const { memory, feishuCopilot: cfg, aiCommand } = this.configManager.config;
    const current = this.feishuUser.getSafeStatus();
    if (!memory.enabled || !selfId || !current.authorized || current.openId !== selfId) return;
    const now = Date.now();
    const since = now - cfg.lookbackMinutes * 60_000;
    const observations = chats.flatMap(({ chat, asc }) => {
      if (!chat.chatId || chat.chatId.startsWith("sim_") ||
          (chat.chatType === "group" ? !cfg.includeGroups : !cfg.includeP2P) ||
          cfg.ignoredChatIds.some(id => id.trim() === chat.chatId) || chat.p2pTargetId === selfId) return [];
      const eligible = asc.filter(m =>
        !m.deleted && m.messageId && !m.messageId.startsWith("sim_") && m.chatId === chat.chatId &&
        m.createdAtMs >= since && m.createdAtMs <= now && m.senderId && m.senderId !== botId &&
        (m.senderType === "user" ? ["text", "post", "file"].includes(m.msgType) :
          botId && cfg.includeBotMentions && m.mentionedMe && ["app", "bot"].includes(m.senderType) &&
          ["text", "post", "interactive"].includes(m.msgType)) && m.text.trim() &&
        (!chat.isMuted || (cfg.scanMutedForMentions && (m.mentionedMe || (cfg.includeMentionAll && m.mentionedAll)))) &&
        !parseAiCommandText(m.text, aiCommand.prefix).matched && !parseAiCommandText(m.text).matched &&
        !(m.senderId === selfId && parseKnowledgeCommand(m.text)) && redactSecrets(m.text) === m.text);
      if (!eligible.length) return [];
      try {
        this.memory?.observeIncomingCommitments(chat, eligible.filter(m => m.senderType === "user"), selfId);
      } catch {
        console.warn("[CyberStar] 未能更新对方承诺，继续处理消息");
      }
      return eligible.map(m => ({
        messageId: m.messageId, chatId: chat.chatId, chatName: chat.name,
        senderName: m.senderId === selfId ? "我" : m.senderName || (chat.chatType === "p2p" ? chat.name : "群成员"),
        text: m.text, at: new Date(m.createdAtMs).toISOString(),
      }));
    });
    if (!observations.length) return;
    try {
      const changed = this.storage.matters.observeMessages(observations);
      if (changed) this.bus.emit({ type: "memory", data: { event: "matters_updated" } });
    } catch {
      console.warn("[CyberStar] 未能更新托管事项，继续处理消息");
    }
  }

  // Use only the current scan. Reading a chat, participating in a thread or sending
  // a command is not sufficient evidence that the specific question was answered.
  private async reconcileReplies(
    chat: { chatType: CopilotChatType; chatId: string; name: string }, messages: FeishuUserMessageItem[], selfId: string,
  ): Promise<number> {
    let count = 0;
    const prefix = this.configManager.config.aiCommand.prefix;
    for (const [index, reply] of messages.entries()) {
      if (reply.chatId !== chat.chatId || reply.deleted || reply.senderId !== selfId ||
          (reply.senderType && reply.senderType !== "user") ||
          !["text", "post"].includes(reply.msgType) || !reply.text.trim() ||
          parseAiCommandText(reply.text, prefix).matched || parseAiCommandText(reply.text).matched) continue;

      let targetId = reply.parentId;
      if (!targetId) {
        // Only an adjacent turn in a recent one-to-one conversation. Never infer
        // group replies from an @mention, a shared thread root, or a timestamp.
        const previous = messages[index - 1];
        if (chat.chatType !== "p2p" || reply.threadId || reply.rootId || !previous ||
            previous.chatId !== chat.chatId || previous.senderId === selfId ||
            previous.deleted || previous.threadId || previous.rootId ||
            reply.createdAtMs - previous.createdAtMs > 60 * 60_000) continue;
        targetId = previous.messageId;
      }
      const draft = this.storage.getCopilotDraftByMessageId(targetId);
      if (!draft) {
        const original = reply.parentId ? messages.find(m => m.messageId === targetId) : messages[index - 1];
        if (original && !original.deleted && original.chatId === chat.chatId && original.senderId !== selfId &&
            original.senderType === "user" && original.createdAtMs < reply.createdAtMs && original.text.trim()) {
          this.memory?.captureEarlyReply({
            chatId: chat.chatId, chatName: chat.name, contact: original.senderName || chat.name,
            original: original.text, originalId: targetId, replyId: reply.messageId,
            reply: reply.text, at: new Date(reply.createdAtMs),
          });
        }
        continue;
      }
      if (draft.chatId !== chat.chatId || draft.chatType !== chat.chatType ||
          draft.status !== "pending" || draft.feishuMessageId.startsWith("sim_") ||
          this.inFlightDraftOps.has(draft.id) ||
          !(reply.createdAtMs > Math.max(Date.parse(draft.messageCreatedAt), draft.autoResolveAfter ?? 0))) continue;
      const handled = await this.setDraftResolution(draft.id, "reply");
      this.recordHabit(handled, "reply", reply.text, reply.createdAtMs);
      await this.memory?.onObservedReply(handled, reply.text, new Date(reply.createdAtMs)).catch(() => {});
      count++;
    }
    return count;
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
        if (m.senderId !== auth.openId || (m.senderType && m.senderType !== "user") || m.chatId !== chat.chatId) continue;
        if (m.createdAtMs < commandCutoffMs) continue;
        if (this.storage.hasAiCommandByMessageId(m.messageId)) continue;
        const parsed = parseAiCommandText(m.text, aiCmdCfg.prefix);
        const isPrefixed = parsed.matched;
        let isBareBotDmMatch = false;
        if (!isPrefixed) {
          const parentIsDraftCard = Boolean(m.parentId && (
            this.storage.getCopilotDraftByCardMessageId(m.parentId) || this.storage.isCopilotDigestCard(m.parentId)
          ));
          const parentIsActionCard = Boolean(
            m.parentId && this.storage.getAiCommandByCardMessageId(m.parentId),
          );
          if (
            isBotDm &&
            aiCmdCfg.allowBareBotDm &&
            !parentIsDraftCard &&
            !parentIsActionCard &&
            isEligibleBareBotDmInstruction(m.text)
          ) {
            isBareBotDmMatch = true;
          } else {
            continue;
          }
        }

        if (await this.handleKnowledgeMessage(isPrefixed ? parsed.instruction : m.text, m.messageId, auth.openId,
          isBotDm && chat.chatType === "p2p" && !m.parentId && (m.msgType === "text" || m.msgType === "post"), opts.dryRun)) continue;

        const privateIds = this.storage.getKv<string[]>(KNOWLEDGE_MESSAGES_KV) ?? [];
        const rawRecent = asc
          .slice(Math.max(0, i - 8), i)
          .filter((prev) => !prev.deleted && prev.msgType !== "system" && prev.text.trim() &&
            !this.isKnowledgeHistory(prev, privateIds));

        const extraParents: FeishuUserMessageItem[] = [];
        if (m.parentId && !rawRecent.some((p) => p.messageId === m.parentId)) {
          const isKnownCard =
            Boolean(this.storage.getCopilotDraftByCardMessageId(m.parentId)) ||
            Boolean(this.storage.getAiCommandByCardMessageId(m.parentId));
          if (!isKnownCard) {
            try {
              const pItems = await this.feishuUser.getMessageItems(m.parentId, chat.chatId);
              const pMsg = pItems.find((it) => it.messageId === m.parentId) ?? pItems[0];
              if (pMsg && !pMsg.deleted && pMsg.text.trim() && !this.isKnowledgeHistory(pMsg, privateIds)) {
                extraParents.push(pMsg);
              }
            } catch {
              // Non-fatal: proceed with in-window messages
            }
          }
        }

        const priorityIds = new Set<string>([m.messageId, ...(m.parentId ? [m.parentId] : [])]);
        const { enriched: enrichedBatch } = await this.enrichMessagesWithImageRecognition(
          [...extraParents, ...rawRecent, m],
          {
            chatName: isBotDm ? "CyberStar 机器人" : chat.name,
            priorityMessageIds: priorityIds,
            maxImages: 3,
          },
        );
        const enrichedById = new Map(enrichedBatch.map((item) => [item.messageId, item]));
        const enrichedSelf = enrichedById.get(m.messageId) ?? m;
        const recentMessages = [...extraParents, ...rawRecent]
          .map((prev) => enrichedById.get(prev.messageId) ?? prev)
          .map((prev) => ({
            senderName: prev.senderName || (prev.senderId === auth.openId ? "我" : "对方"),
            text: prev.text,
            isSelf: prev.senderId === auth.openId,
          }));

        const imagePaths = !opts.dryRun
          ? await this.downloadImagesToTempPaths([
              ...(m.images ?? []),
              ...extraParents.flatMap((p) => p.images ?? []),
            ])
          : [];
        const prefixStr = aiCmdCfg.prefix || "/ai";
        const created = await this.aiCommands.enqueueCommand({
          feishuMessageId: m.messageId,
          sourceChannel: "polling",
          chatId: chat.chatId,
          chatName: isBotDm ? "CyberStar 机器人" : chat.name,
          chatType: chat.chatType,
          isBotDm,
          parentMessageId: m.parentId,
          rootMessageId: m.rootId,
          rawText: isBareBotDmMatch ? `${prefixStr} ${enrichedSelf.text}` : enrichedSelf.text,
          recentMessages,
          ...(imagePaths.length > 0 ? { imagePaths } : {}),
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

    if (!opts.dryRun && !opts.signal?.aborted && auth.openId) this.observeWork(fetchedChats, auth.openId, botOpenId);
    let resolvedByReply = 0;
    for (const { chat, asc } of fetchedChats) {
      if (!opts.dryRun && !opts.signal?.aborted && auth.openId && chatLearningEnabled(this.configManager.config.memory)) {
        try {
          const count = learnFromChat(this.storage, this.configManager, chat, asc, auth.openId);
          if (count) this.bus.emit({ type: "memory", data: { event: "chat_samples_learned", count } });
        } catch {
          console.warn("[CyberStar] 未能保存本次聊天样本，继续处理消息");
        }
      }
      if (auth.openId && cfg.autoResolveReplies && !opts.dryRun) {
        resolvedByReply += await this.reconcileReplies(chat, asc, auth.openId);
      }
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

    // Also scan P2P chat with CyberStar bot itself for user-sent /ai commands
    // AND direct quote-replies to Copilot draft cards (multi-turn draft refinement fallback when WS message event isn't subscribed)
    if (auth.openId && botDmChats.length > 0) {
      let followupBaselineMs = this.storage.getKv<number>(DRAFT_FOLLOWUP_BASELINE_KV, null);
      if (!followupBaselineMs || !Number.isFinite(followupBaselineMs)) {
        followupBaselineMs = Date.now() - 2 * 60_000;
        this.storage.setKv(DRAFT_FOLLOWUP_BASELINE_KV, followupBaselineMs);
      }
      const followupCutoffMs = Math.max(
        followupBaselineMs,
        Date.now() - Math.max(cfg.lookbackMinutes, 15) * 60_000,
      );

      for (const botChat of botDmChats) {
        try {
          const botMsgs = await this.feishuUser.listChatMessages(botChat.chatId, {
            pageSize: Math.min(cfg.messagesPerChat, 12),
            onlyThreadRoots: false,
          });
          const ascBot = [...botMsgs].sort((a, b) => a.createdAtMs - b.createdAtMs);
          await detectSelfAiCommands(botChat, ascBot, true);

          for (const m of ascBot) {
            if (m.deleted || m.msgType === "system" || !m.text.trim()) continue;
            if (m.senderId !== auth.openId) continue;
            if (m.createdAtMs < followupCutoffMs) continue;
            if (!m.parentId) continue;
            if (parseAiCommandText(m.text, aiCmdCfg.prefix).matched) continue;
            if (this.storage.hasCopilotDraftByMessageId(m.messageId)) continue;

            const linkedDraft = this.storage.getCopilotDraftByCardMessageId(m.parentId);
            if (!linkedDraft) continue;

            await this.handleBotDmDraftFollowup({
              draft: linkedDraft,
              messageId: m.messageId,
              chatId: botChat.chatId,
              msgType: m.msgType,
              text: m.text,
              senderOpenId: auth.openId,
              senderName: auth.userName || "我",
              inlineImageKeys: (m.images ?? []).map((img) => img.imageKey),
            });
          }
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

          const prevDraft = this.storage.getCopilotDraftByMessageId(msg.messageId);
          if (prevDraft && (prevDraft.status === "sending" || this.inFlightDraftOps.has(prevDraft.id))) continue;
          const myReaction = reactions.find((r) => {
            if (r.operatorId !== auth.openId) return false;
            if (r.operatorType && r.operatorType !== "user") return false;
            if (r.emojiType && r.emojiType.toLowerCase() !== recallEmoji.toLowerCase()) return false;
            if (this.storage.hasRecalledReaction(r.reactionId)) return false;
            const effectiveTimeMs = r.actionTimeMs > 0 ? r.actionTimeMs : msg.createdAtMs;
            if (effectiveTimeMs < recallBaselineMs) return false;
            if (prevDraft && (prevDraft.status === "resolved" || prevDraft.status === "sent")) {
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
          const rawContextSlice =
            ascIdx >= 0 ? entry.asc.slice(Math.max(0, ascIdx - 5), ascIdx + 1) : entry.asc.slice(-6);
          const recallQuotedItem = await this.resolveQuotedParentItem(
            [msg],
            entry.asc,
            entry.chat.chatId,
          );
          const recallPoolMap = new Map<string, FeishuUserMessageItem>();
          for (const m of rawContextSlice) recallPoolMap.set(m.messageId, m);
          if (recallQuotedItem) recallPoolMap.set(recallQuotedItem.messageId, recallQuotedItem);
          const recallPriorityIds = new Set<string>([
            msg.messageId,
            ...(recallQuotedItem ? [recallQuotedItem.messageId] : []),
          ]);
          const recallImgInfo = await this.enrichMessagesWithImageRecognition(
            Array.from(recallPoolMap.values()),
            {
              chatName: entry.chat.name,
              priorityMessageIds: recallPriorityIds,
              maxImages: 3,
            },
          );
          const recallEnrichedById = new Map(recallImgInfo.enriched.map((x) => [x.messageId, x]));
          const enrichedMsg = recallEnrichedById.get(msg.messageId) ?? msg;
          const enrichedQuotedRecall = recallQuotedItem
            ? recallEnrichedById.get(recallQuotedItem.messageId) ?? recallQuotedItem
            : null;
          const quotedRecallObj = enrichedQuotedRecall
            ? {
                senderName:
                  enrichedQuotedRecall.senderName ||
                  (enrichedQuotedRecall.senderId === auth.openId ? "我" : "对方"),
                text: enrichedQuotedRecall.text,
                isSelf: Boolean(auth.openId && enrichedQuotedRecall.senderId === auth.openId),
              }
            : undefined;
          const recentContext = rawContextSlice
            .filter((m) => m.messageId !== msg.messageId)
            .map((rawM) => {
              const m = recallEnrichedById.get(rawM.messageId) ?? rawM;
              return {
                senderName: m.senderName || (m.senderId === auth.openId ? "我" : "对方"),
                text: m.text,
                isSelf: Boolean(auth.openId && m.senderId === auth.openId),
              };
            });

          const recallExcludeFiles = [
            ...(enrichedMsg.files ?? []),
            ...(enrichedQuotedRecall?.files ?? []),
          ]
            .map((f) => f.fileName)
            .filter(Boolean);
          const recallContextImgLines = recentContext
            .filter((c) => /\[图片\d*识别：/.test(c.text) && !enrichedMsg.text.includes(c.text))
            .map((c) => `${c.senderName}: ${c.text}`);
          const recallQuestionParts = [enrichedMsg.text];
          if (quotedRecallObj?.text) {
            recallQuestionParts.push(
              `引用回复的原消息（${quotedRecallObj.senderName}）：${quotedRecallObj.text}`,
            );
          }
          if (recallContextImgLines.length > 0) {
            recallQuestionParts.push(
              `最近上下文中的图片识别内容：\n${recallContextImgLines.join("\n")}`,
            );
          }
          const recallQuestion = recallQuestionParts.join("\n\n");

          const recallCtx = this.buildDraftContextWithAgents({
            chatId: entry.chat.chatId,
            chatName: entry.chat.name,
            chatType: entry.chat.chatType,
            senderId: enrichedMsg.senderId,
            senderName: enrichedMsg.senderName || entry.chat.name,
            messageText: recallQuestion,
            excludeFileNames: recallExcludeFiles,
          });
          const calCtx = await this.buildCalendarContextForMessage(recallQuestion);
          const histCtx = await this.buildHistoryContextForMessage(
            recallQuestion,
            new Set([msg.messageId, ...(recallQuotedItem ? [recallQuotedItem.messageId] : [])]),
          );
          const hostPlatform = formatLocalHostPlatform();
          const selfName = auth.userName || undefined;

          const recallLinks = await this.incomingLinkContext({
            messages: [msg], quoted: recallQuotedItem, enrichedById: recallEnrichedById, chatName: entry.chat.name,
            senderName: enrichedMsg.senderName || entry.chat.name, auto: !opts.dryRun && !opts.signal?.aborted,
          });
          const recallInput = {
            chatName: entry.chat.name,
            chatType: entry.chat.chatType,
            senderName: enrichedMsg.senderName || entry.chat.name,
            messageText: enrichedMsg.text,
            selfName,
            hostPlatform,
            quotedMessage: quotedRecallObj,
            recentContext,
            urgentKeywords: this.configManager.config.filters.urgentKeywords,
            customSystemPrompt: cfg.systemPrompt,
            mentionHint: `用户主动贴了「${recallLabel}」表情要求起草回复`,
            extraInstruction: [
              "这是用户主动捞回的消息，即使是本人自聊或群聊未点名，也请针对消息本身拟答。",
              "只陈述已核实的事实，说明尚未确认的部分，不要编造结论或透露内部路径。",
            ].join("\n"),
            allowSilentSkip: false,
            useTemplateFallback: false,
            memoryContext: recallCtx.memoryPromptBlock,
            projectAgentsContext: recallCtx.projectAgentsContext,
            calendarContext: calCtx.promptBlock || undefined,
            historyContext: histCtx.promptBlock || undefined,
            linkContext: recallLinks.promptBlock || undefined,
            enableEmojiReactions: cfg.enableEmojiReactions,
          };
          const drafted = await this.draftIncomingReply(recallInput, {
            question: recallQuestion,
            projects: recallCtx.matchedProjects,
            excludeFileNames: recallExcludeFiles,
            extensions: recallLinks.extensions,
          });
          assertLinkContextCurrent(recallLinks.extensions, this.configManager.config.extensions);
          let aiRes = drafted.aiRes;
          const autoInvTag = drafted.findings ? aiRes.reason : "";

          // A recall always creates an editable pending card. Retry a blank reply once.
          if (!aiRes.suggestedReply.trim()) {
            const retry = this.ai.isReady()
              ? await this.ai.draftFeishuReply({
                  ...recallInput,
                  rewriteSource: drafted.findings ?? "",
                }).catch(() => null)
              : null;
            const reply = retry?.suggestedReply.trim();
            const usable = reply && !(drafted.findings && asksForProjectLookup(reply));
            aiRes = {
              ...aiRes,
              suggestedReply: usable ? reply : "这个情况目前还无法确认。",
              reason: [autoInvTag, usable ? "已按要求补写回复" : "未生成有效回复，已使用兜底文案"].filter(Boolean).join(" · "),
            };
          }
          assertLinkContextCurrent(recallLinks.extensions, this.configManager.config.extensions);
          const recallPrefix = `[${recallLabel}·表情捞回] `;
          const projectSuffix = !autoInvTag && recallCtx.projectHint ? ` · ${recallCtx.projectHint}` : "";
          const recallAgentsSuffix = this.formatAgentsGuideSuffix(recallCtx.agentsGuideProjects);
          const calSuffix = calCtx.used ? " · 📅 已结合飞书日程" : "";
          const histSuffix = histCtx.hitCount > 0 ? ` · 🔎 已查历史消息(${histCtx.hitCount}条)` : "";
          const recallImgSuffix = this.formatImageEnrichSuffix(recallImgInfo);
          const recallLinkSuffix = recallLinks.suffix;
          const finalReason = `${recallPrefix}${aiRes.reason}${projectSuffix}${recallAgentsSuffix}${calSuffix}${histSuffix}${recallImgSuffix}${recallLinkSuffix}`;
          const nowIso = new Date().toISOString();

          const existing = this.storage.getCopilotDraftByMessageId(msg.messageId);
          if (prevDraft?.updatedAt !== existing?.updatedAt || (existing && this.inFlightDraftOps.has(existing.id))) {
            // A newer decision while the model was working takes precedence.
            this.storage.markReactionRecalled(myReaction.reactionId, msg.messageId, prevDraft?.id ?? 0);
            continue;
          }
          let draft: CopilotDraftRecord;
          if (existing) {
            draft = this.storage.updateCopilotDraft(existing.id, {
              originalText: enrichedMsg.text,
              urgency: aiRes.urgency,
              aiSummary: aiRes.summary,
              aiReason: finalReason,
              suggestedReply: aiRes.suggestedReply,
              suggestedReaction: cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
              editedReply: "",
              reactionSent: "",
              status: "pending",
              resolution: "",
              autoResolveAfter: Date.now(),
              cardMessageId: "",
              replyMessageId: "",
              digestState: "none",
              errorMessage: "",
            })!;
          } else {
            draft = this.storage.insertCopilotDraft({
              feishuMessageId: enrichedMsg.messageId,
              chatId: entry.chat.chatId,
              chatName: entry.chat.name,
              chatType: entry.chat.chatType,
              senderId: enrichedMsg.senderId,
              senderName: enrichedMsg.senderName || entry.chat.name,
              originalText: enrichedMsg.text,
              messageCreatedAt: enrichedMsg.createdAtIso,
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
              autoResolveAfter: Date.now(),
              digestState: "none",
              errorMessage: "",
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }

          this.storage.markCopilotMessagesSeen([msg.messageId], draft.id);
          this.storage.markReactionRecalled(myReaction.reactionId, msg.messageId, draft.id);
          if (!opts.dryRun && !draft.feishuMessageId.startsWith("sim_")) {
            this.storage.activity.decided(draft, "recall");
          }

          if (!opts.dryRun && this.feishu.canSend()) {
            try {
              draft = await this.sendDraftCard(draft);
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

        // Enrich unread messages (and recent context screenshots) via multimodal image recognition
        // Enrich unread messages, quoted parent message, and recent context media (images & small text files)
        const unreadIdSet = new Set(unreadInChat.map((m) => m.messageId));
        const recentWindow = entry.allRecent.slice(-8);
        // A single @me in a group must not authorize visiting other senders' links.
        const directedMessages = hasDirectMention && entry.chat.chatType === "group" ? directMentionMsgs : unreadInChat;
        const quotedParentItem = await this.resolveQuotedParentItem(
          directedMessages,
          entry.allRecent,
          entry.chat.chatId,
        );
        const enrichPoolMap = new Map<string, FeishuUserMessageItem>();
        for (const m of recentWindow) enrichPoolMap.set(m.messageId, m);
        for (const m of unreadInChat.slice(-5)) enrichPoolMap.set(m.messageId, m);
        enrichPoolMap.set(anchor.messageId, anchor);
        if (quotedParentItem) enrichPoolMap.set(quotedParentItem.messageId, quotedParentItem);

        const priorityIds = new Set<string>(unreadIdSet);
        if (quotedParentItem) priorityIds.add(quotedParentItem.messageId);

        const imgEnrichInfo = await this.enrichMessagesWithImageRecognition(
          Array.from(enrichPoolMap.values()),
          {
            chatName: entry.chat.name,
            priorityMessageIds: priorityIds,
            maxImages: 3,
          },
        );
        const enrichedById = new Map(imgEnrichInfo.enriched.map((m) => [m.messageId, m]));
        const enrichedAnchor = enrichedById.get(anchor.messageId) ?? anchor;
        const enrichedUnread = unreadInChat.map((m) => enrichedById.get(m.messageId) ?? m);
        const enrichedQuoted = quotedParentItem
          ? enrichedById.get(quotedParentItem.messageId) ?? quotedParentItem
          : null;
        const quotedMessageObj = enrichedQuoted
          ? {
              senderName:
                enrichedQuoted.senderName ||
                (enrichedQuoted.senderId === auth.openId ? "我" : "对方"),
              text: enrichedQuoted.text,
              isSelf: Boolean(auth.openId && enrichedQuoted.senderId === auth.openId),
            }
          : undefined;

        const combinedText =
          enrichedUnread.length === 1
            ? enrichedAnchor.text
            : enrichedUnread
                .slice(-5)
                .map((m) => (entry.chat.chatType === "group" ? `${m.senderName || "群成员"}: ${m.text}` : m.text))
                .join("\n");

        // Keep `recentContext` strictly prior to the new unread batch to avoid duplicating unread text
        const recentContext = recentWindow
          .filter((rawMsg) => !unreadIdSet.has(rawMsg.messageId))
          .slice(-6)
          .map((rawMsg) => {
            const m = enrichedById.get(rawMsg.messageId) ?? rawMsg;
            return {
              senderName: m.senderName || (m.senderId === auth.openId ? "我" : "对方"),
              text: m.text,
              isSelf: Boolean(auth.openId && m.senderId === auth.openId),
            };
          });

        const mentionHint = hasDirectMention
          ? `对方在消息中明确 @了用户本人（${auth.userName || "我"}）${entry.chat.isMuted ? "（免打扰群因 @我 强制放行）" : ""}`
          : hasMentionAllHit
            ? `对方在消息中 @了所有人${entry.chat.isMuted ? "（免打扰群因 @所有人 放行）" : ""}`
            : this.buildOtherMentionsHint(unreadInChat, entry.chat.chatType, auth);

        const unreadExcludeFiles = [
          ...enrichedUnread.flatMap((m) => m.files ?? []),
          ...(enrichedQuoted?.files ?? []),
        ]
          .map((f) => f.fileName)
          .filter(Boolean);

        const unreadContextImgLines = recentContext
          .filter((c) => /\[图片\d*识别：/.test(c.text) && !combinedText.includes(c.text))
          .map((c) => `${c.senderName}: ${c.text}`);
        const unreadQuestionParts = [combinedText];
        if (quotedMessageObj?.text) {
          unreadQuestionParts.push(
            `引用回复的原消息（${quotedMessageObj.senderName}）：${quotedMessageObj.text}`,
          );
        }
        if (unreadContextImgLines.length > 0) {
          unreadQuestionParts.push(
            `最近上下文中的图片识别内容：\n${unreadContextImgLines.join("\n")}`,
          );
        }
        const unreadQuestion = unreadQuestionParts.join("\n\n");

        const unreadCtx = this.buildDraftContextWithAgents({
          chatId: entry.chat.chatId,
          chatName: entry.chat.name,
          chatType: entry.chat.chatType,
          senderId: anchor.senderId,
          senderName: anchor.senderName || entry.chat.name,
          messageText: unreadQuestion,
          excludeFileNames: unreadExcludeFiles,
        });

        const addressing = evaluateMessageAddressing({
          chatType: entry.chat.chatType,
          messages: unreadInChat,
          selfOpenId: auth.openId,
          selfName: auth.userName,
          includeMentionAll: cfg.includeMentionAll,
          quotedMessage: quotedMessageObj,
        });

        const calCtx = await this.buildCalendarContextForMessage(unreadQuestion);
        const histCtx = await this.buildHistoryContextForMessage(
          unreadQuestion,
          new Set([...unreadIdSet, ...(quotedParentItem ? [quotedParentItem.messageId] : [])]),
        );
        const directed = entry.chat.chatType === "p2p" || hasDirectMention;
        const unreadLinks = await this.incomingLinkContext({
          messages: directedMessages, quoted: quotedParentItem, enrichedById, chatName: entry.chat.name,
          senderName: anchor.senderName || entry.chat.name, auto: directed && !opts.dryRun && !opts.signal?.aborted,
        });
        const hostPlatform = formatLocalHostPlatform();
        const selfName = auth.userName || undefined;

        const { aiRes, findings } = await this.draftIncomingReply({
          chatName: entry.chat.name,
          chatType: entry.chat.chatType,
          senderName: anchor.senderName || entry.chat.name,
          messageText: combinedText,
          selfName,
          hostPlatform,
          quotedMessage: quotedMessageObj,
          recentContext,
          urgentKeywords: this.configManager.config.filters.urgentKeywords,
          customSystemPrompt: cfg.systemPrompt,
          mentionHint,
          explicitlyAddressedToMe: addressing.explicitlyAddressedToMe,
          addressingHint: addressing.reason,
          allowSilentSkip: !isForceMention,
          memoryContext: unreadCtx.memoryPromptBlock,
          projectAgentsContext: unreadCtx.projectAgentsContext,
          calendarContext: calCtx.promptBlock || undefined,
          historyContext: histCtx.promptBlock || undefined,
          linkContext: unreadLinks.promptBlock || undefined,
          enableEmojiReactions: cfg.enableEmojiReactions,
        }, {
          question: unreadQuestion,
          projects: unreadCtx.matchedProjects,
          excludeFileNames: unreadExcludeFiles,
          extensions: unreadLinks.extensions,
        });
        assertLinkContextCurrent(unreadLinks.extensions, this.configManager.config.extensions);
        const nowIso = new Date().toISOString();
        // Hard guarantee: @me (and optional @all) are NEVER suppressed by AI or buried in digest queue
        const shouldNotify = isForceMention ? true : aiRes.shouldNotify;
        const finalUrgency = isForceMention ? "high" : aiRes.urgency;
        const finalSuggestedReply = shouldNotify
          ? aiRes.suggestedReply ||
            (entry.chat.chatType === "p2p"
              ? "收到，我先看一下，稍后回复你。"
              : "收到，我这边跟进一下。")
          : "";
        const finalSuggestedReaction =
          shouldNotify && cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "";
        if (!shouldNotify) {
          skippedByAi += 1;
        }
        const focusState = this.getFocusState();
        const deferredByPolicy = shouldNotify && shouldQueueNotification({
          mode: cfg.notificationMode, chatType: entry.chat.chatType,
          addressed: addressing.explicitlyAddressedToMe, forceMention: isForceMention,
          urgency: finalUrgency, focusActive: focusState.active,
          quietAllowUrgentMentions: cfg.quietAllowUrgentMentions,
          lowUrgencyDigestEnabled: cfg.lowUrgencyDigestEnabled,
        });
        const learned = shouldNotify && !deferredByPolicy && entry.chat.chatType === "group" &&
          replyHabitLearningEnabled(this.configManager.config.memory) &&
          shouldDigestByHabit(getReplyHabits(this.storage, true), {
            chatId: entry.chat.chatId, chatType: entry.chat.chatType, urgency: finalUrgency,
            addressed: addressing.explicitlyAddressedToMe, forceMention: isForceMention,
          });
        const deferToDigest = deferredByPolicy || learned;
        const deferredByFocus = deferToDigest && focusState.active;

        const mentionPrefix = hasDirectMention
          ? `[@我${entry.chat.isMuted ? "·免打扰群" : ""}] `
          : hasMentionAllHit
            ? `[@所有人${entry.chat.isMuted ? "·免打扰群" : ""}] `
            : "";
        const projectSuffix = !findings && unreadCtx.projectHint ? ` · ${unreadCtx.projectHint}` : "";
        const unreadAgentsSuffix = this.formatAgentsGuideSuffix(unreadCtx.agentsGuideProjects);
        const calSuffix = calCtx.used ? " · 📅 已结合飞书日程" : "";
        const histSuffix = histCtx.hitCount > 0 ? ` · 🔎 已查历史消息(${histCtx.hitCount}条)` : "";
        const imgSuffix = this.formatImageEnrichSuffix(imgEnrichInfo);
        const unreadLinkSuffix = unreadLinks.suffix;

        let draft = this.storage.insertCopilotDraft({
          feishuMessageId: anchor.messageId,
          addressed: addressing.explicitlyAddressedToMe || isForceMention,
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
              ? `${mentionPrefix}${aiRes.reason}（专注/免打扰模式已暂存汇总队列）${projectSuffix}${unreadAgentsSuffix}${calSuffix}${histSuffix}${imgSuffix}${unreadLinkSuffix}`
              : deferToDigest
                ? `${mentionPrefix}${aiRes.reason}（${learned ? "根据你近期在此群的忽略习惯汇总，可在个人习惯中关闭" : "按提醒范围定时汇总"}）${projectSuffix}${unreadAgentsSuffix}${calSuffix}${histSuffix}${imgSuffix}${unreadLinkSuffix}`
                : `${mentionPrefix}${aiRes.reason}${projectSuffix}${unreadAgentsSuffix}${calSuffix}${histSuffix}${imgSuffix}${unreadLinkSuffix}`
            : `AI 判定无需回复：${aiRes.reason}${unreadAgentsSuffix}${histSuffix}${imgSuffix}`,
          suggestedReply: finalSuggestedReply,
          suggestedReaction: finalSuggestedReaction,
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

        if (!opts.dryRun && !draft.feishuMessageId.startsWith("sim_")) {
          const reason = !shouldNotify ? "filtered"
            : deferredByFocus ? "focus"
            : deferredByPolicy ? (finalUrgency === "low" && cfg.lowUrgencyDigestEnabled ? "low" : "policy")
            : learned ? "habit" : "immediate";
          this.storage.activity.decided(draft, reason);
        }

        // Mark ALL grouped unread message IDs as seen so earlier messages in the same batch
        // will never trigger duplicate drafts on the next poll cycle.
        this.storage.markCopilotMessagesSeen(
          unreadInChat.map((m) => m.messageId),
          draft.id,
        );

        if (!opts.dryRun && !opts.signal?.aborted && this.memory && draft.urgency === "high" && shouldNotify &&
            anchor.senderType === "user") {
          // A combined draft can include build bots or other speakers. Only
          // attribute requests to the person this reply actually addresses.
          const originalText = enrichedUnread.filter(m => m.senderType === "user" && m.senderId === anchor.senderId)
            .slice(-5).map(m => m.text).join("\n");
          void this.memory.onIncomingImportantDraft({ ...draft, originalText }, { messagesObserved: true }).catch(() => {});
        }

        if (shouldNotify && !deferToDigest && !opts.dryRun && this.feishu.canSend()) {
          try {
            draft = await this.sendDraftCard(draft);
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
        if (!directed && shouldNotify && !deferToDigest && (isForceMention || finalUrgency === "high")) {
          this.maybeScheduleAutoLinkResolution(draft, {
            dryRun: opts.dryRun,
            extraLinks: [...enrichedUnread.flatMap(m => m.links ?? []), ...(enrichedQuoted?.links ?? [])],
          });
        }
      }
    }

    this.lastScanAt = new Date().toISOString();
    const recallSuffix = reactionRecalled > 0 ? `，表情捞回 ${reactionRecalled} 条` : "";
    const cmdSuffix = aiCommandsTriggered > 0 ? `，触发 ${aiCommandsTriggered} 条 /ai 指令` : "";
    const resolvedSuffix = resolvedByReply ? `，识别到已回复 ${resolvedByReply} 条` : "";
    this.lastScanSummary = `已扫描 ${eligibleChats.length} 个会话，发现 ${unreadFound} 条未读，新增 ${draftsCreated} 份草稿${recallSuffix}${cmdSuffix}${resolvedSuffix}`;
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
      resolvedByReply,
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

    const simCtx = this.buildDraftContextWithAgents({
      chatName,
      chatType,
      senderName,
      messageText,
    });

    const cfg = this.configManager.config.feishuCopilot;
    const selfName = this.feishuUser.getSafeStatus().userName || undefined;
    const simAddressing = evaluateMessageAddressing({
      chatType,
      messages: [{ text: messageText }],
      selfName,
      includeMentionAll: cfg.includeMentionAll,
    });

    const simCalCtx = await this.buildCalendarContextForMessage(messageText);
    const { aiRes, findings } = await this.draftIncomingReply({
      chatName,
      chatType,
      senderName,
      messageText,
      selfName,
      hostPlatform: formatLocalHostPlatform(),
      urgentKeywords: this.configManager.config.filters.urgentKeywords,
      customSystemPrompt: cfg.systemPrompt,
      explicitlyAddressedToMe: simAddressing.explicitlyAddressedToMe,
      addressingHint: simAddressing.reason,
      allowSilentSkip: this.ai.isReady(),
      memoryContext: simCtx.memoryPromptBlock,
      projectAgentsContext: simCtx.projectAgentsContext,
      calendarContext: simCalCtx.promptBlock || undefined,
      enableEmojiReactions: cfg.enableEmojiReactions,
    }, { question: messageText, projects: simCtx.matchedProjects });

    const shouldNotify = aiRes.shouldNotify !== false;
    const deferToDigest = Boolean(
      shouldNotify && input.sendCard === true && input.respectDigest &&
        shouldQueueNotification({
          mode: cfg.notificationMode, chatType, addressed: simAddressing.explicitlyAddressedToMe,
          forceMention: false, urgency: aiRes.urgency, focusActive: this.getFocusState().active,
          quietAllowUrgentMentions: cfg.quietAllowUrgentMentions,
          lowUrgencyDigestEnabled: cfg.lowUrgencyDigestEnabled,
        }),
    );

    const simProjectSuffix = !findings && simCtx.projectHint ? ` · ${simCtx.projectHint}` : "";
    const simAgentsSuffix = this.formatAgentsGuideSuffix(simCtx.agentsGuideProjects);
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
      aiReason: !shouldNotify
        ? `AI 判定无需回复：${aiRes.reason}${simAgentsSuffix}`
        : deferToDigest
          ? `${aiRes.reason}（按提醒范围定时汇总）${simProjectSuffix}${simAgentsSuffix}${simCalSuffix}`
          : `${aiRes.reason}${simProjectSuffix}${simAgentsSuffix}${simCalSuffix}`,
      suggestedReply: shouldNotify ? aiRes.suggestedReply : "",
      suggestedReaction: shouldNotify && cfg.enableEmojiReactions ? (aiRes.suggestedReaction ?? "") : "",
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

    const shouldSendCard = shouldNotify && input.sendCard === true && !deferToDigest;
    if (shouldSendCard && this.feishu.canSend()) {
      // Ensure WSClient is up so clicking the card buttons works immediately
      if (this.configManager.config.feishuCopilot.wsCallbacksEnabled) {
        this.ensureWsConnected();
      }
      draft = await this.sendDraftCard(draft);
    }

    this.bus.emit({ type: "copilot", data: { event: "draft_created", draft } });
    return draft;
  }

  // ---- Background polling loop ----

  protected override async runLoop(signal: AbortSignal): Promise<void> {
    this.lastDigestCheckMs = Math.floor(Date.now() / 60_000) * 60_000 - 1;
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

          if (!signal.aborted) await this.maybeRunScheduledDigest().catch(() => {});

          if (this.profileDistiller) {
            await this.profileDistiller.maybeRunScheduledDistillation().catch(() => {});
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
