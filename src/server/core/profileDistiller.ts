import crypto from "node:crypto";
import {
  stripAiGeneratedTag,
  type ContactProfileRecord,
  type CopilotChatType,
  type ProfileDistillCandidateChat,
  type ProfileDistillConfidence,
  type ProfileDistillItemResult,
  type ProfileDistillJobView,
  type ProfileDistillMode,
  type ProfileDistillTargetInput,
} from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import type { Storage } from "../storage.js";
import type { AITriageClient } from "./ai.js";
import type { EventBus } from "./bus.js";
import type { FeishuUserClient, FeishuUserMessageItem } from "./feishuUser.js";
import type { LocalProjectIndex } from "./projectIndex.js";
import { suitableStyleText } from "./chatLearning.js";
import { parseAiCommandText } from "./aiCommandRunner.js";

const LAST_PROFILE_DISTILL_DATE_KV = "memory_last_profile_distill_date";
const LAST_PROFILE_DISTILL_SUMMARY_KV = "memory_last_profile_distill_summary";

const MAX_TRANSCRIPT_CHARS = 7_500;
const MAX_LINE_TEXT_CHARS = 220;
const MAX_BOT_SAMPLES = 3;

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

function formatShortTimestamp(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function hasDistilledProfileContent(profile: ContactProfileRecord | null | undefined): boolean {
  if (!profile) return false;
  return Boolean(
    profile.autoRelationship ||
      profile.autoTonePreference ||
      profile.autoSummary ||
      profile.profileMeta.topics.length > 0 ||
      profile.profileMeta.jargon.length > 0 ||
      (profile.profileMeta.keyMembers?.length ?? 0) > 0 ||
      profile.profileMeta.replyPolicyHint,
  );
}

export interface CleanedDistillMessage {
  messageId: string;
  senderId: string;
  senderName: string;
  isSelf: boolean;
  isBot: boolean;
  text: string;
  createdAtMs: number;
  parentId?: string;
  mentionedMe?: boolean;
}

export interface PreparedDistillCorpus {
  transcript: string;
  statsSummary: string;
  validCount: number;
  humanCount: number;
  humanOtherCount: number;
  selfCount: number;
  botCount: number;
  latestMessageTs: number;
  selectedCount: number;
  cleanedMessages: CleanedDistillMessage[];
}

/**
 * Clean, denoise, fold bot/alert spam, reuse cached image descriptions (zero vision calls),
 * strip /ai command triggers, and compress chronological chat messages into a bounded high-signal transcript.
 */
export function prepareChatMessagesForDistillation(
  messages: FeishuUserMessageItem[],
  opts: {
    chatType: CopilotChatType;
    selfOpenId?: string;
    selfName?: string;
    aiGeneratedTagText?: string;
    commandPrefix?: string;
    isCopilotReply?: (messageId: string, text: string, at: number) => boolean;
    lookupImageCache?: (imageKey: string) => string | null;
    maxChars?: number;
  },
): PreparedDistillCorpus {
  const maxChars = Math.max(1_500, Math.min(opts.maxChars ?? MAX_TRANSCRIPT_CHARS, 14_000));
  const selfOpenId = (opts.selfOpenId ?? "").trim();
  const cmdPrefix = (opts.commandPrefix ?? "/ai").trim().toLowerCase();

  const sorted = [...messages].sort((a, b) => a.createdAtMs - b.createdAtMs);
  const cleaned: CleanedDistillMessage[] = [];
  let latestMessageTs = 0;

  for (const m of sorted) {
    if (m.createdAtMs > latestMessageTs) latestMessageTs = m.createdAtMs;
    if (m.deleted || m.msgType === "system") continue;

    const isSelf = Boolean(selfOpenId && m.senderId === selfOpenId && m.senderType === "user");
    let text = stripAiGeneratedTag(m.text || "", opts.aiGeneratedTagText);
    if (isSelf && (text !== m.text.trim() || opts.isCopilotReply?.(m.messageId, m.text, m.createdAtMs) ||
        parseAiCommandText(text, cmdPrefix).matched || parseAiCommandText(text).matched)) continue;
    // Reuse already-cached image recognition descriptions for free (never trigger new vision calls)
    if (opts.lookupImageCache && m.images && m.images.length > 0 && text.includes("[图片]")) {
      const descs: string[] = [];
      for (const ref of m.images.slice(0, 2)) {
        const cached = opts.lookupImageCache(ref.imageKey);
        if (cached) descs.push(cached.slice(0, 120));
      }
      if (descs.length > 0) {
        text = text.replace("[图片]", `[图片:${descs.join(" / ")}]`);
      }
    }

    text = text.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
    if (!text) continue;
    // Skip pure placeholder noise that carries zero conversational signal
    if (/^(\[动画表情\]|\[语音\]|\[视频\]|\[位置\]|\[系统消息\])$/.test(text)) continue;

    const isBot = !isSelf && (m.senderType === "app" || m.senderType === "bot");
    const clippedText =
      text.length > MAX_LINE_TEXT_CHARS ? `${text.slice(0, MAX_LINE_TEXT_CHARS)}…` : text;

    cleaned.push({
      messageId: m.messageId,
      senderId: m.senderId,
      senderName: isSelf ? "我" : m.senderName.trim() || (isBot ? "机器人" : "对方"),
      isSelf,
      isBot,
      text: clippedText,
      createdAtMs: m.createdAtMs,
      ...(m.parentId ? { parentId: m.parentId } : {}),
      ...(m.mentionedMe ? { mentionedMe: true } : {}),
    });
  }

  const humanMessages = cleaned.filter((m) => !m.isBot);
  const botMessages = cleaned.filter((m) => m.isBot);
  const selfMessages = humanMessages.filter((m) => m.isSelf);
  const humanOtherMessages = humanMessages.filter((m) => !m.isSelf);

  // Fold bot/alert spam: keep up to 3 representative samples + folded summary line
  const keptBotIds = new Set<string>();
  const seenBotPrefix = new Set<string>();
  for (const bm of botMessages) {
    const prefix = bm.text.slice(0, 24);
    if (seenBotPrefix.has(prefix)) continue;
    seenBotPrefix.add(prefix);
    keptBotIds.add(bm.messageId);
    if (keptBotIds.size >= MAX_BOT_SAMPLES) break;
  }
  const omittedBotCount = Math.max(0, botMessages.length - keptBotIds.size);

  const candidates = cleaned.filter((m) => !m.isBot || keptBotIds.has(m.messageId));
  const formatLine = (m: CleanedDistillMessage): string => {
    const roleLabel = m.isSelf ? "我" : m.isBot ? `机器人:${m.senderName}` : m.senderName;
    return `[${formatShortTimestamp(m.createdAtMs)}] [${roleLabel}]: ${m.text}`;
  };

  // Prioritize context around user's own replies + most recent messages within maxChars budget
  const selectedIdx = new Set<number>();
  let usedChars = 0;

  const trySelect = (idx: number): boolean => {
    if (idx < 0 || idx >= candidates.length || selectedIdx.has(idx)) return false;
    const len = formatLine(candidates[idx]).length + 1;
    if (usedChars + len > maxChars && selectedIdx.size > 0) return false;
    selectedIdx.add(idx);
    usedChars += len;
    return true;
  };

  // 1) Self messages & surrounding ±2 context messages (from most recent backwards)
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (!candidates[i].isSelf) continue;
    const windowIndices = [i, i - 1, i + 1, i - 2, i + 2];
    for (const w of windowIndices) {
      if (usedChars >= maxChars) break;
      trySelect(w);
    }
    if (usedChars >= maxChars) break;
  }

  // 2) Fill remaining budget with most recent messages
  for (let i = candidates.length - 1; i >= 0 && usedChars < maxChars; i -= 1) {
    trySelect(i);
  }

  const orderedSelected = Array.from(selectedIdx)
    .sort((a, b) => a - b)
    .map((idx) => formatLine(candidates[idx]));

  if (omittedBotCount > 0) {
    orderedSelected.push(`[说明：本时段另有 ${omittedBotCount} 条机器人/系统卡片通知已自动折叠]`);
  }

  // Hard statistical cues to ground LLM tone & member-activity synthesis
  const statParts: string[] = [];
  if (cleaned.length > 0) {
    const firstDate = formatShortTimestamp(cleaned[0].createdAtMs).slice(0, 5);
    const lastDate = formatShortTimestamp(cleaned[cleaned.length - 1].createdAtMs).slice(0, 5);
    statParts.push(`时间跨度 ${firstDate}~${lastDate}`);
  }
  statParts.push(`有效真人消息 ${humanMessages.length} 条`);
  if (botMessages.length > 0) {
    statParts.push(`机器人通知 ${botMessages.length} 条`);
  }
  statParts.push(`我本人发言 ${selfMessages.length} 条`);

  if (selfMessages.length > 0) {
    const avgLen = Math.round(
      selfMessages.reduce((sum, m) => sum + m.text.length, 0) / selfMessages.length,
    );
    const hasCasualMark = selfMessages.some((m) => /[~～哈啦呀嘛]|😊|😄|👍/.test(m.text));
    statParts.push(
      `我的发言均长约 ${avgLen} 字（${hasCasualMark ? "偶有温和语气词/表情" : "较少使用波浪号或表情词"}）`,
    );
  }

  if (opts.chatType === "group" && humanMessages.length > 0) {
    const speakerCounts = new Map<string, number>();
    for (const m of humanMessages) {
      if (m.isSelf) continue;
      speakerCounts.set(m.senderName, (speakerCounts.get(m.senderName) ?? 0) + 1);
    }
    const topSpeakers = Array.from(speakerCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, cnt]) => `${name}(${cnt}条)`);
    if (topSpeakers.length > 0) {
      statParts.push(`活跃成员：${topSpeakers.join("、")}`);
    }
  }

  return {
    transcript: orderedSelected.join("\n"),
    statsSummary: statParts.join("；"),
    validCount: humanMessages.length + (keptBotIds.size > 0 ? Math.min(2, keptBotIds.size) : 0),
    humanCount: humanMessages.length,
    humanOtherCount: humanOtherMessages.length,
    selfCount: selfMessages.length,
    botCount: botMessages.length,
    latestMessageTs,
    selectedCount: selectedIdx.size,
    cleanedMessages: cleaned,
  };
}

