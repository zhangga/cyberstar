import type { CopilotChatType } from "../../shared/schemas.js";
import type { FeishuMessageMention } from "./feishuUser.js";

export const CLARIFICATION_POLICY =
  "先用已有消息、附件、历史和可用工具自行核实。不要让用户或同事提供能自行查到的协议名、代码入口、文件路径、配置或提交记录，也不要沿用旧草稿中的此类请求。直接回答已核实的部分，说明尚未确认的影响，不猜测、不虚称已查。只有缺少确实无法查到、会改变结论的关键信息（如现场实际运行的版本、当事人的选择），才简短问最必要的一点。用户明确要求代为询问时按其指示。";

// Catch a request to hand a repository lookup to a colleague, even without a question mark.
export function asksForProjectLookup(reply: string): boolean {
  return reply.split(/[，,。！？!?\n]/).some((clause) =>
    /协议名|协议号|消息号|接口名|代码入口|函数名|方法名|文件路径|代码路径|配置表名|调用链/.test(clause) &&
    !/(?:不用|不需要|无需|不必|不要)(?:再)?(?:提供|发|给|告诉|贴)/.test(clause) &&
    /(?:发|贴)(?:我|给我|一?下)|给(?:我|一?下)|(?:麻烦|方便|请|能否|能不能|帮忙|你帮).{0,8}(?:查|找|确认|提供|贴|发)|提供一?下|告诉我|(?:是|在)哪|是什么|叫什么/.test(clause),
  );
}

