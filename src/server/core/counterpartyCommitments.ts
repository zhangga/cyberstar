import { commitmentSubjects, findCommitmentDueText, normalizeCommitmentDueText } from "../../shared/commitments.js";
import type { MemoryRecord } from "../../shared/schemas.js";
import type { Storage } from "../storage.js";
import type { FeishuUserMessageItem } from "./feishuUser.js";

const PREFIX = "counterparty:";
const SEEN = "memory_counterparty_promises";

/** A separate source identity is important: a single draft may cover several
 * speakers, and both sides of a conversation can promise different things. */
export function captureCounterpartyPromise(storage: Storage, input: {
  chatId: string; chatName: string; contactName: string; senderId: string;
  messageId: string; at: Date; statement: string;
}): MemoryRecord | undefined {
  const { chatId, senderId, messageId, at, statement } = input;
  if (!statement || !chatId || !senderId || !messageId || !Number.isFinite(at.getTime()) ||
      chatId.startsWith("sim_") || messageId.startsWith("sim_")) return;
  const sourceRef = PREFIX + messageId;
  if (storage.hasMemoryBySourceRef(sourceRef)) return;
  // Keep only IDs of captured promises for the maximum polling window. Unlike
  // marking the message as seen by the copilot, this won't suppress a reply.
  const seen = storage.getKv<[string, number][]>(SEEN) ?? [];
  if (seen.some(([id]) => id === messageId)) return;
  const who = input.contactName || "对方";
  const createdAt = at.toISOString();
  const item = storage.insertMemory({
    category: "commitment", direction: "theirs", counterpartyId: senderId, status: "open",
    sourceType: "copilot_incoming", sourceRef, chatId, chatName: input.chatName, contactName: who,
    title: `${who} 承诺：${statement.length > 42 ? statement.slice(0, 42) + "…" : statement}`,
    content: "原消息：" + statement.slice(0, 260),
    dueText: normalizeCommitmentDueText(findCommitmentDueText(statement), at),
    importance: /紧急|马上|今晚|告警|故障|上线/.test(statement) ? "high" : "normal",
    tags: ["对方的承诺"], createdAt, updatedAt: createdAt,
  });
  const since = Date.now() - 86_400_000;
  storage.setKv(SEEN, [...seen.filter(([, ts]) => ts >= since), [messageId, at.getTime()]]);
  return item;
}

const COMPLETED = /(?:已经?|刚刚?|都)(?:把.{0,25})?(?:发|给|传|提交|上传|同步|分享|交付|上线|修复|解决|完成|处理|搞定|更新|确认|反馈)|(?:发(?:给?[你您]|过来|过去|出|送)?|提交|上传|交付|修复|解决|处理|同步|完成|搞定|上线|更新|确认|反馈)(?:完|好)?了|请查收|见附件|见下方/;
const UNCERTAIN = /[？?吗呢]|还没|没有|未能|尚未|未发|没发|[未没]完成|失败|稍后|等会|待会|准备|将要|如果|可能|预计|再发|正在|等我|我会|明天|后天/;

// Compare concrete objects ("压测报告", "测试包"), never a common date,
// signature, action verb, or the recipient's name by itself.
function mentionsSubject(item: MemoryRecord, evidence: string): boolean {
  const parts = commitmentSubjects(item.content);
  const content = evidence.toLowerCase().replace(/https?:\/\/\S+/g, " ");
  return parts.some(part => content.includes(part));
}

/** Record a suggestion for review, never close the promise. A direct reply can
 * be terse. Otherwise require a unique topic match from the original sender. */
export function observeDeliveries(storage: Storage, chatId: string, messages: FeishuUserMessageItem[]): number {
  const candidates = messages.filter(m => !UNCERTAIN.test(m.text.replace(/https?:\/\/\S+/g, "")) &&
    (COMPLETED.test(m.text) || m.files?.length || m.links?.length || /https?:\/\//.test(m.text)));
  if (!candidates.length) return 0;
  const waiting = storage.listMemories({ category: "commitment", status: "open", direction: "theirs", chatId, limit: 300 })
    .filter(item => item.counterpartyId);
  let count = 0;
  for (const m of candidates) {
    const matches = waiting.filter(item => item.counterpartyId === m.senderId &&
      item.sourceRef !== PREFIX + m.messageId && m.createdAtMs > Date.parse(item.createdAt) &&
      (m.parentId ? item.sourceRef === PREFIX + m.parentId : mentionsSubject(item, m.text)));
    // A manual dismissal, snooze or correction takes precedence over old evidence.
    if (matches.length !== 1 || matches[0].delivery || !(m.createdAtMs > Date.parse(matches[0].updatedAt))) continue;
    const delivery = {
      messageId: m.messageId, text: m.text.trim().slice(0, 320), at: new Date(m.createdAtMs).toISOString(),
    };
    if (storage.updateMemory(matches[0].id, { delivery })) {
      matches[0].delivery = delivery;
      count++;
    }
  }
  return count;
}