export interface ExtractedChatReplySample {
  sourceMessageId: string;
  incomingText: string;
  finalReply: string;
  createdAt: string;
}

/**
 * Extract up to `maxSamples` high-signal real user reply pairs from cleaned chat history
 * (deduplicated against existing `reply_samples.source_message_id`).
 */
export function extractRealChatReplySamples(
  cleanedMessages: CleanedDistillMessage[],
  opts: {
    chatType: CopilotChatType;
    maxSamples?: number;
    hasExistingSample?: (sourceMessageId: string) => boolean;
  },
): ExtractedChatReplySample[] {
  const maxSamples = Math.max(0, Math.min(opts.maxSamples ?? 3, 6));
  if (maxSamples === 0 || cleanedMessages.length < 2) return [];

  const human = cleanedMessages.filter((m) => !m.isBot);
  const byId = new Map(human.map((m) => [m.messageId, m]));
  const isNoisyText = (t: string): boolean => {
    const clean = t.trim();
    if (clean.length < 2 || clean.length > 180) return true;
    if (/^https?:\/\/\S+$/i.test(clean)) return true;
    if (/^(\[图片\]|\[文件\]|\[合并转发\])+$/.test(clean)) return true;
    return false;
  };

  const candidates: Array<ExtractedChatReplySample & { score: number }> = [];
  const seenReply = new Set<string>();

  for (let i = human.length - 1; i >= 0; i -= 1) {
    const cur = human[i];
    if (!cur.isSelf || !cur.messageId || !suitableStyleText(cur.text)) continue;
    if (opts.hasExistingSample?.(cur.messageId)) continue;
    if (isNoisyText(cur.text)) continue;

    let incoming: CleanedDistillMessage | null = null;
    if (cur.parentId && byId.has(cur.parentId)) {
      const parent = byId.get(cur.parentId)!;
      if (!parent.isSelf && !isNoisyText(parent.text)) {
        incoming = parent;
      }
    }

    if (!incoming) {
      const maxGapMs = opts.chatType === "p2p" ? 2 * 60 * 60_000 : 30 * 60_000;
      for (let j = i - 1; j >= Math.max(0, i - 4); j -= 1) {
        const prev = human[j];
        if (cur.createdAtMs - prev.createdAtMs > maxGapMs) break;
        if (prev.isSelf || isNoisyText(prev.text)) continue;
        if (opts.chatType === "group" && !prev.mentionedMe) continue;
        incoming = prev;
        break;
      }
    }

    if (!incoming || !suitableStyleText(incoming.text)) continue;
    const replyKey = cur.text.toLowerCase();
    if (seenReply.has(replyKey)) continue;
    seenReply.add(replyKey);

    // Prefer substantive replies (6~100 chars) while still allowing concise representative replies
    let score = cur.createdAtMs / 1e12;
    if (cur.text.length >= 6 && cur.text.length <= 100) score += 3;
    else if (cur.text.length >= 3) score += 1;
    if (cur.parentId) score += 1;

    candidates.push({
      sourceMessageId: cur.messageId,
      incomingText: incoming.text.slice(0, 160),
      finalReply: cur.text.slice(0, 180),
      createdAt: new Date(cur.createdAtMs).toISOString(),
      score,
    });
  }

  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSamples)
    .map(({ score: _score, ...rest }) => rest);
}