export interface AddressingEvaluation {
  explicitlyAddressedToMe: boolean;
  mentionsOnlyOthers: boolean;
  otherMentionNames: string[];
  reason: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textCallsName(text: string, selfName: string): boolean {
  const cleanName = selfName.trim();
  if (cleanName.length < 2) return false;
  if (/^[A-Za-z0-9._-]+$/.test(cleanName)) {
    return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(cleanName)}(?![A-Za-z0-9_])`, "i").test(
      text,
    );
  }
  return text.includes(cleanName);
}

/**
 * Determine whether an incoming unread batch is explicitly asking/addressing the user.
 * - P2P chats are directly addressed to the user.
 * - Group chats are explicitly addressed when @me, @all (if configured), quoting the user's own message,
 *   or directly calling the user by name (without @-mentioning only other colleagues).
 */
export function evaluateMessageAddressing(input: {
  chatType: CopilotChatType;
  messages: Array<{
    text: string;
    mentions?: FeishuMessageMention[];
    mentionedMe?: boolean;
    mentionedAll?: boolean;
  }>;
  selfOpenId?: string;
  selfName?: string;
  includeMentionAll?: boolean;
  quotedMessage?: { senderName: string; text: string; isSelf?: boolean };
}): AddressingEvaluation {
  if (input.chatType === "p2p") {
    return {
      explicitlyAddressedToMe: true,
      mentionsOnlyOthers: false,
      otherMentionNames: [],
      reason: "单聊直接发送给用户本人",
    };
  }

  const selfOpenId = (input.selfOpenId ?? "").trim();
  const selfName = (input.selfName ?? "").trim();

  const otherNamesSet = new Set<string>();
  let hasDirectMention = false;
  let hasMentionAll = false;

  for (const m of input.messages) {
    if (m.mentionedMe) hasDirectMention = true;
    if (m.mentionedAll) hasMentionAll = true;
    for (const mt of m.mentions ?? []) {
      if (mt.key === "@_all" || mt.id === "all" || mt.id === "@_all") continue;
      if (selfOpenId && mt.id === selfOpenId) continue;
      const name = mt.name.trim();
      if (name && (!selfName || name !== selfName)) {
        otherNamesSet.add(`@${name}`);
      }
    }
  }

  const otherMentionNames = Array.from(otherNamesSet).slice(0, 4);

  if (hasDirectMention) {
    return {
      explicitlyAddressedToMe: true,
      mentionsOnlyOthers: false,
      otherMentionNames,
      reason: "群聊中明确 @了用户本人",
    };
  }

  if (input.includeMentionAll && hasMentionAll) {
    return {
      explicitlyAddressedToMe: true,
      mentionsOnlyOthers: false,
      otherMentionNames,
      reason: "群聊中 @所有人（已配置视为必达）",
    };
  }

  if (input.quotedMessage?.isSelf) {
    return {
      explicitlyAddressedToMe: true,
      mentionsOnlyOthers: false,
      otherMentionNames,
      reason: "对方引用回复了用户本人发的消息",
    };
  }

  if (selfName.length >= 2) {
    const calledByAt = input.messages.some((m) => m.text.includes(`@${selfName}`));
    const calledByName =
      otherMentionNames.length === 0 &&
      input.messages.some((m) => textCallsName(m.text, selfName));
    if (calledByAt || calledByName) {
      return {
        explicitlyAddressedToMe: true,
        mentionsOnlyOthers: false,
        otherMentionNames,
        reason: "群聊消息直接点名提及了用户本人",
      };
    }
  }

  const mentionsOnlyOthers = otherMentionNames.length > 0;
  return {
    explicitlyAddressedToMe: false,
    mentionsOnlyOthers,
    otherMentionNames,
    reason: mentionsOnlyOthers
      ? `群聊中明确 @的是其他人（${otherMentionNames.join("、")}），并未明确问用户本人`
      : "群聊中未 @用户本人、未引用本人消息、也未点名问用户本人",
  };
}

const PURE_DEFERRAL_OR_ACK_RE =
  /^(?:好的?|收到|嗯+|哦+|了解|明白|行|ok|okay|感谢同步|谢谢同步|辛苦了?|不好意思|抱歉|我|这边|我这边|现在|目前|手头有点事|在忙(?:别的事情)?|等下|稍后|晚点|待会|回头|很快|马上|先|第一时间|麻烦你?稍等(?:一下)?|确认好后?|看完后?|排查完后?|有结果后?|仔细看完|在群里|再|看下|看一下|查下|查一下|核对下|核对一下|确认下|确认一下|跟进下|跟进一下|了解下|了解一下|问下|问一下|研究下|研究一下|排查下|排查一下|测试下|测一下|处理下|处理一下|关注下|留意下|回复你?|回你|同步(?:大家|你)?|反馈(?:大家|你)?|告诉你?|哈|啊|呀|吧|呢|[，,。！!~～\s])+$/i;

const EXPLICIT_UNCERTAINTY_RE =
  /(?:不太清楚|不清楚|不太确定|不确定|不知道|暂不清楚|暂不确定|暂时不清楚|暂时不确定|没找到|未找到|暂未找到|查不到|没查到|暂无明确(?:答案|结论)|没有明确(?:答案|结论)|帮不上|不太了解|不了解这块|不太熟悉|无法确认|不好判断|待进一步确认|目前无法确定)/;

const CONCRETE_EVIDENCE_RE =
  /(?:[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|go|py|java|kt|rs|cpp|cc|c|h|cs|json|yaml|yml|md|sql|sh|ps1|bat|xml|gradle|lua|proto)(?::\d+)?|\br\d{4,}\b|https?:\/\/|[a-z]+[A-Z][A-Za-z0-9_]{2,}|`[^`]+`|\d+\s*(?:ms|%|MB|GB|KB|行|点半?|分钟|小时|秒|个包|丢包))/;

/**
 * Detect whether a drafted reply is empty, a pure deferral/acknowledgment filler
 * ("收到，我先看一下，稍后回复你"), or an explicit "I don't know / not found" reply
 * lacking concrete factual evidence.
 */
export function isUncertainOrFillerReply(reply: string): boolean {
  const clean = reply.replace(/\s+/g, " ").trim();
  if (!clean) return true;

  if (clean.length <= 56 && PURE_DEFERRAL_OR_ACK_RE.test(clean)) {
    return true;
  }

  if (clean.length <= 80 && EXPLICIT_UNCERTAINTY_RE.test(clean) && !CONCRETE_EVIDENCE_RE.test(clean)) {
    return true;
  }

  return false;
}

/**
 * Enforce the reply strategy:
 * "If someone is NOT explicitly asking you, AND you also do NOT have a clear answer, do not reply."
 */
export function shouldSuppressUnaddressedReply(input: {
  explicitlyAddressedToMe?: boolean;
  allowSilentSkip?: boolean;
  shouldNotify: boolean;
  hasClearAnswer?: boolean;
  suggestedReply: string;
  reason?: string;
}): { suppress: boolean; reason: string } {
  if (input.allowSilentSkip === false) {
    return { suppress: false, reason: "" };
  }
  if (input.explicitlyAddressedToMe !== false) {
    return { suppress: false, reason: "" };
  }

  if (!input.shouldNotify) {
    return {
      suppress: true,
      reason: input.reason?.trim() || "非明确提问且无需回复",
    };
  }

  if (input.hasClearAnswer === false) {
    return {
      suppress: true,
      reason: input.reason?.trim() || "非明确提问且暂无明确答案，无需回复",
    };
  }

  if (isUncertainOrFillerReply(input.suggestedReply)) {
    return {
      suppress: true,
      reason: "非明确提问且暂无明确答案（已跳过敷衍/不确定草稿），无需回复",
    };
  }

  return { suppress: false, reason: "" };
}
