import { z } from "zod";
import { DEFAULT_AI_GENERATED_TAG } from "./replyTag.js";

export const ReceiveIdTypeSchema = z.enum(["open_id", "chat_id", "user_id", "email"]);
export const FeishuDomainSchema = z.enum(["feishu", "lark"]);
export const UrgencySchema = z.enum(["high", "normal", "low"]);
export const EventStatusSchema = z.enum(["forwarded", "filtered", "failed", "dry_run"]);
export const PluginStateSchema = z.enum(["running", "stopped", "standby", "error", "planned"]);
export const PluginMaturitySchema = z.enum(["active", "planned"]);
export const CopilotDraftStatusSchema = z.enum(["pending", "sending", "sent", "resolved", "dismissed", "failed"]);
export const CopilotDigestStateSchema = z.enum(["none", "queued", "sent"]);
export const CopilotRewriteStyleSchema = z.enum(["concise", "polite", "defer"]);
export const CopilotChatTypeSchema = z.enum(["p2p", "group"]);
export const ReplyDeliveryModeSchema = z.enum(["web_browser", "openapi", "auto"]);
export const WebBrowserChannelSchema = z.enum(["auto", "chrome", "msedge"]);
export const NetworkProbeKindSchema = z.enum(["ping", "dns", "http"]);
export const AIProviderSchema = z.enum(["openai", "agy_cli", "codex_cli"]);
export const ReasoningEffortSchema = z.enum([
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);
export const MemoryCategorySchema = z.enum([
  "commitment",
  "fact",
  "term",
  "project_rule",
  "preference",
  "contact_note",
]);
export const MemoryStatusSchema = z.enum(["open", "done", "archived"]);
export const MemorySourceTypeSchema = z.enum([
  "copilot_sent",
  "copilot_incoming",
  "manual",
]);
export const AiCommandEngineSchema = z.enum(["codex_cli", "agy_cli", "openai_tools"]);
export const AiCommandCommitModeSchema = z.enum([
  "confirm_before_commit",
  "auto_local_commit",
  "auto_commit_and_push",
]);
export const AiCommandTaskModeSchema = z.enum(["code", "action"]);
export const AiCommandExecutionPolicySchema = z.enum(["confirm_before_write", "autonomous"]);
export const AiActionRiskLevelSchema = z.enum(["low", "medium", "high"]);
export const AiCommandStatusSchema = z.enum([
  "queued",
  "running",
  "awaiting_confirm",
  "committing",
  "executing",
  "committed",
  "completed",
  "reverted",
  "failed",
  "cancelled",
]);
export const AiCommandVcsTypeSchema = z.enum(["git", "svn", "none"]);
export const AiCommandSourceChannelSchema = z.enum([
  "polling",
  "ws_event",
  "console",
  "draft_card",
]);
export const MeegoProviderSchema = z.enum(["bytedcli"]);
export const MeegoTodoScopeSchema = z.enum(["in_progress", "all", "not_started"]);
export const MeegoScheduleModeSchema = z.enum(["idle_window", "manual_only"]);
export const MeegoNotifyModeSchema = z.enum(["morning_digest", "immediate", "both"]);
export const MeegoRelationSchema = z.enum(["assigned", "watched", "both"]);
export const MeegoConfidenceSchema = z.enum(["high", "medium", "low"]);
export const MeegoProposalStatusSchema = z.enum([
  "pending",
  "publishing",
  "published",
  "dismissed",
  "skipped",
  "failed",
]);

/**
 * Core user-identity scopes required for reading all P2P & group unread messages.
 * `im:message.send_as_user` is optional because enterprise tenants often restrict it
 * and use Feishu Web browser-assisted reply delivery instead.
 */
export const COPILOT_REQUIRED_USER_SCOPES = [
  "offline_access",
  "im:chat:read",
  "im:chat.user_setting:read",
  "im:message:readonly",
  "im:message.p2p_msg:get_as_user",
  "im:message.group_msg:get_as_user",
] as const;

export const COPILOT_OPTIONAL_SEND_SCOPES = [
  "im:message.send_as_user",
  "im:message.reactions:write_only",
] as const;

export const COPILOT_OPTIONAL_REACTION_SCOPES = [
  "im:message.reactions:read",
  "im:message.reactions:write_only",
] as const;

export const COPILOT_OPTIONAL_CALENDAR_SCOPES = [
  "calendar:calendar:readonly",
  "calendar:calendar.event:read",
] as const;

export const COPILOT_OPTIONAL_SEARCH_SCOPES = [
  "search:message",
] as const;

export {
  FEISHU_REACTION_PRESETS,
  getFeishuReactionPreset,
  normalizeFeishuEmojiType,
  type FeishuReactionPreset,
} from "./reactions.js";

export {
  DEFAULT_AI_GENERATED_TAG,
  applyAiGeneratedTag,
  resolveAiGeneratedTagText,
  stripAiGeneratedTag,
} from "./replyTag.js";

export const DEFAULT_AI_SYSTEM_PROMPT =
  "你是用户的个人消息过滤副驾。用户希望在工作时不错过重要的微信消息，同时避免被无意义的闲聊、广告或群水消息打扰。\n" +
  "请根据发送人与消息内容判断是否需要立刻提醒用户，并严格返回 JSON 对象（不要包含 Markdown 代码块）：\n" +
  '{"should_notify": true/false, "urgency": "high"|"normal"|"low", "summary": "不超过40字的中文要点概括", "reason": "一句话说明判断依据"}';

export const DEFAULT_COPILOT_SYSTEM_PROMPT =
  "你是用户的飞书消息 AI 副驾。用户希望在不打断专注工作的前提下，快速掌握未读飞书单聊/群聊消息的重点，并获得可以直接以本人身份发出的自然、得体、简短的中文回复草稿。\n" +
  "核心策略：\n" +
  "1. 静默不回复原则：如果对方不是明确问用户本人（例如群聊中未 @本人、未点名本人、未引用本人的消息，或 @的是其他人、普通闲聊/泛问），并且你基于当前上下文、工程 AGENTS.md、记忆、历史消息或日程也没有明确、有把握的答案，则不需要回复——请将 should_notify 设为 false、has_clear_answer 设为 false、suggested_reply 设为 \"\"、suggested_reaction 设为 \"\"，绝不要硬凑“收到，我先看一下/不太清楚/我来跟进”等敷衍草稿。\n" +
  "2. 工程指南优先：若上下文中提供了关联工程的 AGENTS.md 指南，回答该工程相关问题时请优先依据并严格遵循其中的架构、规范、流程、口径与约定。\n" +
  "3. 画像、术语与风格遵循：若上下文中提供了【常用群画像】【当前发言人画像】【联系人画像】【团队常用术语参考】或【真实回复风格样本】，请：\n" +
  "   - 在群聊中结合「群定位」「我的职责」「参与与静默策略」和「核心成员分工」判断是否需要本人介入或建议转交对应负责人；\n" +
  "   - 借助「高频术语」「团队常用术语参考」「近期关注」准确理解短消息缩写和协作背景；\n" +
  "   - 严格贴合「偏好语气」「称呼习惯」「沟通要点」与「真实回复风格样本」的句子长度和口吻（手工设定优先；标有通用口吻参考的样本切勿照搬其中人名或链接）。\n" +
  "4. 表情回复建议：如果对方消息属于简单同步、结果通知、致谢、已办告知或只需简短表态（如“收到/好的/赞/在看/感谢/恭喜”），且确实适合回复，请在 suggested_reaction 中推荐一个最贴切的飞书官方表情代码（仅限：Get、THUMBSUP、OK、OnIt、DONE、THANKS、LGTM、JIAYI、APPLAUSE、HEART、OneSecond、SALUTE、PARTY、SMILE）；需要具体文字答复或无需回复时将 suggested_reaction 设为空字符串 \"\"。\n" +
  "请结合会话类型（单聊/群聊）、是否明确问我、发送人、最近上下文和最新消息判断重要度，并严格返回 JSON 对象（不要包含 Markdown 代码块）：\n" +
  '{"should_notify": true/false, "has_clear_answer": true/false, "urgency": "high"|"normal"|"low", "summary": "不超过50字的中文要点摘要", "suggested_reply": "可直接以本人身份发出的自然简短中文回复草稿（无需回复时设为空字符串）", "suggested_reaction": "官方表情代码或空字符串", "reason": "一句话说明判断依据"}';

export const ServerConfigSchema = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8787),
});