export interface StartProfileDistillInput {
  targets: ProfileDistillTargetInput[];
  mode: ProfileDistillMode;
  lookbackDays?: number;
  maxMessages?: number;
  pinSelected?: boolean;
  importSamples?: boolean;
  enableAutoDistill?: boolean;
  trigger?: ProfileDistillJobView["trigger"];
  /** Enforce incremental minimum-message thresholds (true for scheduled runs, optional for manual) */
  enforceMinThreshold?: boolean;
  /** Optional cap on how many targets may succeed in a single scheduled run */
  maxSucceededCap?: number;
  /** Require user to have spoken at least once when auto-discovering unpinned new group chats */
  requireSelfInNewGroups?: boolean;
  /** Skip unpinned P2P chats where the counterparty has zero human messages (bots/app notification feeds/self-DM) */
  skipNonHumanP2P?: boolean;
}

export class ProfileDistiller {
  private currentJob: ProfileDistillJobView | null = null;
  private currentAbort: AbortController | null = null;
  private activePromise: Promise<ProfileDistillJobView> | null = null;
  private readonly interChatDelayMs: number;
  private readonly pageDelayMs: number;

  constructor(
    private readonly configManager: ConfigManager,
    private readonly storage: Storage,
    private readonly ai: AITriageClient,
    private readonly feishuUser: FeishuUserClient,
    private readonly bus: EventBus,
    private readonly projectIndex?: LocalProjectIndex,
    private readonly resolveBotOpenId?: () => Promise<string>,
    opts: { interChatDelayMs?: number; pageDelayMs?: number } = {},
  ) {
    this.interChatDelayMs = opts.interChatDelayMs ?? 600;
    this.pageDelayMs = opts.pageDelayMs ?? 150;
  }

  isRunning(): boolean {
    return Boolean(this.currentJob && this.currentJob.status === "running");
  }

  getJobStatus(): ProfileDistillJobView | null {
    if (this.currentJob) {
      return structuredClone(this.currentJob);
    }
    return this.storage.getKv<ProfileDistillJobView>(LAST_PROFILE_DISTILL_SUMMARY_KV, null);
  }

  cancelActiveJob(): { cancelled: boolean; job: ProfileDistillJobView | null } {
    if (!this.currentJob || this.currentJob.status !== "running" || !this.currentAbort) {
      return { cancelled: false, job: this.getJobStatus() };
    }
    this.currentAbort.abort();
    return { cancelled: true, job: this.getJobStatus() };
  }

