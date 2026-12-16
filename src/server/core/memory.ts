import type {
  ContactProfileRecord,
  CopilotChatType,
  CopilotDraftRecord,
  FeishuCalendarEventItem,
  MemoryCategory,
  MemoryRecapPayload,
  MemoryRecord,
  MorningBriefingPayload,
  ProjectMatchHit,
  Urgency,
} from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import type { Storage } from "../storage.js";
import type { AITriageClient } from "./ai.js";
import type { EventBus } from "./bus.js";
import { formatWeekdayZh } from "./calendarHelper.js";
import { FeishuClient } from "./feishu.js";
import type { LocalProjectIndex } from "./projectIndex.js";

const LAST_RECAP_DATE_KV = "memory_last_recap_date";
const LAST_MORNING_BRIEFING_DATE_KV = "memory_last_morning_briefing_date";

const COMMITMENT_PATTERNS = [
  /(明天|明早|明晚|今晚|今天|下午|上午|晚上|下班前|稍后|晚点|待会|马上|本周|下周|周[一二三四五六日天]|月底前|月底|下个月)/,
  /(发[你您]|给[你您]|回[你您]|回复[你您]|发群里|发出来|确认|核对|同步|跟进|安排|提交|搞定|处理|看一下|看下|评审|上线|合并|排查|修复)/,
];

const DUE_TIME_REGEX =
  /(明天上午\s*\d{1,2}\s*点半?前?|明天下午\s*\d{1,2}\s*点半?前?|明早\s*\d{1,2}\s*点半?前?|今天\s*\d{1,2}\s*点半?前?|今晚\s*\d{1,2}\s*点半?前?|下午\s*\d{1,2}\s*点半?前?|上午\s*\d{1,2}\s*点半?前?|下班前|今晚前?|明早|明天|后天|本周[一二三四五六日天]前?|下周[一二三四五六日天]前?|周[一二三四五六日天]前?|稍后|晚点)/;

function localDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localTimeHHMM(d = new Date()): string {
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Extract compact CJK & English keywords from a message for memory recall.
 */
export function extractSearchKeywords(text: string): string[] {
  const clean = text.replace(/[@#\[\]()（）【】「」：:，,。！？!?\n\r\t]+/g, " ").trim();
  if (!clean) return [];
  const words = new Set<string>();

  // English / alphanumeric terms (2+ chars)
  for (const m of clean.match(/[a-zA-Z0-9_-]{2,}/g) ?? []) {
    words.add(m.toLowerCase());
  }

  // Chinese segments: include whole short chunks and 2-4 char slices for longer phrases
  for (const seg of clean.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    if (seg.length <= 6) {
      words.add(seg);
    } else {
      words.add(seg.slice(0, 4));
      for (let i = 0; i <= seg.length - 2 && words.size < 12; i += 2) {
        words.add(seg.slice(i, i + 2));
      }
    }
  }
  return Array.from(words).slice(0, 10);
}

/**
 * Lightweight heuristic commitment detector used when AI is disabled or fails.
 */
export function heuristicExtractCommitment(input: {
  direction: "sent" | "incoming";
  contactName: string;
  originalText: string;
  replyText?: string;
}): { title: string; content: string; dueText: string; importance: Urgency; tags: string[] } | null {
  const target = (input.direction === "sent" ? input.replyText : input.originalText) ?? "";
  const clean = target.replace(/\s+/g, " ").trim();
  if (clean.length < 4) return null;

  const hasTime = COMMITMENT_PATTERNS[0].test(clean);
  const hasAction = COMMITMENT_PATTERNS[1].test(clean);
  if (!hasAction) return null;
  if (input.direction === "incoming" && !hasTime && !/[?？请帮忙麻烦确认上线]/.test(clean)) {
    return null;
  }

  const dueMatch = clean.match(DUE_TIME_REGEX);
  const dueText = dueMatch?.[1] ?? "";
  const who = input.contactName || "对方";
  const prefix = input.direction === "sent" ? `承诺回复 ${who}：` : `${who} 请求跟进：`;
  const clipped = clean.length > 42 ? `${clean.slice(0, 42)}…` : clean;
  const tags: string[] = [];
  if (input.direction === "sent") tags.push("我的承诺");
  else tags.push("待办跟进");
  if (/评审|接口|上线|发布|故障|告警|修复/.test(clean)) tags.push("研发");

  return {
    title: `${prefix}${clipped}`,
    content:
      input.direction === "sent"
        ? `对方消息：${input.originalText.slice(0, 200)}\n我的回复：${clean.slice(0, 200)}`
        : `原消息：${clean.slice(0, 260)}`,
    dueText,
    importance: /紧急|马上|今晚|告警|故障|上线/.test(clean) ? "high" : "normal",
    tags,
  };
}

const MAX_MEMORY_PROMPT_CHARS = 2_800;

function isReactionOnlyDraft(draft: CopilotDraftRecord): boolean {
  return (
    Boolean(draft.reactionSent?.trim()) ||
    draft.replyMessageId.startsWith("reaction_") ||
    draft.replyMessageId.startsWith("sim_reaction_")
  );
}

export class MemoryCore {
  private readonly extractingKeys = new Set<string>();

  constructor(
    private readonly configManager: ConfigManager,
    private readonly storage: Storage,
    private readonly ai: AITriageClient,
    private readonly feishu: FeishuClient,
    private readonly bus: EventBus,
    private readonly projectIndex?: LocalProjectIndex,
  ) {}

  /**
   * Build personalized style + recalled memory + linked local project prompt block for Feishu Copilot drafting.
   */
  buildDraftMemoryContext(input: {
    chatId?: string;
    chatName: string;
    chatType: CopilotChatType;
    senderName: string;
    messageText: string;
  }): {
    promptBlock: string;
    usedSamples: number;
    usedMemories: number;
    contactProfile: ContactProfileRecord | null;
    matchedProjects: ProjectMatchHit[];
    projectHint: string;
  } {
    const cfg = this.configManager.config.memory;
    if (!cfg.enabled) {
      return {
        promptBlock: "",
        usedSamples: 0,
        usedMemories: 0,
        contactProfile: null,
        matchedProjects: [],
        projectHint: "",
      };
    }

    const contactKey =
      input.chatType === "group"
        ? input.chatName || input.senderName
        : input.senderName || input.chatName;

    const profile = cfg.injectIntoDrafts
      ? this.storage.findContactProfile({
          chatId: input.chatId,
          contactName: contactKey,
        })
      : null;

    const samples = cfg.injectIntoDrafts
      ? this.storage.findReplySamplesForContext({
          chatId: input.chatId,
          contactName: contactKey,
          chatType: input.chatType,
          limit: cfg.maxStyleSamples,
        })
      : [];

    const keywords = extractSearchKeywords(input.messageText);
    const memories = cfg.injectIntoDrafts
      ? this.storage.recallMemoriesForContext({
          chatId: input.chatId,
          contactName: input.senderName || contactKey,
          chatName: input.chatName,
          keywords,
          limit: cfg.maxRecalledMemories,
        })
      : [];

    const matchedProjects =
      cfg.injectProjectsIntoDrafts && this.projectIndex
        ? this.projectIndex.matchProjectsForMessage({
            chatName: input.chatName,
            senderName: input.senderName,
            messageText: input.messageText,
            limit: 2,
          })
        : [];

    const sections: string[] = [];

    if (profile && (profile.relationship || profile.tonePreference || profile.notes)) {
      const parts: string[] = [];
      if (profile.relationship) parts.push(`关系/角色：${profile.relationship.slice(0, 120)}`);
      if (profile.tonePreference) parts.push(`偏好语气：${profile.tonePreference.slice(0, 160)}`);
      if (profile.notes) parts.push(`备注：${profile.notes.slice(0, 240)}`);
      sections.push(`【联系人画像（${profile.contactName.slice(0, 60)}）】\n${parts.join("；")}`);
    }

    if (samples.length > 0) {
      const lines = samples.map((s, idx) => {
        const incoming = s.incomingText.replace(/\s+/g, " ").slice(0, 70);
        const reply = s.finalReply.replace(/\s+/g, " ").slice(0, 90);
        return `${idx + 1}. 收到「${incoming}」→ 我真实回复：「${reply}」`;
      });
      sections.push(
        `【我平时的真实回复风格样本（请自然模仿我的口吻、措辞习惯和简洁程度）】\n${lines.join("\n")}`,
      );
    }

    if (memories.length > 0) {
      const catLabel: Record<MemoryCategory, string> = {
        commitment: "待办/承诺",
        fact: "事实记忆",
        preference: "个人偏好",
        contact_note: "人物备忘",
      };
      const lines = memories.map((m) => {
        const statusTag = m.category === "commitment" && m.status === "open" ? "未闭环" : "";
        const due = m.dueText ? `（截止：${m.dueText.slice(0, 32)}）` : "";
        const tag = statusTag ? `${catLabel[m.category]}·${statusTag}` : catLabel[m.category];
        const titleClean = m.title.trim().slice(0, 80);
        const contentClean = m.content.replace(/\s+/g, " ").trim();
        const detail =
          contentClean && contentClean !== titleClean
            ? ` — ${contentClean.slice(0, 100)}`
            : "";
        return `- [${tag}] ${titleClean}${due}${detail}`;
      });
      sections.push(`【召回的相关个人记忆】\n${lines.join("\n")}`);
    }

    let projectHint = "";
    if (matchedProjects.length > 0) {
      const projLines = matchedProjects.map((hit) => {
        const branch = hit.project.gitBranch ? `（分支 ${hit.project.gitBranch}）` : "";
        const desc = hit.project.description ? `：${hit.project.description.slice(0, 120)}` : "";
        const filesStr =
          hit.matchedFiles.length > 0
            ? `\n  疑似相关文件：${hit.matchedFiles
                .map((f) =>
                  f.matchedSymbols.length > 0
                    ? `${f.relPath}（${f.matchedSymbols.join(", ")}）`
                    : f.relPath,
                )
                .join("、")}`
            : "";
        return `- 工程 ${hit.project.name}${branch}${desc}${filesStr}`;
      });
      sections.push(
        `【可能关联的本地工程（仅提供路径与模块参考，不含源码）】\n${projLines.join("\n")}`,
      );

      const primary = matchedProjects[0];
      const topFiles = primary.matchedFiles.slice(0, 2).map((f) => f.relPath);
      projectHint =
        topFiles.length > 0
          ? `📁 关联工程：${primary.project.name}（${topFiles.join("、")}）`
          : `📁 关联工程：${primary.project.name}`;
    }

    const rawPromptBlock = sections.join("\n\n");
    const promptBlock =
      rawPromptBlock.length > MAX_MEMORY_PROMPT_CHARS
        ? `${rawPromptBlock.slice(0, MAX_MEMORY_PROMPT_CHARS)}…`
        : rawPromptBlock;

    return {
      promptBlock,
      usedSamples: samples.length,
      usedMemories: memories.length,
      contactProfile: profile,
      matchedProjects,
      projectHint,
    };
  }

  /**
   * Learn real user voice & extract commitments after a Feishu draft is actually sent.
   */
  async onReplySent(
    draft: CopilotDraftRecord,
    opts: { allowSimulated?: boolean } = {},
  ): Promise<{ learnedSample: boolean; extractedMemories: MemoryRecord[] }> {
    const cfg = this.configManager.config.memory;
    if (!cfg.enabled) return { learnedSample: false, extractedMemories: [] };
    if (!opts.allowSimulated && draft.feishuMessageId.startsWith("sim_")) {
      return { learnedSample: false, extractedMemories: [] };
    }
    // Never learn unsent AI suggestions from emoji-reaction-only replies as real voice samples
    if (isReactionOnlyDraft(draft)) {
      return { learnedSample: false, extractedMemories: [] };
    }

    const finalReply = (draft.editedReply || draft.suggestedReply).trim();
    if (!finalReply) return { learnedSample: false, extractedMemories: [] };

    const contactKey =
      draft.chatType === "group"
        ? draft.chatName || draft.senderName || "群聊"
        : draft.senderName || draft.chatName || "联系人";

    let learnedSample = false;
    if (cfg.learnFromReplies && !this.storage.hasReplySampleByDraftId(draft.id)) {
      const wasEdited =
        Boolean(draft.editedReply.trim()) &&
        draft.editedReply.trim() !== draft.suggestedReply.trim();
      this.storage.insertReplySample({
        chatId: draft.chatId,
        chatName: draft.chatName,
        chatType: draft.chatType,
        contactName: contactKey,
        incomingText: draft.originalText,
        aiDraft: draft.suggestedReply,
        finalReply,
        wasEdited,
        draftId: draft.id,
      });
      this.storage.upsertContactProfile({
        chatId: draft.chatId,
        contactName: contactKey,
        chatType: draft.chatType,
        incrementSamples: 1,
        lastInteractionAt: draft.updatedAt || new Date().toISOString(),
      });
      learnedSample = true;
      this.bus.emit({
        type: "memory",
        data: { event: "sample_learned", draftId: draft.id, contactName: contactKey },
      });
    }

    const extractedMemories: MemoryRecord[] = [];
    if (cfg.autoExtractCommitments) {
      const created = await this.extractAndStoreFromDraft(draft, "sent", finalReply);
      extractedMemories.push(...created);
    }

    return { learnedSample, extractedMemories };
  }

  /**
   * Capture commitments / asks from high-priority incoming Feishu messages.
   */
  async onIncomingImportantDraft(
    draft: CopilotDraftRecord,
    opts: { allowSimulated?: boolean } = {},
  ): Promise<MemoryRecord[]> {
    const cfg = this.configManager.config.memory;
    if (!cfg.enabled || !cfg.autoExtractCommitments) return [];
    if (!opts.allowSimulated && draft.feishuMessageId.startsWith("sim_")) return [];
    if (draft.urgency !== "high") return [];

    return this.extractAndStoreFromDraft(draft, "incoming");
  }

  private async extractAndStoreFromDraft(
    draft: CopilotDraftRecord,
    direction: "sent" | "incoming",
    finalReply?: string,
  ): Promise<MemoryRecord[]> {
    const baseRef = `${direction}:${draft.id}`;
    if (
      this.extractingKeys.has(baseRef) ||
      this.storage.hasMemoryBySourceRefPrefix(`${baseRef}:`)
    ) {
      return [];
    }
    // Avoid duplicating commitments already extracted for the same draft on incoming scan
    if (direction === "sent" && this.storage.hasMemoryBySourceRefPrefix(`incoming:${draft.id}:`)) {
      return [];
    }

    this.extractingKeys.add(baseRef);
    try {
      const contactName =
        draft.senderName || draft.chatName || (draft.chatType === "group" ? "群成员" : "联系人");

      let items: Array<{
        category: MemoryCategory;
        title: string;
        content: string;
        dueText: string;
        importance: Urgency;
        tags: string[];
      }> = [];

      const runHeuristic = () => {
        const h = heuristicExtractCommitment({
          direction,
          contactName,
          originalText: draft.originalText,
          replyText: finalReply,
        });
        return h ? [{ category: "commitment" as MemoryCategory, ...h }] : [];
      };

      if (this.ai.isReady()) {
        try {
          items = await this.ai.extractMemoriesFromConversation({
            chatName: draft.chatName,
            chatType: draft.chatType,
            contactName,
            incomingText: draft.originalText,
            userReply: finalReply,
          });
        } catch {
          // Fall back to deterministic heuristic extraction when AI call fails
          items = runHeuristic();
        }
      } else {
        items = runHeuristic();
      }

      const saved: MemoryRecord[] = [];
      items.slice(0, 3).forEach((item, idx) => {
        const sourceRef = `${baseRef}:${idx}`;
        if (this.storage.hasMemoryBySourceRef(sourceRef)) return;
        if (!item.title.trim()) return;
        const rec = this.storage.insertMemory({
          category: item.category,
          title: item.title,
          content: item.content,
          contactName,
          chatId: draft.chatId,
          chatName: draft.chatName,
          sourceType: direction === "sent" ? "copilot_sent" : "copilot_incoming",
          sourceRef,
          dueText: item.dueText,
          status: "open",
          importance: item.importance,
          tags: item.tags,
        });
        saved.push(rec);
      });

      if (saved.length > 0) {
        this.bus.emit({
          type: "memory",
          data: { event: "memory_extracted", count: saved.length, draftId: draft.id },
        });
      }
      return saved;
    } finally {
      this.extractingKeys.delete(baseRef);
    }
  }

  /**
   * Backfill reply_samples and contact_profiles from already-sent real Feishu drafts.
   */
  bootstrapFromSentDrafts(): { importedSamples: number; updatedContacts: number } {
    const sentDrafts = this.storage.listCopilotDrafts({ status: "sent", limit: 200 });
    let importedSamples = 0;
    const touchedContacts = new Set<string>();

    for (const d of sentDrafts) {
      if (d.feishuMessageId.startsWith("sim_")) continue;
      if (isReactionOnlyDraft(d)) continue;
      if (this.storage.hasReplySampleByDraftId(d.id)) continue;
      const finalReply = (d.editedReply || d.suggestedReply).trim();
      if (!finalReply) continue;

      const contactKey =
        d.chatType === "group"
          ? d.chatName || d.senderName || "群聊"
          : d.senderName || d.chatName || "联系人";

      this.storage.insertReplySample({
        chatId: d.chatId,
        chatName: d.chatName,
        chatType: d.chatType,
        contactName: contactKey,
        incomingText: d.originalText,
        aiDraft: d.suggestedReply,
        finalReply,
        wasEdited:
          Boolean(d.editedReply.trim()) && d.editedReply.trim() !== d.suggestedReply.trim(),
        draftId: d.id,
        createdAt: d.updatedAt || d.createdAt,
      });
      this.storage.upsertContactProfile({
        chatId: d.chatId,
        contactName: contactKey,
        chatType: d.chatType,
        incrementSamples: 1,
        lastInteractionAt: d.updatedAt || d.createdAt,
      });
      importedSamples += 1;
      touchedContacts.add(`${d.chatId}:${contactKey}`);
    }

    if (importedSamples > 0) {
      this.bus.emit({
        type: "memory",
        data: { event: "memory_bootstrapped", importedSamples },
      });
    }

    return { importedSamples, updatedContacts: touchedContacts.size };
  }

  buildDailyRecap(now = new Date()): MemoryRecapPayload {
    const activity = this.storage.getTodayCopilotActivity();
    const stats = this.storage.getMemoryStats();
    const openCommitments = this.storage.listMemories({
      category: "commitment",
      status: "open",
      limit: 12,
      orderByImportance: true,
    });
    const recentContacts = this.storage.listContactProfiles({ limit: 6 });

    return {
      dateLabel: localDateKey(now),
      todaySentReplies: activity.sentToday,
      todayDraftsCreated: activity.draftsToday,
      pendingDrafts: activity.pendingTotal,
      todayMemoriesAdded: stats.todayMemories,
      todaySamplesLearned: stats.todaySamples,
      openCommitments,
      recentContacts,
    };
  }

  async sendDailyRecap(opts: { dryRun?: boolean } = {}): Promise<{
    ok: boolean;
    recap: MemoryRecapPayload;
    cardMessageId: string;
    message: string;
  }> {
    const recap = this.buildDailyRecap();
    const { host, port } = this.configManager.config.server;
    const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const card = FeishuClient.buildMemoryRecapCard(recap, {
      consoleUrl: `http://${safeHost}:${port}`,
    });

    let cardMessageId = "";
    if (!opts.dryRun && this.feishu.canSend()) {
      cardMessageId = await this.feishu.sendCard(card);
      this.storage.setKv(LAST_RECAP_DATE_KV, recap.dateLabel);
      this.bus.emit({
        type: "memory",
        data: { event: "daily_recap_sent", date: recap.dateLabel, cardMessageId },
      });
    }

    return {
      ok: true,
      recap,
      cardMessageId,
      message: opts.dryRun
        ? `已生成 ${recap.dateLabel} 星图复盘预览（未闭环待办 ${recap.openCommitments.length} 条）`
        : cardMessageId
          ? `已将 ${recap.dateLabel} 今日星图复盘卡片推送到飞书`
          : "飞书发送通道未就绪，仅生成了本地复盘数据",
    };
  }

  async maybeRunScheduledDailyRecap(now = new Date()): Promise<boolean> {
    const cfg = this.configManager.config.memory;
    if (!cfg.enabled || !cfg.dailyRecapEnabled) return false;
    if (!this.feishu.canSend()) return false;

    const today = localDateKey(now);
    const lastSent = this.storage.getKv<string>(LAST_RECAP_DATE_KV, null);
    if (lastSent === today) return false;

    const targetHHMM = /^([01]\d|2[0-3]):[0-5]\d$/.test(cfg.dailyRecapTime.trim())
      ? cfg.dailyRecapTime.trim()
      : "18:30";
    if (localTimeHHMM(now) < targetHHMM) return false;

    await this.sendDailyRecap({ dryRun: false });
    return true;
  }

  markCommitmentDone(id: number): MemoryRecord | null {
    const updated = this.storage.updateMemory(id, { status: "done" });
    if (updated) {
      this.bus.emit({
        type: "memory",
        data: { event: "memory_updated", id: updated.id, status: "done" },
      });
    }
    return updated;
  }

  snoozeCommitmentToTomorrow(id: number, now = new Date()): MemoryRecord | null {
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 30, 0, 0);
    const mm = String(tomorrow.getMonth() + 1).padStart(2, "0");
    const dd = String(tomorrow.getDate()).padStart(2, "0");
    const updated = this.storage.updateMemory(id, {
      status: "open",
      dueText: `明天（${mm}/${dd}，已顺延）`,
    });
    if (updated) {
      this.bus.emit({
        type: "memory",
        data: { event: "memory_snoozed", id: updated.id, dueText: updated.dueText },
      });
    }
    return updated;
  }

  buildMorningBriefing(
    opts: {
      now?: Date;
      todayEvents?: FeishuCalendarEventItem[];
      calendarConnected?: boolean;
    } = {},
  ): MorningBriefingPayload {
    const now = opts.now ?? new Date();
    const activity = this.storage.getTodayCopilotActivity();
    const openCommitments = this.storage.listMemories({
      category: "commitment",
      status: "open",
      limit: 12,
      orderByImportance: true,
    });
    return {
      dateLabel: localDateKey(now),
      weekdayLabel: formatWeekdayZh(now),
      pendingDrafts: activity.pendingTotal,
      openCommitments,
      todayEvents: opts.todayEvents ?? [],
      calendarConnected: Boolean(opts.calendarConnected),
    };
  }

  async sendMorningBriefing(
    opts: {
      dryRun?: boolean;
      todayEvents?: FeishuCalendarEventItem[];
      calendarConnected?: boolean;
      now?: Date;
    } = {},
  ): Promise<{
    ok: boolean;
    briefing: MorningBriefingPayload;
    cardMessageId: string;
    message: string;
  }> {
    const briefing = this.buildMorningBriefing({
      now: opts.now,
      todayEvents: opts.todayEvents,
      calendarConnected: opts.calendarConnected,
    });
    const { host, port } = this.configManager.config.server;
    const safeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const card = FeishuClient.buildMorningBriefingCard(briefing, {
      consoleUrl: `http://${safeHost}:${port}`,
    });

    let cardMessageId = "";
    if (!opts.dryRun && this.feishu.canSend()) {
      cardMessageId = await this.feishu.sendCard(card);
      this.storage.setKv(LAST_MORNING_BRIEFING_DATE_KV, briefing.dateLabel);
      this.bus.emit({
        type: "memory",
        data: { event: "morning_briefing_sent", date: briefing.dateLabel, cardMessageId },
      });
    }

    return {
      ok: true,
      briefing,
      cardMessageId,
      message: opts.dryRun
        ? `已生成 ${briefing.dateLabel} 晨报预览（待办 ${briefing.openCommitments.length} 项）`
        : cardMessageId
          ? `已将 ${briefing.dateLabel} 今日待办晨报卡片推送到飞书`
          : "飞书发送通道未就绪，仅生成了本地晨报数据",
    };
  }

  async maybeRunScheduledMorningBriefing(
    opts: {
      now?: Date;
      loadTodayEvents?: () => Promise<{ events: FeishuCalendarEventItem[]; connected: boolean }>;
    } = {},
  ): Promise<boolean> {
    const now = opts.now ?? new Date();
    const cfg = this.configManager.config.memory;
    if (!cfg.enabled || !cfg.morningBriefingEnabled) return false;
    if (!this.feishu.canSend()) return false;

    const today = localDateKey(now);
    const lastSent = this.storage.getKv<string>(LAST_MORNING_BRIEFING_DATE_KV, null);
    if (lastSent === today) return false;

    const targetHHMM = /^([01]\d|2[0-3]):[0-5]\d$/.test(cfg.morningBriefingTime.trim())
      ? cfg.morningBriefingTime.trim()
      : "09:30";
    if (localTimeHHMM(now) < targetHHMM) return false;

    const cal = opts.loadTodayEvents
      ? await opts.loadTodayEvents().catch(() => ({ events: [], connected: false }))
      : { events: [], connected: false };
    await this.sendMorningBriefing({
      dryRun: false,
      now,
      todayEvents: cal.events,
      calendarConnected: cal.connected,
    });
    return true;
  }
}
