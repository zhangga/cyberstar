import { z } from "zod";
import {
  AppConfigSchema, CopilotChatTypeSchema, MemoryCategorySchema, MemorySourceTypeSchema,
  MemoryStatusSchema, UrgencySchema, type AppConfig, type SafeAppConfig,
} from "./schemas.js";

// Older v1 exports may omit newer fields. Validate every supplied row before
// replacement so an invalid row cannot silently disappear during import.
const requiredText = z.string().trim().min(1);
const text = z.string().optional();
const count = z.number().int().nonnegative().optional();
const signal = z.enum(["progress", "blocked", "review"]);
const matterBackup = z.object({
  title: requiredText.min(2).max(120), goal: z.string().max(300), dueText: z.string(),
  keywords: z.array(requiredText.min(2).max(60)).min(1).max(8),
  commitmentIndexes: z.array(z.number().int().nonnegative()).max(20),
  status: z.enum(["active", "paused", "done"]), signal,
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
  events: z.array(z.object({
    source: z.enum(["message", "command", "proposal", "commitment", "manual", "system", "git"]),
    ref: z.string(), label: z.string(), text: z.string(), at: z.string().datetime(), chatId: text, signal,
  })).min(1).max(60),
});
export type MatterBackup = z.infer<typeof matterBackup>;
const contents = z.object({
  schemaVersion: z.literal(1),
  exportedAt: text,
  config: z.record(z.unknown()).optional(),
  matters: z.array(matterBackup).optional(),
  memories: z.array(z.object({
    title: requiredText, content: text, contactName: text, chatId: text, chatName: text,
    direction: z.enum(["mine", "theirs"]).optional(), counterpartyId: text,
    delivery: z.object({ messageId: requiredText, text: requiredText, at: z.string().datetime() }).optional(),
    category: MemoryCategorySchema.optional(), sourceType: MemorySourceTypeSchema.optional(),
    sourceRef: text, dueText: text, status: MemoryStatusSchema.optional(), importance: UrgencySchema.optional(),
    tags: z.array(z.string()).optional(), createdAt: text, updatedAt: text,
  })).optional(),
  contactProfiles: z.array(z.object({
    contactName: requiredText, chatId: text, openId: text, chatType: CopilotChatTypeSchema.optional(),
    relationship: text, tonePreference: text, notes: text, autoRelationship: text, autoTonePreference: text,
    autoSummary: text, profileMeta: z.object({
      topics: z.array(z.string()).default([]), jargon: z.array(z.string()).default([]),
      recentFocus: z.string().default(""), suggestedProjects: z.array(z.string()).default([]),
    }).passthrough().optional(),
    autoDistillEnabled: z.boolean().optional(), pinnedForDistill: z.boolean().optional(),
    lastDistilledAt: text, lastDistilledMsgTs: count, distillVersion: count, distillMessageCount: count,
    distillError: text, sampleCount: count, lastInteractionAt: text, updatedAt: text,
  })).optional(),
  replySamples: z.array(z.object({
    finalReply: requiredText, contactName: text, chatId: text, chatName: text,
    chatType: CopilotChatTypeSchema.optional(), incomingText: text, aiDraft: text,
    wasEdited: z.boolean().optional(), draftId: count, sourceMessageId: text, createdAt: text,
  })).optional(),
});

type BackupConfig = { [K in keyof AppConfig]?: Partial<AppConfig[K]> };
export type BackupInput = Omit<z.infer<typeof contents>, "config"> & { config?: BackupConfig };

export function parseBackup(raw: unknown, mode: "merge" | "replace", restoreConfig = true): BackupInput {
  if (mode !== "merge" && mode !== "replace") throw new Error("不支持的备份导入模式。");
  const parsed = contents.safeParse(raw);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join(".");
    throw new Error(`无法读取 CyberStar v1 备份${path ? "，请检查 " + path : ""}。`);
  }
  const backup = parsed.data;
  const lists = [backup.memories, backup.contactProfiles, backup.replySamples];
  if (mode === "replace" && !lists.every(Array.isArray)) {
    throw new Error("覆盖恢复需要完整的记忆、联系人画像和回复样本列表。缺少列表时请改用合并导入。");
  }
  if (!restoreConfig) delete backup.config;
  if (!backup.config && !lists.some(Array.isArray)) throw new Error("备份中没有可恢复的数据。");
  if (backup.config) {
    // Validate without injecting schema defaults into a partial legacy patch.
    const result = AppConfigSchema.safeParse(backup.config);
    if (!result.success) throw new Error(`备份配置无效，请检查 ${result.error.issues[0].path.join(".")}。`);
    backup.config = structuredClone(backup.config);
    const { ai, feishu } = backup.config as BackupConfig;
    if (ai) delete ai.apiKey;
    if (feishu) delete feishu.appSecret;
  }
  return backup;
}

export function sameAiOrigin(a: string, b: string) {
  if (a === b) return true;
  try {
    const url = new URL(a);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === new URL(b).origin;
  } catch { return false; }
}

// Never pair a local secret with another service, even after an app restart.
export function preservedConnections(saved: SafeAppConfig, patch?: BackupConfig): Array<"feishu" | "ai"> {
  const retained: Array<"feishu" | "ai"> = [];
  const { feishu, ai } = saved;
  if (feishu.hasAppSecret && patch?.feishu &&
    ((patch.feishu.appId ?? feishu.appId) !== feishu.appId || (patch.feishu.domain ?? feishu.domain) !== feishu.domain)) {
    retained.push("feishu");
  }
  if (ai.hasApiKey && patch?.ai?.baseUrl !== undefined && !sameAiOrigin(patch.ai.baseUrl, ai.baseUrl)) {
    retained.push("ai");
  }
  return retained;
}