  /**
   * List Feishu P2P & group chats annotated with existing local profile status for cold-start selection.
   */
  async listCandidateChats(opts: {
    types?: CopilotChatType[];
    query?: string;
    includeMuted?: boolean;
    maxPerType?: number;
  } = {}): Promise<ProfileDistillCandidateChat[]> {
    const auth = this.feishuUser.getSafeStatus();
    if (!auth.authorized || !auth.tokenValid) {
      throw new Error("请先完成飞书用户态 OAuth 授权后再拉取会话列表");
    }

    const types = opts.types && opts.types.length > 0 ? opts.types : (["p2p", "group"] as CopilotChatType[]);
    const ignoredSet = new Set(
      this.configManager.config.feishuCopilot.ignoredChatIds.map((s) => s.trim()).filter(Boolean),
    );
    const botOpenId = this.resolveBotOpenId ? await this.resolveBotOpenId().catch(() => "") : "";

    const rawChats = await this.feishuUser.listChatsForProfileDiscovery({
      types,
      maxPerType: opts.maxPerType ?? 80,
      query: opts.query,
      includeMuted: opts.includeMuted !== false,
    });

    const profiles = this.storage.listContactProfiles({ limit: 300 });
    const profileByChatId = new Map<string, ContactProfileRecord>();
    const profileByOpenId = new Map<string, ContactProfileRecord>();
    for (const p of profiles) {
      if (p.chatId && !profileByChatId.has(p.chatId)) profileByChatId.set(p.chatId, p);
      if (p.openId && p.chatType === "p2p" && !profileByOpenId.has(p.openId)) {
        profileByOpenId.set(p.openId, p);
      }
    }

    const out: ProfileDistillCandidateChat[] = [];
    const seenChatId = new Set<string>();

    for (const c of rawChats) {
      if (botOpenId && c.p2pTargetId === botOpenId) continue;
      // Exclude self-DM (user chatting with themselves) from external contact candidates
      if (c.chatType === "p2p" && auth.openId && c.p2pTargetId === auth.openId) continue;
      if (seenChatId.has(c.chatId)) continue;
      seenChatId.add(c.chatId);

      const matched =
        profileByChatId.get(c.chatId) ??
        (c.chatType === "p2p" && c.p2pTargetId ? profileByOpenId.get(c.p2pTargetId) : undefined) ??
        null;

      out.push({
        chatId: c.chatId,
        name: c.name,
        chatType: c.chatType,
        openId: c.p2pTargetId || matched?.openId || "",
        external: c.external,
        isMuted: Boolean(c.isMuted),
        isIgnored: ignoredSet.has(c.chatId),
        profileId: matched?.id ?? null,
        hasAutoProfile: hasDistilledProfileContent(matched),
        pinnedForDistill: matched?.pinnedForDistill ?? false,
        autoDistillEnabled: matched?.autoDistillEnabled ?? true,
        lastDistilledAt: matched?.lastDistilledAt ?? "",
        sampleCount: matched?.sampleCount ?? 0,
      });
    }

    // Include already-known local chat profiles that may not be in the latest Feishu window
    const queryLower = (opts.query ?? "").trim().toLowerCase();
    for (const p of profiles) {
      if (!p.chatId || seenChatId.has(p.chatId)) continue;
      if (!types.includes(p.chatType)) continue;
      if (botOpenId && p.openId === botOpenId) continue;
      if (p.chatType === "p2p" && auth.openId && p.openId === auth.openId) continue;
      if (
        queryLower &&
        !p.contactName.toLowerCase().includes(queryLower) &&
        !p.chatId.toLowerCase().includes(queryLower)
      ) {
        continue;
      }
      seenChatId.add(p.chatId);
      out.push({
        chatId: p.chatId,
        name: p.contactName,
        chatType: p.chatType,
        openId: p.openId,
        external: false,
        isMuted: false,
        isIgnored: ignoredSet.has(p.chatId),
        profileId: p.id,
        hasAutoProfile: hasDistilledProfileContent(p),
        pinnedForDistill: p.pinnedForDistill,
        autoDistillEnabled: p.autoDistillEnabled,
        lastDistilledAt: p.lastDistilledAt,
        sampleCount: p.sampleCount,
      });
    }

    return out;
  }

  /**
   * Start an asynchronous cold-start or incremental batch distillation job.
   * Returns immediately with the initial job snapshot; progress streams via EventBus SSE.
   */
  startBatchJob(input: StartProfileDistillInput): ProfileDistillJobView {
    const { job, promise } = this.prepareAndLaunchJob(input);
    void promise.catch(() => {});
    return job;
  }

  /**
   * Run a batch distillation job to completion and return the final snapshot (used by scheduler & tests).
   */
  async runBatchJobNow(input: StartProfileDistillInput): Promise<ProfileDistillJobView> {
    const { promise } = this.prepareAndLaunchJob(input);
    return promise;
  }

