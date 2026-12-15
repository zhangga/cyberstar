import { z } from "zod";

export const ReceiveIdTypeSchema = z.enum(["open_id", "chat_id", "user_id", "email"]);
export const FeishuDomainSchema = z.enum(["feishu", "lark"]);
export const UrgencySchema = z.enum(["high", "normal", "low"]);
export const EventStatusSchema = z.enum(["forwarded", "filtered", "failed", "dry_run"]);
export const PluginStateSchema = z.enum(["running", "stopped", "standby", "error", "planned"]);
export const PluginMaturitySchema = z.enum(["active", "planned"]);

export const DEFAULT_AI_SYSTEM_PROMPT =
  "你是用户的个人消息过滤副驾。用户希望在工作时不错过重要的微信消息，同时避免被无意义的闲聊、广告或群水消息打扰。\n" +
  "请根据发送人与消息内容判断是否需要立刻提醒用户，并严格返回 JSON 对象（不要包含 Markdown 代码块）：\n" +
  '{"should_notify": true/false, "urgency": "high"|"normal"|"low", "summary": "不超过40字的中文要点概括", "reason": "一句话说明判断依据"}';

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
  enabled: z.boolean().default(false),
  baseUrl: z.string().default("https://api.openai.com/v1"),
  apiKey: z.string().default(""),
  model: z.string().default("gpt-4o-mini"),
  timeoutSeconds: z.number().min(2).max(120).default(15),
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

export const FeishuCopilotConfigSchema = z.object({
  enabled: z.boolean().default(false),
  pollIntervalSeconds: z.number().min(5).max(300).default(20),
  excludeMuted: z.boolean().default(true),
  draftConfirmationRequired: z.boolean().default(true),
});

export const AttendanceGuardConfigSchema = z.object({
  enabled: z.boolean().default(false),
  clockInCheckTime: z.string().default("10:05"),
  clockOutCheckTime: z.string().default("18:30"),
  workdaysOnly: z.boolean().default(true),
});

export const AppConfigSchema = z.object({
  server: ServerConfigSchema.default({}),
  feishu: FeishuConfigSchema.default({}),
  ai: AIConfigSchema.default({}),
  filters: FilterConfigSchema.default({}),
  macWechat: MacWeChatConfigSchema.default({}),
  feishuCopilot: FeishuCopilotConfigSchema.default({}),
  attendanceGuard: AttendanceGuardConfigSchema.default({}),
});

export type ReceiveIdType = z.infer<typeof ReceiveIdTypeSchema>;
export type FeishuDomain = z.infer<typeof FeishuDomainSchema>;
export type Urgency = z.infer<typeof UrgencySchema>;
export type EventStatus = z.infer<typeof EventStatusSchema>;
export type PluginState = z.infer<typeof PluginStateSchema>;
export type PluginMaturity = z.infer<typeof PluginMaturitySchema>;

export type ServerConfig = z.infer<typeof ServerConfigSchema>;
export type FeishuConfig = z.infer<typeof FeishuConfigSchema>;
export type AIConfig = z.infer<typeof AIConfigSchema>;
export type FilterConfig = z.infer<typeof FilterConfigSchema>;
export type MacWeChatConfig = z.infer<typeof MacWeChatConfigSchema>;
export type FeishuCopilotConfig = z.infer<typeof FeishuCopilotConfigSchema>;
export type AttendanceGuardConfig = z.infer<typeof AttendanceGuardConfigSchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;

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
  version: string;
  platform: string;
  hostname: string;
  dataDir: string;
  feishuConfigured: boolean;
  feishuCanSend: boolean;
  aiReady: boolean;
  stats: EventStats;
  plugins: PluginInfo[];
  macDiagnostics: MacDiagnostics;
}