export const FeishuConfigSchema = z.object({
  domain: FeishuDomainSchema.default("feishu"),
  appId: z.string().default(""),
  appSecret: z.string().default(""),
  receiveId: z.string().default(""),
  receiveIdType: ReceiveIdTypeSchema.default("open_id"),
});

export const AIConfigSchema = z.object({
  provider: AIProviderSchema.default("openai"),
  enabled: z.boolean().default(false),
  baseUrl: z.string().default("https://api.openai.com/v1"),
  apiKey: z.string().default(""),
  model: z.string().default("gpt-4o-mini"),
  reasoningEffort: ReasoningEffortSchema.default("default"),
  cliBin: z.string().default(""),
  timeoutSeconds: z.number().min(2).max(180).default(30),
  systemPrompt: z.string().default(DEFAULT_AI_SYSTEM_PROMPT),
});

export const FilterConfigSchema = z.object({
  whitelistOnly: z.boolean().default(false),
  whitelistSenders: z.array(z.string()).default([]),
  blacklistSenders: z.array(z.string()).default([]),
  mutedKeywords: z.array(z.string()).default(["[动画表情]", "撤回了一条消息", "拍了拍你"]),
  urgentKeywords: z.array(z.string()).default(["紧急", "急", "马上", "电话", "尽快", "ASAP"]),
  privacyMask: z.boolean().default(false),
  quietHoursEnabled: z.boolean().default(false),
  quietStart: z.string().default("23:00"),
  quietEnd: z.string().default("08:00"),
  dedupWindowSeconds: z.number().int().min(0).max(86400).default(30),
});

export const MacWeChatConfigSchema = z.object({
  enabled: z.boolean().default(true),
  pollIntervalSeconds: z.number().min(0.5).max(300).default(2),
  bundleIds: z.array(z.string()).default(["com.tencent.xinWeChat"]),
  dbPathOverride: z.string().default(""),
});