  private prepareAndLaunchJob(input: StartProfileDistillInput): {
    job: ProfileDistillJobView;
    promise: Promise<ProfileDistillJobView>;
  } {
    if (this.isRunning()) {
      throw new Error("已有画像提炼任务正在运行，请等待完成或先中止当前任务");
    }
    const auth = this.feishuUser.getSafeStatus();
    if (!auth.authorized || !auth.tokenValid) {
      throw new Error("飞书用户态 OAuth 未授权或已过期，无法拉取聊天记录");
    }
    if (!this.ai.isReady()) {
      throw new Error("AI 引擎尚未启用或配置不完整，无法提炼画像");
    }

    const dedupTargets: ProfileDistillTargetInput[] = [];
    const seen = new Set<string>();
    for (const t of input.targets ?? []) {
      const chatId = (t.chatId ?? "").trim();
      if (!chatId || seen.has(chatId)) continue;
      seen.add(chatId);
      dedupTargets.push({
        chatId,
        contactName: (t.contactName ?? "").trim() || chatId,
        chatType: t.chatType === "group" ? "group" : "p2p",
        openId: (t.openId ?? "").trim(),
      });
      if (dedupTargets.length >= 40) break;
    }

    if (dedupTargets.length === 0) {
      throw new Error("请至少指定一个飞书群聊或单聊会话");
    }

    if (input.enableAutoDistill === true && !this.configManager.config.memory.autoDistillProfiles) {
      this.configManager.updateFromPatch({ memory: { autoDistillProfiles: true } });
    }

    const memCfg = this.configManager.config.memory;
    const mode: ProfileDistillMode = input.mode === "incremental" ? "incremental" : "rebuild";
    const lookbackDays = Math.max(
      1,
      Math.min(
        Math.round(input.lookbackDays ?? (mode === "rebuild" ? 30 : memCfg.profileDistillLookbackDays)),
        90,
      ),
    );
    const maxMessages = Math.max(
      20,
      Math.min(Math.round(input.maxMessages ?? (mode === "rebuild" ? 200 : 80)), 400),
    );

    const job: ProfileDistillJobView = {
      jobId: `distill_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
      trigger: input.trigger ?? (dedupTargets.length === 1 ? "manual_single" : "manual_cold_start"),
      mode,
      lookbackDays,
      status: "running",
      total: dedupTargets.length,
      completed: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      currentChatName: "",
      currentStage: "idle",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      message: `正在准备提炼 ${dedupTargets.length} 个会话画像...`,
      items: dedupTargets.map((t) => ({
        chatId: t.chatId,
        contactName: t.contactName || t.chatId,
        chatType: t.chatType,
        status: "pending",
        fetchedMessages: 0,
        validMessages: 0,
        importedSamples: 0,
      })),
    };

    const abort = new AbortController();
    this.currentJob = job;
    this.currentAbort = abort;

    const promise = this.executeJob(job, dedupTargets, {
      mode,
      lookbackDays,
      maxMessages,
      pinSelected: input.pinSelected ?? mode === "rebuild",
      importSamples: input.importSamples ?? memCfg.profileDistillImportReplySamples,
      enforceMinThreshold: input.enforceMinThreshold ?? mode === "incremental",
      maxSucceededCap: input.maxSucceededCap,
      requireSelfInNewGroups: Boolean(input.requireSelfInNewGroups),
      skipNonHumanP2P: Boolean(input.skipNonHumanP2P),
      signal: abort.signal,
    });
    this.activePromise = promise;

    return { job: structuredClone(job), promise };
  }

  private emitProgress(job: ProfileDistillJobView, event: "profile_distill_progress" | "profile_distill_done"): void {
    this.bus.emit({
      type: "memory",
      data: {
        event,
        job: structuredClone(job),
      },
    });
  }

  private async executeJob(
    job: ProfileDistillJobView,
    targets: ProfileDistillTargetInput[],
    opts: {
      mode: ProfileDistillMode;
      lookbackDays: number;
      maxMessages: number;
      pinSelected: boolean;
      importSamples: boolean;
      enforceMinThreshold: boolean;
      maxSucceededCap?: number;
      requireSelfInNewGroups: boolean;
      skipNonHumanP2P: boolean;
      signal: AbortSignal;
    },
  ): Promise<ProfileDistillJobView> {
    const auth = this.feishuUser.getSafeStatus();
    const memCfg = this.configManager.config.memory;
    const aiTagText = this.configManager.config.feishuCopilot.aiGeneratedTagText;
    const cmdPrefix = this.configManager.config.aiCommand.prefix || "/ai";
    const registeredProjectNames = this.projectIndex
      ? this.storage
          .listLocalProjects({ enabledOnly: true })
          .map((p) => p.name)
          .filter(Boolean)
      : [];

    this.emitProgress(job, "profile_distill_progress");

    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (opts.signal.aborted) {
          job.status = "cancelled";
          break;
        }
        if (opts.maxSucceededCap && job.succeeded >= opts.maxSucceededCap) {
          // Stop gracefully once scheduled per-run quota is reached
          for (let rest = i; rest < job.items.length; rest += 1) {
            job.items[rest].status = "skipped";
            job.items[rest].reason = `已达本轮提炼配额上限（${opts.maxSucceededCap} 个）`;
            job.skipped += 1;
            job.completed += 1;
          }
          break;
        }

        const target = targets[i];
        const item = job.items[i];
        const existing = this.storage.findContactProfile({
          chatId: target.chatId,
          openId: target.openId,
          contactName: target.contactName,
          chatType: target.chatType,
        });
        const displayName =
          target.contactName && target.contactName !== target.chatId
            ? target.contactName
            : existing?.contactName || target.chatId;
        item.contactName = displayName;
        const resolvedOpenId = target.openId || existing?.openId || "";

        job.currentChatName = displayName;
        job.currentStage = "fetching";
        item.status = "fetching";
        job.message = `(${i + 1}/${targets.length}) 正在拉取「${displayName}」聊天记录...`;
        this.emitProgress(job, "profile_distill_progress");

        try {
          const nowMs = Date.now();
          const windowStartMs = nowMs - opts.lookbackDays * 86_400_000;
          const startTimeMs =
            opts.mode === "incremental" && existing && existing.lastDistilledMsgTs > 0
              ? Math.max(existing.lastDistilledMsgTs + 1, windowStartMs)
              : windowStartMs;

          const hist = await this.feishuUser.listChatMessagesHistory(target.chatId, {
            startTimeMs,
            maxMessages: opts.maxMessages,
            maxPages: Math.ceil(opts.maxMessages / 50),
            pageDelayMs: this.pageDelayMs,
            signal: opts.signal,
          });
          if (opts.signal.aborted) {
            item.status = "pending";
            job.status = "cancelled";
            break;
          }

          item.fetchedMessages = hist.messages.length;
          const corpus = prepareChatMessagesForDistillation(hist.messages, {
            chatType: target.chatType,
            selfOpenId: auth.openId,
            selfName: auth.userName,
            aiGeneratedTagText: aiTagText,
            commandPrefix: cmdPrefix,
            isCopilotReply: this.storage.copilotReplyMatcher(target.chatId, aiTagText),
            lookupImageCache: (imageKey) => this.storage.getCachedImageDescription(imageKey),
          });
          item.validMessages = corpus.validCount;

          // Scheduled P2 discovery rule: skip self-DM and bot/app-only notification P2P feeds
          if (
            opts.skipNonHumanP2P &&
            target.chatType === "p2p" &&
            !existing?.pinnedForDistill &&
            (corpus.humanOtherCount === 0 || (auth.openId && resolvedOpenId === auth.openId))
          ) {
            item.status = "skipped";
            item.reason = "非真人联系人对话（自聊或机器人/应用通知），已跳过";
            job.skipped += 1;
            job.completed += 1;
            this.emitProgress(job, "profile_distill_progress");
            continue;
          }

          // Scheduled P2 discovery rule: don't auto-distill unpinned lurker-only groups where user never spoke
          const isUnpinnedNewGroup =
            target.chatType === "group" && !existing?.pinnedForDistill && !hasDistilledProfileContent(existing);
          if (opts.requireSelfInNewGroups && isUnpinnedNewGroup && corpus.selfCount === 0) {
            item.status = "skipped";
            item.reason = "该群近期无本人发言，已跳过自动提炼";
            job.skipped += 1;
            job.completed += 1;
            this.emitProgress(job, "profile_distill_progress");
            continue;
          }

          const minRequired =
            opts.enforceMinThreshold && opts.mode === "incremental"
              ? target.chatType === "p2p"
                ? Math.min(memCfg.profileDistillMinNewMessages, 8)
                : memCfg.profileDistillMinNewMessages
              : 2;

          if (corpus.validCount < minRequired) {
            // Even when skipped in cold-start, pin if explicitly requested so future incremental runs track it
            if (opts.pinSelected) {
              const pinned = this.storage.upsertContactProfile({
                chatId: target.chatId,
                openId: resolvedOpenId,
                contactName: displayName,
                chatType: target.chatType,
                pinnedForDistill: true,
              });
              item.profileId = pinned.id;
            }
            item.status = "skipped";
            item.reason =
              opts.mode === "incremental"
                ? `新增有效消息不足（${corpus.validCount}/${minRequired} 条），已跳过`
                : `所选近 ${opts.lookbackDays} 天有效聊天记录不足（${corpus.validCount} 条）`;
            job.skipped += 1;
            job.completed += 1;
            this.emitProgress(job, "profile_distill_progress");
            continue;
          }

          job.currentStage = "distilling";
          item.status = "distilling";
          job.message = `(${i + 1}/${targets.length}) 正在由 AI 提炼「${displayName}」画像（${corpus.validCount} 条有效消息）...`;
          this.emitProgress(job, "profile_distill_progress");

          const existingSamples = this.storage.listReplySamplesForChat({
            chatId: target.chatId,
            chatType: target.chatType,
            aiTagText,
            commandPrefix: cmdPrefix,
            contactName: displayName,
            limit: 8,
          });
          const hasExistingAuto = hasDistilledProfileContent(existing);
          const effectiveMode: ProfileDistillMode =
            opts.mode === "incremental" && hasExistingAuto ? "incremental" : "rebuild";

          const distilled = await this.ai.distillChatProfile({
            chatName: displayName,
            chatType: target.chatType,
            mode: effectiveMode,
            selfName: auth.userName || undefined,
            transcript: corpus.transcript,
            statsSummary: corpus.statsSummary,
            replySamples: existingSamples.map((s) => ({
              incomingText: s.incomingText,
              finalReply: s.finalReply,
              wasEdited: s.wasEdited,
            })),
            existingAutoProfile:
              effectiveMode === "incremental" && existing
                ? {
                    autoRelationship: existing.autoRelationship,
                    autoTonePreference: existing.autoTonePreference,
                    autoSummary: existing.autoSummary,
                    profileMeta: existing.profileMeta,
                  }
                : null,
            manualProfileHint: existing
              ? {
                  relationship: existing.relationship,
                  tonePreference: existing.tonePreference,
                  notes: existing.notes,
                }
              : null,
            registeredProjectNames,
            dateLabel: localDateKey(new Date()),
          });

          if (opts.signal.aborted) {
            item.status = "pending";
            job.status = "cancelled";
            break;
          }

          const hasUsefulOutput = Boolean(
            distilled.autoRelationship ||
              distilled.autoTonePreference ||
              distilled.autoSummary ||
              distilled.profileMeta.topics.length > 0 ||
              (distilled.profileMeta.keyMembers?.length ?? 0) > 0 ||
              distilled.profileMeta.replyPolicyHint,
          );

          const latestMsgTs = Math.max(hist.latestMessageTs, corpus.latestMessageTs, Date.now());
          const latestInteractionIso =
            corpus.latestMessageTs > 0
              ? new Date(corpus.latestMessageTs).toISOString()
              : new Date().toISOString();

          if (distilled.confidence === "low" && !hasUsefulOutput) {
            // Protect existing profile from empty/low-signal overwrite while advancing cursor
            const preserved = this.storage.saveDistilledContactProfile({
              chatId: target.chatId,
              openId: resolvedOpenId,
              contactName: displayName,
              chatType: target.chatType,
              autoRelationship: "",
              autoTonePreference: "",
              autoSummary: "",
              profileMeta: distilled.profileMeta,
              updateAutoFields: false,
              pinForDistill: opts.pinSelected,
              lastDistilledMsgTs: latestMsgTs,
              analyzedMessageCount: corpus.validCount,
              lastInteractionAt: latestInteractionIso,
            });
            item.profileId = preserved.id;
            item.confidence = distilled.confidence;
            item.status = "skipped";
            item.reason = "对话信息密度偏低，未生成低置信度画像（已推进游标）";
            job.skipped += 1;
            job.completed += 1;
            this.emitProgress(job, "profile_distill_progress");
            continue;
          }

          // Optional real-chat reply sample import
          let importedSamples = 0;
          const current = this.configManager.config.memory;
          if (opts.importSamples && current.enabled && current.learnFromReplies) {
            const extracted = extractRealChatReplySamples(corpus.cleanedMessages, {
              chatType: target.chatType,
              maxSamples: 3,
              hasExistingSample: (mid) => this.storage.hasReplySampleBySourceMessageId(mid),
            });
            for (const s of extracted) {
              this.storage.insertReplySample({
                chatId: target.chatId,
                chatName: displayName,
                chatType: target.chatType,
                contactName: displayName,
                incomingText: s.incomingText,
                aiDraft: "",
                finalReply: s.finalReply,
                wasEdited: false,
                draftId: 0,
                sourceMessageId: s.sourceMessageId,
                createdAt: s.createdAt,
              });
              importedSamples += 1;
            }
          }

          const saved = this.storage.saveDistilledContactProfile({
            chatId: target.chatId,
            openId: resolvedOpenId,
            contactName: displayName,
            chatType: target.chatType,
            autoRelationship: distilled.autoRelationship,
            autoTonePreference: distilled.autoTonePreference,
            autoSummary: distilled.autoSummary,
            profileMeta: distilled.profileMeta,
            updateAutoFields: true,
            pinForDistill: opts.pinSelected,
            lastDistilledMsgTs: latestMsgTs,
            analyzedMessageCount: corpus.validCount,
            incrementSamples: importedSamples,
            lastInteractionAt: latestInteractionIso,
          });

          item.profileId = saved.id;
          item.importedSamples = importedSamples;
          item.confidence = distilled.confidence;
          item.summaryPreview = (
            saved.autoRelationship ||
            saved.autoSummary ||
            saved.autoTonePreference
          ).slice(0, 80);
          item.status = "done";
          job.succeeded += 1;
          job.completed += 1;

          this.bus.emit({
            type: "memory",
            data: { event: "contact_updated", id: saved.id, source: "profile_distill" },
          });
          this.emitProgress(job, "profile_distill_progress");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.storage.recordContactProfileDistillError({
            chatId: target.chatId,
            openId: resolvedOpenId,
            contactName: displayName,
            chatType: target.chatType,
            errorMessage: msg,
          });
          item.status = "failed";
          item.error = msg.slice(0, 180);
          job.failed += 1;
          job.completed += 1;
          this.emitProgress(job, "profile_distill_progress");
        }

        if (i < targets.length - 1 && !opts.signal.aborted && this.interChatDelayMs > 0) {
          await sleepWithAbort(this.interChatDelayMs, opts.signal);
        }
      }

      if (job.status === "running") {
        job.status = "completed";
      }
      job.currentChatName = "";
      job.currentStage = "idle";
      job.finishedAt = new Date().toISOString();
      job.message =
        job.status === "cancelled"
          ? `任务已中止：成功 ${job.succeeded} 个，跳过 ${job.skipped} 个，失败 ${job.failed} 个`
          : `画像提炼完成：成功 ${job.succeeded} 个，跳过 ${job.skipped} 个，失败 ${job.failed} 个`;
    } catch (err) {
      job.status = "failed";
      job.currentStage = "idle";
      job.finishedAt = new Date().toISOString();
      job.message = `画像提炼任务异常终止：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.currentAbort = null;
      this.activePromise = null;
      this.storage.setKv(LAST_PROFILE_DISTILL_SUMMARY_KV, job);
      this.emitProgress(job, "profile_distill_done");
    }

    return structuredClone(job);
  }

