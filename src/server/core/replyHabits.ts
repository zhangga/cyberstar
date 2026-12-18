import type { ReplyHabitGroup, ReplyHabitsSnapshot } from "../../shared/replyHabits.js";
import { isEditedReplySample, stripAiGeneratedTag } from "../../shared/replyTag.js";
import type { CopilotDraftRecord } from "../../shared/schemas.js";
import type { Storage } from "../storage.js";

const KEY = "copilot_reply_habits_v1";
const LIMIT = 1_000;
const WINDOW_DAYS = 30;
const WINDOW_MS = WINDOW_DAYS * 86_400_000;
const MIN_STYLE = 5;
const MIN_GROUP = 5;
const DISMISS_PERCENT = 80;

type Store = Pick<Storage, "getKv" | "setKv">;
type Group = Pick<ReplyHabitGroup, "chatId" | "chatName">;
type Action = "send" | "reaction" | "reply" | "dismiss";
type Style = {
  length: number;
  edit: "none" | "shorter" | "longer" | "other";
  polite: boolean;
  emoji: boolean;
  multiline: boolean;
  noStop: boolean;
};
type Signal = { draftId: number; at: number; action: Action; group?: Group; style?: Style };
type History = { events: Signal[]; exempt: Group[]; resetAt: number };

export function isHabitGroupExempt(storage: Store, chatId: string): boolean {
  return history(storage, Date.now()).exempt.some(group => group.chatId === chatId);
}

// No historical import. "dismissed" in older draft rows also includes silent AI filtering.
function history(storage: Store, now: number): History {
  const data = storage.getKv<History>(KEY);
  if (!data || !Array.isArray(data.events) || !Array.isArray(data.exempt)) {
    return { events: [], exempt: [], resetAt: 0 };
  }
  const events = data.events.filter(e => e.at > now - WINDOW_MS);
  if (events.length !== data.events.length) storage.setKv(KEY, { ...data, events });
  return { ...data, events };
}

function styleOf(text: string, suggestion: string): Style {
  const length = Array.from(text).length;
  const baseline = Array.from(suggestion).length;
  let edit: Style["edit"] = "none";
  if (suggestion && suggestion !== text) {
    if (length <= baseline * 0.7 && baseline - length >= 5) edit = "shorter";
    else if (length >= baseline * 1.3 && length - baseline >= 5) edit = "longer";
    else edit = "other";
  }
  return {
    length, edit,
    polite: /谢谢|感谢|辛苦|麻烦|请问|劳烦|多谢|拜托/.test(text),
    emoji: /\p{Extended_Pictographic}/u.test(text),
    multiline: text.includes("\n"),
    noStop: /[\p{L}\p{N}]$/u.test(text),
  };
}

/**
 * Called once a user action has succeeded. Only individual dismiss actions enter here.
 * Keep no message text or sender information, just features and ordinary group labels.
 */
export function recordReplyHabit(
  storage: Store,
  draft: CopilotDraftRecord,
  action: Action,
  options: { text?: string; suggested?: string; addressed?: boolean; aiTag?: string; at?: number } = {},
): void {
  if (!draft.feishuMessageId || !draft.chatId || draft.id <= 0 ||
      draft.feishuMessageId.startsWith("sim_") || draft.chatId.startsWith("sim_") ||
      /^(?:web_fill_|sim_)/.test(draft.replyMessageId)) return;

  if (action === "dismiss") {
    if (draft.status !== "dismissed" || draft.digestState === "sent" ||
        draft.aiReason.startsWith("AI 判定无需回复")) return;
  } else if (action === "reply") {
    if (draft.status !== "resolved" || draft.resolution !== "reply") return;
  } else if (draft.status !== "sent" || !draft.replyMessageId ||
             (action === "reaction") !== Boolean(draft.reactionSent)) return;

  const now = Date.now();
  const at = Math.min(options.at ?? now, now);
  const data = history(storage, now);
  if (!Number.isFinite(at) || at <= now - WINDOW_MS || at < data.resetAt ||
      data.exempt.some(group => group.chatId === draft.chatId)) return;

  const prior = data.events.find(e => e.draftId === draft.id);
  // A recalled dismissal can be replaced with an actual response. Retries never
  // double count or extend the retention period of earlier events.
  if (prior && (prior.action !== "dismiss" || action === "dismiss" || at < prior.at)) return;
  const signal: Signal = { draftId: draft.id, action, at };
  if (draft.chatType === "group" && draft.urgency !== "high" &&
      (options.addressed ?? draft.addressed) === false) {
    signal.group = { chatId: draft.chatId, chatName: draft.chatName.trim().slice(0, 120) || "未命名群聊" };
  }
  if (action === "send" || action === "reply") {
    const raw = options.text ?? (action === "send" ? draft.editedReply || draft.suggestedReply : "");
    const text = stripAiGeneratedTag(raw, options.aiTag);
    if (!text || /^\/ai(?:\s|$)/i.test(text)) return;
    const suggestion = action === "send"
      ? stripAiGeneratedTag(options.suggested ?? draft.suggestedReply, options.aiTag)
      : "";
    // Accepted suggestions count as sends, but their wording isn't evidence of human style.
    if (isEditedReplySample({
      aiDraft: options.suggested ?? draft.suggestedReply, finalReply: text, wasEdited: true,
    }, options.aiTag)) signal.style = styleOf(text, suggestion);
  }
  const events = prior ? data.events.filter(e => e !== prior) : data.events;
  events.push(signal);
  if (events.length > LIMIT) events.sort((a, b) => a.at - b.at).shift();
  storage.setKv(KEY, { ...data, events });
}