export const DEFAULT_PENDING_DRAFT_RETENTION_HOURS = 72;

export const FeishuCopilotConfigSchema = z.object({
  enabled: z.boolean().default(false),
  pollIntervalSeconds: z.number().min(5).max(300).default(20),
  excludeMuted: z.boolean().default(true),
  scanMutedForMentions: z.boolean().default(true),
  includeMentionAll: z.boolean().default(false),
  includeBotMentions: z.boolean().default(true),
  includeThreadReplies: z.boolean().default(true),
  includeP2P: z.boolean().default(true),
  includeGroups: z.boolean().default(true),
  maxChatsPerScan: z.number().int().min(1).max(50).default(15),
  messagesPerChat: z.number().int().min(1).max(30).default(10),
  lookbackMinutes: z.number().int().min(5).max(1440).default(60),
  maxNewDraftsPerScan: z.number().int().min(1).max(20).default(5),
  wsCallbacksEnabled: z.boolean().default(true),
  draftConfirmationRequired: z.boolean().default(true),
  enableImageRecognition: z.boolean().default(true),
  enableFileReading: z.boolean().default(true),
  enableHistorySearch: z.boolean().default(true),
  enableQuickNetworkProbe: z.boolean().default(true),
  enableLinkResolution: z.boolean().default(true),
  autoResolveInternalLinks: z.boolean().default(true),
  linkResolverDomains: z.array(z.string()).default([]),
  enableEmojiReactions: z.boolean().default(true),
  reactionRecallEnabled: z.boolean().default(true),
  reactionRecallEmoji: z.string().default("Typing"),
  lowUrgencyDigestEnabled: z.boolean().default(true),
  notificationMode: z.enum(["standard", "focused", "priority"]).default("standard"),
  autoResolveReplies: z.boolean().default(true),
  digestIntervalMinutes: z.number().int().min(5).max(720).default(60),
  digestSchedule: z.enum(["interval", "fixed"]).default("interval"),
  digestTimes: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "请使用 HH:mm 格式"))
    .min(1).max(8).default(["12:00", "18:00"]),
  draftRetentionHours: z.number().int().min(0).max(720).default(24),
  pendingDraftRetentionHours: z.number().int().min(1).max(720).default(DEFAULT_PENDING_DRAFT_RETENTION_HOURS),
  calendarAwareDrafts: z.boolean().default(true),
  quietHoursEnabled: z.boolean().default(false),
  quietWorkStart: z.string().default("09:00"),
  quietWorkEnd: z.string().default("20:30"),
  quietWeekends: z.boolean().default(true),
  quietAllowUrgentMentions: z.boolean().default(true),
  replyDeliveryMode: ReplyDeliveryModeSchema.default("web_browser"),
  webMessengerUrl: z.string().default("https://www.feishu.cn/messenger/"),
  webBrowserChannel: WebBrowserChannelSchema.default("auto"),
  webCdpUrl: z.string().default(""),
  webHeadlessSend: z.boolean().default(true),
  webAutoFillOnly: z.boolean().default(false),
  appendAiGeneratedTag: z.boolean().default(true),
  aiGeneratedTagText: z.string().default(DEFAULT_AI_GENERATED_TAG),
  ignoredChatIds: z.array(z.string()).default([]),
  systemPrompt: z.string().default(DEFAULT_COPILOT_SYSTEM_PROMPT),
});

export const PreferredEditorSchema = z.enum(["vscode", "cursor", "explorer"]);

export const MemoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  learnFromReplies: z.boolean().default(true),
  learnFromChat: z.boolean().default(false),
  learnReplyHabits: z.boolean().default(true),
  autoExtractCommitments: z.boolean().default(true),
  injectIntoDrafts: z.boolean().default(true),
  injectIntoTasks: z.boolean().default(true),
  injectProjectsIntoDrafts: z.boolean().default(true),
  autoInvestigateOnDraft: z.boolean().default(true),
  preferredEditor: PreferredEditorSchema.default("vscode"),
  maxStyleSamples: z.number().int().min(1).max(10).default(4),
  maxRecalledMemories: z.number().int().min(1).max(10).default(4),
  morningBriefingEnabled: z.boolean().default(false),
  morningBriefingTime: z.string().default("09:30"),
  dailyRecapEnabled: z.boolean().default(false),
  dailyRecapTime: z.string().default("18:30"),
  autoDistillProfiles: z.boolean().default(false),
  profileDistillIntervalDays: z.number().int().min(1).max(30).default(5),
  profileDistillTime: z.string().default("23:00"),
  profileDistillMaxChatsPerRun: z.number().int().min(1).max(20).default(6),
  profileDistillMinNewMessages: z.number().int().min(3).max(100).default(15),
  profileDistillLookbackDays: z.number().int().min(1).max(90).default(14),
  profileDistillIncludeMutedPinned: z.boolean().default(true),
  profileDistillImportReplySamples: z.boolean().default(true),
});