  /**
   * Collect prioritized P0/P1/P2 targets eligible for periodic incremental distillation.
   */
  async buildScheduledTargets(now = new Date()): Promise<ProfileDistillTargetInput[]> {
    const cfg = this.configManager.config.memory;
    const auth = this.feishuUser.getSafeStatus();
    const ignoredSet = new Set(
      this.configManager.config.feishuCopilot.ignoredChatIds.map((s) => s.trim()).filter(Boolean),
    );
    const botOpenId = this.resolveBotOpenId ? await this.resolveBotOpenId().catch(() => "") : "";
    const cooldownMs = Math.max(1, cfg.profileDistillIntervalDays) * 86_400_000;
    const nowMs = now.getTime();
    const activeCutoffMs = nowMs - Math.max(cfg.profileDistillLookbackDays, 14) * 86_400_000;

    const isCooledDown = (p: ContactProfileRecord | undefined): boolean => {
      if (!p || !p.lastDistilledAt) return true;
      const ts = Date.parse(p.lastDistilledAt);
      if (!Number.isFinite(ts)) return true;
      return nowMs - ts >= cooldownMs;
    };

    const existingProfiles = this.storage.listContactProfiles({ limit: 300 });
    const byChatId = new Map<string, ContactProfileRecord>();
    for (const p of existingProfiles) {
      if (p.chatId && !byChatId.has(p.chatId)) byChatId.set(p.chatId, p);
    }

    const targets: ProfileDistillTargetInput[] = [];
    const seen = new Set<string>();
    const pushTarget = (t: ProfileDistillTargetInput) => {
      const cid = t.chatId.trim();
      if (!cid || seen.has(cid) || ignoredSet.has(cid)) return;
      if (botOpenId && t.openId === botOpenId) return;
      // Never auto-distill user's own self-DM as an external contact
      if (t.chatType === "p2p" && auth.openId && t.openId === auth.openId) return;
      const existing = byChatId.get(cid);
      if (existing && !existing.autoDistillEnabled) return;
      if (!isCooledDown(existing)) return;
      seen.add(cid);
      targets.push({ ...t, chatId: cid });
    };

    // P0: User-pinned / cold-started favorite chats & contacts
    for (const p of existingProfiles) {
      if (!p.chatId || !p.pinnedForDistill || !p.autoDistillEnabled) continue;
      pushTarget({
        chatId: p.chatId,
        contactName: p.contactName,
        chatType: p.chatType,
        openId: p.openId,
      });
    }

    // P1: Existing recently active profiles
    for (const p of existingProfiles) {
      if (!p.chatId || p.pinnedForDistill || !p.autoDistillEnabled) continue;
      const lastMs = Date.parse(p.lastInteractionAt);
      if (Number.isFinite(lastMs) && lastMs >= activeCutoffMs) {
        pushTarget({
          chatId: p.chatId,
          contactName: p.contactName,
          chatType: p.chatType,
          openId: p.openId,
        });
      }
    }

    // P2: Recent active unmuted chats from Feishu (user-spoken check happens during fetch)
    try {
      const liveChats = await this.feishuUser.listChatsForProfileDiscovery({
        types: ["p2p", "group"],
        maxPerType: 30,
        includeMuted: false,
      });
      for (const c of liveChats) {
        if (c.isMuted && !cfg.profileDistillIncludeMutedPinned) continue;
        pushTarget({
          chatId: c.chatId,
          contactName: c.name,
          chatType: c.chatType,
          openId: c.p2pTargetId,
        });
      }
    } catch {
      // Non-fatal: still process P0/P1 profiles even if live chat discovery fails
    }

    // Bound inspection budget per scheduled run to avoid scanning dozens of quiet chats
    const maxCandidates = Math.max(cfg.profileDistillMaxChatsPerRun * 3, 12);
    return targets.slice(0, maxCandidates);
  }