export function forgetReplyHabit(storage: Store, draftId: number): void {
  const data = history(storage, Date.now());
  const events = data.events.filter(e => e.draftId !== draftId);
  if (events.length !== data.events.length) storage.setKv(KEY, { ...data, events });
}

export function resetReplyHabits(storage: Store): void {
  const now = Date.now();
  // Exemptions are explicit user choices, not inferred habits.
  storage.setKv(KEY, { events: [], exempt: history(storage, now).exempt, resetAt: now });
}

export function setHabitGroupExempt(storage: Store & Pick<Storage, "resumeChatLearning">, chatId: string, exempt: boolean): void {
  const data = history(storage, Date.now());
  if (data.exempt.some(group => group.chatId === chatId) === exempt) return;
  const next = data.exempt.filter(group => group.chatId !== chatId);
  if (exempt) {
    const label = data.events.slice().reverse().find(e => e.group?.chatId === chatId)?.group;
    if (!label) throw new Error("该群的学习记录已过期，请刷新后重试。");
    next.push(label);
  }
  if (!exempt) storage.resumeChatLearning(chatId);
  storage.setKv(KEY, { ...data, exempt: next });
}

function describeStyle(rows: Style[], edited: number): string[] {
  const n = rows.length;
  if (n < MIN_STYLE) return [];
  const lines: string[] = [];
  const shorter = rows.filter(s => s.edit === "shorter").length;
  const longer = rows.filter(s => s.edit === "longer").length;
  const brief = rows.filter(s => s.length <= 25).length;
  if (edited >= 3 && shorter >= edited * 0.7) {
    lines.push(edited + " 次修改中有 " + shorter + " 次把草稿缩短至少三成。先给结论，省去重复背景。");
  } else if (edited >= 3 && longer >= edited * 0.7) {
    lines.push(edited + " 次修改中有 " + longer + " 次把草稿扩充至少三成。给出结论时带上必要依据。");
  } else if (brief >= n * 0.7) {
    lines.push(n + " 条回复中有 " + brief + " 条不超过 25 字。简单问题尽量一句话答完。");
  }
  for (const [key, hint] of [
    ["multiline", "分行书写。多个要点分行表达。"],
    ["polite", "带有致谢或客气用语。请求协助时注意礼貌。"],
    ["emoji", "使用了表情。轻松交流时可适当加表情。"],
    ["noStop", "没有句末标点。简短陈述可省略句号。"],
  ] as const) {
    const count = rows.filter(s => s[key]).length;
    if (count >= n * 0.7) lines.push(n + " 条回复中有 " + count + " 条" + hint);
  }
  return lines;
}

export function getReplyHabits(storage: Store, enabled: boolean, nowMs = Date.now()): ReplyHabitsSnapshot {
  const { events, exempt } = history(storage, nowMs);
  const groups = new Map<string, ReplyHabitGroup>();
  const counts = { send: 0, reply: 0, reaction: 0, dismiss: 0 };
  const styles: Style[] = [];
  let edited = 0;
  for (const event of events) {
    counts[event.action]++;
    if (event.style && !(event.action === "send" && event.style.edit === "none")) {
      styles.push(event.style);
      if (event.style.edit !== "none") edited++;
    }
    if (!event.group) continue;
    const { chatId, chatName } = event.group;
    const row = groups.get(chatId) ?? { chatId, chatName, dismissed: 0, total: 0, digest: false, exempt: false };
    row.chatName = chatName;
    row.total++;
    if (event.action === "dismiss") row.dismissed++;
    groups.set(chatId, row);
  }
  for (const group of exempt) {
    const row = groups.get(group.chatId) ?? { ...group, dismissed: 0, total: 0, digest: false, exempt: true };
    row.exempt = true;
    groups.set(group.chatId, row);
  }
  const visible = Array.from(groups.values()).filter(group => group.exempt || group.dismissed > 0);
  for (const group of visible) {
    group.digest = enabled && !group.exempt && group.total >= MIN_GROUP &&
      group.dismissed * 100 >= group.total * DISMISS_PERCENT;
  }
  visible.sort((a, b) => Number(b.digest) - Number(a.digest) || b.dismissed - a.dismissed);
  return {
    enabled, windowDays: WINDOW_DAYS, total: events.length, sent: counts.send, edited,
    reactions: counts.reaction, replied: counts.reply, dismissed: counts.dismiss,
    styleSamples: styles.length, preferences: describeStyle(styles, edited), groups: visible,
    minStyleSamples: MIN_STYLE, minGroupSamples: MIN_GROUP, minDismissPercent: DISMISS_PERCENT,
  };
}

export function replyHabitPrompt(snapshot: ReplyHabitsSnapshot): string {
  if (!snapshot.enabled || !snapshot.preferences.length) return "";
  return [
    "【近 30 天的回复习惯】仅供措辞参考，优先遵循本次要求和当前会话习惯，不可改变事实或新增承诺。",
    ...snapshot.preferences,
  ].join("\n");
}

export function shouldDigestByHabit(
  snapshot: ReplyHabitsSnapshot,
  input: Pick<CopilotDraftRecord, "chatId" | "chatType" | "urgency"> & { addressed: boolean; forceMention: boolean },
): boolean {
  return snapshot.enabled && input.chatType === "group" && input.urgency !== "high" &&
    !input.forceMention && !input.addressed &&
    snapshot.groups.some(group => group.chatId === input.chatId && group.digest && !group.exempt);
}