export const AiCommandConfigSchema = z.object({
  enabled: z.boolean().default(true),
  prefix: z.string().default("/ai"),
  engine: AiCommandEngineSchema.default("codex_cli"),
  commitMode: AiCommandCommitModeSchema.default("confirm_before_commit"),
  allowDirectCommitKeyword: z.boolean().default(false),
  allowExternalActionExecution: z.boolean().default(true),
  executionPolicy: AiCommandExecutionPolicySchema.default("confirm_before_write"),
  enableFullLocalCapabilities: z.boolean().default(true),
  allowBareBotDm: z.boolean().default(true),
  timeoutSeconds: z.number().int().min(30).max(1800).default(300),
  lookbackMinutes: z.number().int().min(1).max(120).default(15),
  codexModel: z.string().default(""),
  agyModel: z.string().default(""),
  extraSystemPrompt: z.string().default(""),
});

export const UiModeSchema = z.enum(["standard", "developer"]);

export const UiConfigSchema = z.object({
  mode: UiModeSchema.default("developer"),
});

export const MeegoAgentConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: MeegoProviderSchema.default("bytedcli"),
  cliBin: z.string().default("bytedcli"),
  includeAssigned: z.boolean().default(true),
  includeWatched: z.boolean().default(true),
  todoScope: MeegoTodoScopeSchema.default("in_progress"),
  projectKeys: z.array(z.string()).default([]),
  workItemTypes: z.array(z.string()).default(["issue", "story"]),
  watchedLookbackDays: z.number().int().min(1).max(90).default(14),
  scheduleMode: MeegoScheduleModeSchema.default("idle_window"),
  windowStart: z.string().default("23:00"),
  windowEnd: z.string().default("07:30"),
  checkIntervalMinutes: z.number().int().min(5).max(360).default(60),
  requireSystemIdle: z.boolean().default(true),
  minIdleMinutes: z.number().int().min(1).max(240).default(20),
  maxItemsPerRun: z.number().int().min(1).max(20).default(5),
  maxDailyAnalyses: z.number().int().min(1).max(100).default(15),
  maxCandidatesPerRun: z.number().int().min(1).max(100).default(25),
  maxDeepInvestigationsPerRun: z.number().int().min(0).max(20).default(3),
  maxPendingProposals: z.number().int().min(1).max(100).default(20),
  maxCardsPerDeliver: z.number().int().min(1).max(20).default(5),
  cooldownHoursPerItem: z.number().int().min(1).max(168).default(24),
  enableProjectInvestigation: z.boolean().default(true),
  enableLinkResolution: z.boolean().default(true),
  notifyMode: MeegoNotifyModeSchema.default("morning_digest"),
  morningDeliverTime: z.string().default("09:00"),
  appendAiGeneratedTag: z.boolean().default(true),
  aiGeneratedTagText: z.string().default("[AI 辅助初判 · CyberStar]"),
  extraGuidance: z.string().default(""),
});

export const AppConfigSchema = z.object({
  extensions: z.object({ bytedance: z.boolean().default(false) }).default({}),
  server: ServerConfigSchema.default({}),
  ui: UiConfigSchema.default({}),
  feishu: FeishuConfigSchema.default({}),
  ai: AIConfigSchema.default({}),
  filters: FilterConfigSchema.default({}),
  macWechat: MacWeChatConfigSchema.default({}),
  feishuCopilot: FeishuCopilotConfigSchema.default({}),
  memory: MemoryConfigSchema.default({}),
  aiCommand: AiCommandConfigSchema.default({}),
  meegoAgent: MeegoAgentConfigSchema.default({}),
});

export type ReceiveIdType = z.infer<typeof ReceiveIdTypeSchema>;
export type FeishuDomain = z.infer<typeof FeishuDomainSchema>;
export type Urgency = z.infer<typeof UrgencySchema>;
export type EventStatus = z.infer<typeof EventStatusSchema>;
export type PluginState = z.infer<typeof PluginStateSchema>;
export type PluginMaturity = z.infer<typeof PluginMaturitySchema>;
export type CopilotDraftStatus = z.infer<typeof CopilotDraftStatusSchema>;
export type CopilotDigestState = z.infer<typeof CopilotDigestStateSchema>;
export type CopilotRewriteStyle = z.infer<typeof CopilotRewriteStyleSchema>;
export type CopilotChatType = z.infer<typeof CopilotChatTypeSchema>;
export type ReplyDeliveryMode = z.infer<typeof ReplyDeliveryModeSchema>;
export type WebBrowserChannel = z.infer<typeof WebBrowserChannelSchema>;
export type NetworkProbeKind = z.infer<typeof NetworkProbeKindSchema>;
export type AIProvider = z.infer<typeof AIProviderSchema>;
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;
export type MemorySourceType = z.infer<typeof MemorySourceTypeSchema>;
export type PreferredEditor = z.infer<typeof PreferredEditorSchema>;
export type AiCommandEngine = z.infer<typeof AiCommandEngineSchema>;
export type AiCommandCommitMode = z.infer<typeof AiCommandCommitModeSchema>;
export type AiCommandTaskMode = z.infer<typeof AiCommandTaskModeSchema>;
export type AiCommandExecutionPolicy = z.infer<typeof AiCommandExecutionPolicySchema>;
export type AiActionRiskLevel = z.infer<typeof AiActionRiskLevelSchema>;
export type AiCommandStatus = z.infer<typeof AiCommandStatusSchema>;
export type AiCommandVcsType = z.infer<typeof AiCommandVcsTypeSchema>;
export type AiCommandSourceChannel = z.infer<typeof AiCommandSourceChannelSchema>;
export type MeegoProvider = z.infer<typeof MeegoProviderSchema>;
export type MeegoTodoScope = z.infer<typeof MeegoTodoScopeSchema>;
export type MeegoScheduleMode = z.infer<typeof MeegoScheduleModeSchema>;
export type MeegoNotifyMode = z.infer<typeof MeegoNotifyModeSchema>;
export type MeegoRelation = z.infer<typeof MeegoRelationSchema>;
export type MeegoConfidence = z.infer<typeof MeegoConfidenceSchema>;
export type MeegoProposalStatus = z.infer<typeof MeegoProposalStatusSchema>;