  /**
   * Manually trigger a scheduled-policy incremental refresh right now (from UI button).
   */
  async triggerScheduledNow(now = new Date()): Promise<ProfileDistillJobView | null> {
    if (this.isRunning()) {
      throw new Error("已有画像提炼任务正在运行，请稍候");
    }
    const targets = await this.buildScheduledTargets(now);
    if (targets.length === 0) return null;
    const cfg = this.configManager.config.memory;
    return this.startBatchJob({
      targets,
      mode: "incremental",
      lookbackDays: cfg.profileDistillLookbackDays,
      maxMessages: 80,
      pinSelected: false,
      importSamples: cfg.profileDistillImportReplySamples,
      trigger: "manual_scheduled",
      enforceMinThreshold: true,
      maxSucceededCap: cfg.profileDistillMaxChatsPerRun,
      requireSelfInNewGroups: true,
      skipNonHumanP2P: true,
    });
  }

  /**
   * Daily scheduled periodic distillation hook invoked from FeishuCopilotPlugin's poll loop.
   * Launches asynchronously by default so long LLM calls never block unread-message scanning.
   */
  async maybeRunScheduledDistillation(
    now = new Date(),
    opts: { awaitCompletion?: boolean } = {},
  ): Promise<boolean> {
    const cfg = this.configManager.config.memory;
    if (!cfg.enabled || !cfg.autoDistillProfiles) return false;
    if (!this.ai.isReady()) return false;
    const auth = this.feishuUser.getSafeStatus();
    if (!auth.authorized || !auth.tokenValid) return false;
    if (this.isRunning()) return false;

    const today = localDateKey(now);
    const lastRunDate = this.storage.getKv<string>(LAST_PROFILE_DISTILL_DATE_KV, null);
    if (lastRunDate === today) return false;

    const targetHHMM = /^([01]\d|2[0-3]):[0-5]\d$/.test(cfg.profileDistillTime.trim())
      ? cfg.profileDistillTime.trim()
      : "23:00";
    if (localTimeHHMM(now) < targetHHMM) return false;

    // Mark date before launching so subsequent 20s poll ticks won't double-trigger today
    this.storage.setKv(LAST_PROFILE_DISTILL_DATE_KV, today);
    const targets = await this.buildScheduledTargets(now);
    if (targets.length === 0) return false;

    const jobInput: StartProfileDistillInput = {
      targets,
      mode: "incremental",
      lookbackDays: cfg.profileDistillLookbackDays,
      maxMessages: 80,
      pinSelected: false,
      importSamples: cfg.profileDistillImportReplySamples,
      trigger: "scheduled",
      enforceMinThreshold: true,
      maxSucceededCap: cfg.profileDistillMaxChatsPerRun,
      requireSelfInNewGroups: true,
      skipNonHumanP2P: true,
    };

    if (opts.awaitCompletion) {
      await this.runBatchJobNow(jobInput);
    } else {
      this.startBatchJob(jobInput);
    }
    return true;
  }

  async waitForActiveJob(): Promise<ProfileDistillJobView | null> {
    if (!this.activePromise) return this.getJobStatus();
    return this.activePromise;
  }
}