export type ServerConfig = z.infer<typeof ServerConfigSchema>;
export type UiMode = z.infer<typeof UiModeSchema>;
export type UiConfig = z.infer<typeof UiConfigSchema>;
export type FeishuConfig = z.infer<typeof FeishuConfigSchema>;
export type AIConfig = z.infer<typeof AIConfigSchema>;
export type FilterConfig = z.infer<typeof FilterConfigSchema>;
export type MacWeChatConfig = z.infer<typeof MacWeChatConfigSchema>;
export type FeishuCopilotConfig = z.infer<typeof FeishuCopilotConfigSchema>;
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;
export function chatLearningEnabled(config: MemoryConfig): boolean {
  return config.enabled && config.learnFromReplies && config.learnFromChat;
}
export function replyHabitLearningEnabled(config: MemoryConfig): boolean {
  return config.enabled && config.learnFromReplies && config.learnReplyHabits;
}
export type AiCommandConfig = z.infer<typeof AiCommandConfigSchema>;
export type MeegoAgentConfig = z.infer<typeof MeegoAgentConfigSchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;
export type ExtensionConfig = AppConfig["extensions"];

export interface SafeAppConfig extends Omit<AppConfig, "feishu" | "ai"> {
  feishu: FeishuConfig & {
    hasAppSecret: boolean;
    appSecretPreview: string;
  };
  ai: AIConfig & {
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
}

export interface NotificationEvent {
  source: string;
  appBundle: string;
  sender: string;
  subtitle: string;
  body: string;
  receivedAt: string;
  externalId: string;
  rawMeta?: Record<string, unknown>;
}

export interface FilterDecision {
  shouldForward: boolean;
  urgency: Urgency;
  reason: string;
  bypassAi: boolean;
}

export interface AITriageResult {
  shouldNotify: boolean;
  urgency: Urgency;
  summary: string;
  reason: string;
}

export interface EventRecord {
  id: number;
  externalId: string;
  source: string;
  appBundle: string;
  sender: string;
  subtitle: string;
  body: string;
  maskedBody: string;
  receivedAt: string;
  status: EventStatus;
  urgency: Urgency;
  reason: string;
  aiSummary: string;
  feishuMessageId: string;
  errorMessage: string;
  createdAt: string;
}

export interface EventStats {
  total: number;
  forwarded: number;
  filtered: number;
  failed: number;
  todayTotal: number;
  todayForwarded: number;
  todayFiltered: number;
  todayFailed: number;
}

export interface PluginInfo {
  id: string;
  name: string;
  description: string;
  platforms: string[];
  maturity: PluginMaturity;
  enabled: boolean;
  state: PluginState;
  statusMessage: string;
  lastHeartbeat: string | null;
  lastError: string | null;
  stats: Record<string, unknown>;
}

export interface MacDiagnostics {
  platform: string;
  supported: boolean;
  readable: boolean;
  dbPath: string;
  maxRecId?: number;
  wechatRegistered?: boolean;
  error?: string;
  hint: string;
}

export interface OverviewResponse {
  runtimeMode?: "desktop" | "server";
  version: string;
  platform: string;
  hostname: string;
  dataDir: string;
  feishuConfigured: boolean;
  feishuCanSend: boolean;
  aiReady: boolean;
  copilotAuthorized?: boolean;
  projectCount?: number;
  secretEncryptionActive?: boolean;
  secretEncryptionBackend?: string;
  stats: EventStats;
  plugins: PluginInfo[];
  macDiagnostics: MacDiagnostics;
}

export interface CopilotDraftResult {
  shouldNotify: boolean;
  hasClearAnswer?: boolean;
  urgency: Urgency;
  summary: string;
  suggestedReply: string;
  suggestedReaction?: string;
  reason: string;
}

export interface CopilotDraftRecord {
  id: number;
  feishuMessageId: string;
  chatId: string;
  chatName: string;
  chatType: CopilotChatType;
  senderId: string;
  senderName: string;
  originalText: string;
  messageCreatedAt: string;
  urgency: Urgency;
  aiSummary: string;
  aiReason: string;
  suggestedReply: string;
  suggestedReaction: string;
  editedReply: string;
  cardMessageId: string;
  replyMessageId: string;
  reactionSent: string;
  status: CopilotDraftStatus;
  resolution?: "manual" | "reply" | "task" | "";
  /** A manual reopen or reaction recall overrides earlier replies on subsequent scans. */
  autoResolveAfter?: number;
  addressed?: boolean;
  digestState: CopilotDigestState;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface CopilotDraftCounts {
  resolved: number;
  total: number;
  pending: number;
  sent: number;
  dismissed: number;
  failed: number;
  digestQueued: number;
}

export interface SafeFeishuUserAuthStatus {
  authorized: boolean;
  userName: string;
  openId: string;
  email: string;
  scopes: string[];
  missingScopes: string[];
  requiredScopes: string[];
  canSendViaOpenApi: boolean;
  canReactViaOpenApi?: boolean;
  canReadReactionsViaOpenApi?: boolean;
  canReadCalendarViaOpenApi?: boolean;
  canSearchMessagesViaOpenApi?: boolean;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  hasRefreshToken: boolean;
  tokenValid: boolean;
  updatedAt: string | null;
}

export interface FeishuWebSenderStatus {
  state: "closed" | "launching" | "login_required" | "ready" | "sending" | "error";
  loggedIn: boolean;
  headless: boolean;
  currentUrl: string;
  browserLabel: string;
  profileDir: string;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastSentAt: string | null;
}

export interface DeviceAuthSessionView {
  sessionId: string;
  status: "pending" | "authorized" | "expired" | "denied" | "error";
  userCode: string;
  verificationUrl: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalSeconds: number;
  error?: string;
}

export interface AppUpgradeSessionView {
  sessionId: string;
  status: "pending" | "completed" | "expired" | "error";
  url: string;
  expiresAt: string | null;
  error?: string;
}

export interface CopilotFocusState {
  active: boolean;
  reason: "none" | "manual" | "off_hours" | "weekend";
  mutedUntil: string | null;
  remainingMinutes: number;
}

export interface CopilotStatusResponse {
  auth: SafeFeishuUserAuthStatus;
  wsState: string;
  wsError: string | null;
  webSender: FeishuWebSenderStatus;
  plugin: PluginInfo | null;
  counts: CopilotDraftCounts;
  focus?: CopilotFocusState;
  lastScanAt: string | null;
  lastScanSummary: string;
  lastDigestAt: string | null;
  redirectCallbackUrl: string;
}

export interface DaemonServiceStatus {
  platform: string;
  pid: number;
  uptimeSeconds: number;
  autostartSupported: boolean;
  autostartInstalled: boolean;
  autostartLabel: string;
  logPath: string;
}

export interface MemoryRecord {
  id: number;
  /** Existing requests and promises belong to the user unless explicitly marked otherwise. */
  direction?: "mine" | "theirs";
  counterpartyId?: string;
  delivery?: { messageId: string; text: string; at: string };
  category: MemoryCategory;
  title: string;
  content: string;
  contactName: string;
  chatId: string;
  chatName: string;
  sourceType: MemorySourceType;
  sourceRef: string;
  dueText: string;
  status: MemoryStatus;
  importance: Urgency;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeReply {
  status: "created" | "updated" | "found" | "unchanged" | "forgotten" | "preview" | "error";
  message: string;
  item?: MemoryRecord;
  items?: MemoryRecord[];
}

export interface ReplySampleRecord {
  id: number;
  chatId: string;
  chatName: string;
  chatType: CopilotChatType;
  contactName: string;
  incomingText: string;
  aiDraft: string;
  finalReply: string;
  wasEdited: boolean;
  draftId: number;
  sourceMessageId?: string;
  createdAt: string;
}

export type ProfileDistillMode = "rebuild" | "incremental";
export type ProfileDistillConfidence = "high" | "medium" | "low";

export interface ContactProfileKeyMember {
  name: string;
  role: string;
}

export interface ContactProfileMeta {
  topics: string[];
  jargon: string[];
  recentFocus: string;
  recentFocusUpdatedAt?: string;
  suggestedProjects: string[];
  confidence?: ProfileDistillConfidence;
  addressingStyle?: string;
  communicationTips?: string[];
  groupRole?: string;
  myRoleInGroup?: string;
  replyPolicyHint?: string;
  keyMembers?: ContactProfileKeyMember[];
}

export interface ContactProfileRecord {
  id: number;
  chatId: string;
  openId: string;
  contactName: string;
  chatType: CopilotChatType;
  relationship: string;
  tonePreference: string;
  notes: string;
  autoRelationship: string;
  autoTonePreference: string;
  autoSummary: string;
  profileMeta: ContactProfileMeta;
  autoDistillEnabled: boolean;
  pinnedForDistill: boolean;
  lastDistilledAt: string;
  lastDistilledMsgTs: number;
  distillVersion: number;
  distillMessageCount: number;
  distillError: string;
  sampleCount: number;
  lastInteractionAt: string;
  updatedAt: string;
}

export interface ProfileDistillCandidateChat {
  chatId: string;
  name: string;
  chatType: CopilotChatType;
  openId: string;
  external: boolean;
  isMuted: boolean;
  isIgnored: boolean;
  profileId: number | null;
  hasAutoProfile: boolean;
  pinnedForDistill: boolean;
  autoDistillEnabled: boolean;
  lastDistilledAt: string;
  sampleCount: number;
}

export interface ProfileDistillTargetInput {
  chatId: string;
  contactName?: string;
  chatType: CopilotChatType;
  openId?: string;
}

export type ProfileDistillItemStatus =
  | "pending"
  | "fetching"
  | "distilling"
  | "done"
  | "skipped"
  | "failed";

export interface ProfileDistillItemResult {
  chatId: string;
  contactName: string;
  chatType: CopilotChatType;
  status: ProfileDistillItemStatus;
  profileId?: number;
  fetchedMessages: number;
  validMessages: number;
  importedSamples: number;
  confidence?: ProfileDistillConfidence;
  summaryPreview?: string;
  reason?: string;
  error?: string;
}

export interface ProfileDistillJobView {
  jobId: string;
  trigger: "manual_cold_start" | "manual_single" | "manual_scheduled" | "scheduled";
  mode: ProfileDistillMode;
  lookbackDays: number;
  status: "running" | "completed" | "cancelled" | "failed";
  total: number;
  completed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  currentChatName: string;
  currentStage: "idle" | "fetching" | "distilling";
  startedAt: string;
  finishedAt: string | null;
  message: string;
  items: ProfileDistillItemResult[];
}

export interface MemoryStats {
  totalMemories: number;
  openCommitments: number;
  doneCommitments: number;
  totalContacts: number;
  distilledContacts?: number;
  pinnedContacts?: number;
  totalSamples: number;
  totalProjects: number;
  todayMemories: number;
  todaySamples: number;
  lastRecapDate: string | null;
}

export interface LocalProjectRecord {
  id: number;
  name: string;
  rootPath: string;
  /** Only attached to a matched candidate for the current question. Never persisted on the project. */
  lookupRule?: { keyword: string; directory: string };
  description: string;
  techStack: string[];
  gitBranch: string;
  aliases: string[];
  boundChats: string[];
  fileCount: number;
  lastIndexedAt: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFileEntry {
  id: number;
  projectId: number;
  relPath: string;
  ext: string;
  headings: string[];
  sizeBytes: number;
  mtimeMs: number;
}

export interface ProjectMatchHit {
  project: LocalProjectRecord;
  score: number;
  reason: string;
  matchedFiles: Array<{
    relPath: string;
    absPath: string;
    matchedSymbols: string[];
  }>;
}

export interface ProjectCodeSearchHit {
  projectId: number;
  projectName: string;
  rootPath: string;
  relPath: string;
  absPath: string;
  line: number;
  preview: string;
  matchType: "content" | "file";
}

export type ProjectInvestigationEngine = "auto" | "openai_tools" | "codex_cli" | "agy_cli";

export interface ProjectInvestigationStep {
  tool: string;
  argsSummary: string;
  resultSummary: string;
}

export interface ProjectInvestigationLocation {
  project: string;
  relPath: string;
  absPath: string;
  line: number;
  reason: string;
}

export interface ProjectInvestigationResult {
  ok: boolean;
  engineUsed: string;
  projectsInspected: Array<{ id: number; name: string; rootPath: string }>;
  hasClearAnswer?: boolean;
  /** An unfinished read-only lookup within the candidate projects, never a question for the recipient. */
  nextLookup?: string;
  summary: string;
  analysis: string;
  locations: ProjectInvestigationLocation[];
  suggestedReply: string;
  steps: ProjectInvestigationStep[];
  durationMs: number;
  error?: string;
}

export interface FeishuCalendarEventItem {
  eventId: string;
  summary: string;
  startMs: number;
  endMs: number;
  isAllDay: boolean;
  location: string;
  status: string;
}

export interface NetworkProbeSuggestion {
  kind: NetworkProbeKind;
  target: string;
  label: string;
}

export interface NetworkProbeResult {
  ok: boolean;
  kind: NetworkProbeKind;
  target: string;
  summary: string;
  detail: string;
  durationMs: number;
  error?: string;
}

export interface MorningBriefingPayload {
  matters?: import("./workbench.js").Workbench["matters"];
  helpedIds?: number[];
  priorities?: import("./workbench.js").DailyPriorities;
  dateLabel: string;
  weekdayLabel: string;
  pendingDrafts: number;
  openCommitments: MemoryRecord[];
  todayEvents: FeishuCalendarEventItem[];
  calendarConnected: boolean;
}

export interface MemoryRecapPayload {
  totalOpenCommitments?: number;
  helpedIds?: number[];
  valueReport?: import("./valueReport.js").ValueReport;
  dateLabel: string;
  todaySentReplies: number;
  todayDraftsCreated: number;
  pendingDrafts: number;
  todayMemoriesAdded: number;
  todaySamplesLearned: number;
  openCommitments: MemoryRecord[];
  recentContacts: ContactProfileRecord[];
}

export interface AiCommandChangedFile {
  status: string;
  relPath: string;
  wasPreExistingDirty?: boolean;
}

export interface AiActionPlanChange {
  item: string;
  before?: string;
  after: string;
  reason?: string;
}

export interface AiActionPlan {
  title: string;
  targetSummary: string;
  riskLevel: AiActionRiskLevel;
  toolHint: string;
  changes: AiActionPlanChange[];
  executionSteps: string[];
  warnings: string[];
}

export interface AiCommandRecord {
  id: number;
  feishuMessageId: string;
  sourceChannel: AiCommandSourceChannel;
  chatId: string;
  chatName: string;
  chatType: CopilotChatType;
  isBotDm: boolean;
  parentMessageId: string;
  linkedDraftId: number;
  linkedChatId: string;
  linkedChatName: string;
  linkedChatType: CopilotChatType;
  linkedSenderName: string;
  rawText: string;
  instruction: string;
  taskMode: AiCommandTaskMode;
  engine: AiCommandEngine;
  commitMode: AiCommandCommitMode;
  directCommitRequested: boolean;
  projectId: number;
  projectName: string;
  projectRootPath: string;
  vcsType: AiCommandVcsType;
  vcsBranch: string;
  status: AiCommandStatus;
  summary: string;
  analysis: string;
  verification: string;
  commitMessage: string;
  suggestedChatReply: string;
  changedFiles: AiCommandChangedFile[];
  diffPreview: string;
  actionPlan: AiActionPlan | null;
  actionExecuted: boolean;
  actionUserNote: string;
  actionExecutionResult: string;
  agentSessionId: string;
  turnCount: number;
  progressLog: string;
  commitHash: string;
  pushed: boolean;
  replySent: boolean;
  /** The web composer was filled. Delivery has not been confirmed by Feishu. */
  replyFilled: boolean;
  cardMessageId: string;
  errorMessage: string;
  durationMs: number;
  createdAt: string;
  updatedAt: string;
}

export interface AiCommandCounts {
  total: number;
  todayCompleted?: number;
  running: number;
  awaitingConfirm: number;
  committed: number;
  completed: number;
  failed: number;
  cancelled: number;
  reverted: number;
}

export interface CyberStarBackupPayload {
  schemaVersion: 1;
  exportedAt: string;
  appVersion: string;
  includesSecrets: false;
  config: Omit<AppConfig, "feishu" | "ai"> & {
    feishu: Omit<FeishuConfig, "appSecret"> & { appSecret: "" };
    ai: Omit<AIConfig, "apiKey"> & { apiKey: "" };
  };
  memories: Array<Omit<MemoryRecord, "id">>;
  matters?: import("./backup.js").MatterBackup[];
  contactProfiles: Array<Omit<ContactProfileRecord, "id">>;
  replySamples: Array<Omit<ReplySampleRecord, "id">>;
}

export interface BackupRestoreResult {
  ok: boolean;
  mode: "merge" | "replace";
  importedMemories: number;
  importedMatters?: number;
  importedContacts: number;
  importedSamples: number;
  configUpdated: boolean;
  preservedConnections?: Array<"feishu" | "ai">;
}

export interface ResolvedLinkSummary {
  url: string;
  normalizedUrl: string;
  title: string;
  sourceType: string;
  summary: string;
  keyPoints: string[];
  actionItems: string[];
  toolUsed: string;
  engine: "codex_cli" | "agy_cli" | "web" | "cache";
  cached: boolean;
  ok: boolean;
  error?: string;
  resolvedAt: string;
}

export type DraftRefineMode = "auto" | "investigate" | "resolve_links" | "net_probe" | "rewrite";

export interface DraftRefineResult {
  draft: CopilotDraftRecord;
  action: Exclude<DraftRefineMode, "auto">;
  summaryNote: string;
  projectsInspected?: string[];
  error?: string;
}

export interface MeegoProposalEvidence {
  kind: "code" | "vcs" | "doc" | "comment" | "field";
  summary: string;
  ref?: string;
}

export interface MeegoProposalRecord {
  id: number;
  projectKey: string;
  projectName: string;
  projectSimpleName: string;
  workItemId: string;
  workItemType: string;
  workItemTypeName: string;
  workItemName: string;
  workItemStatus: string;
  workItemUrl: string;
  relation: MeegoRelation;
  nodeNames: string[];
  priority: string;
  sourceFingerprint: string;
  confidence: MeegoConfidence;
  hasClearConclusion: boolean;
  riskFlags: string[];
  summary: string;
  analysis: string;
  evidences: MeegoProposalEvidence[];
  suggestedComment: string;
  editedComment: string;
  status: MeegoProposalStatus;
  cardMessageId: string;
  publishedCommentId: string;
  publishedAt: string | null;
  notifiedAt: string | null;
  engineUsed: string;
  durationMs: number;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface MeegoProposalCounts {
  total: number;
  pending: number;
  published: number;
  dismissed: number;
  skipped: number;
  failed: number;
}

export interface MeegoStatusResponse {
  plugin: PluginInfo | null;
  authChecked: boolean;
  cliAvailable: boolean;
  authenticated: boolean;
  authMessage: string;
  endpoint: string;
  userName: string;
  userKey: string;
  inScheduleWindow: boolean;
  systemIdleMinutes: number | null;
  running: boolean;
  lastRunAt: string | null;
  lastRunSummary: string;
  todayAnalyzed: number;
  counts: MeegoProposalCounts;
}

export interface MeegoScanRunResult {
  ok: boolean;
  dryRun: boolean;
  scannedAssigned: number;
  scannedWatched: number;
  candidatesTotal: number;
  inspectedCount: number;
  analyzedCount: number;
  deepInvestigatedCount: number;
  proposalsCreated: number;
  skippedCount: number;
  notifiedCount: number;
  stoppedReason?: string;
  proposals: MeegoProposalRecord[];
  message: string;
  error?: string;
}
