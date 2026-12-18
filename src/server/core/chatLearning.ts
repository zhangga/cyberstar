import { normalizeReplyText } from "../../shared/replyTag.js";
import type { ConfigManager } from "../config.js";
import type { Storage } from "../storage.js";
import { parseAiCommandText } from "./aiCommandRunner.js";
import type { FeishuUserChatItem, FeishuUserMessageItem } from "./feishuUser.js";
import { isHabitGroupExempt } from "./replyHabits.js";
import { redactSecrets } from "./security.js";

/** Exclude common secrets and attachment placeholders before writing style examples. */
export function suitableStyleText(text: string, commandPrefix?: string): boolean {
  return /\p{L}/u.test(text) && !/(?:https?:\/\/|\[图片|\[文件|\[合并转发|\[动画表情|\[语音|\[视频|\[位置|验证码|密码|口令|密钥|\b(?:otp|password|token|api[_ -]?key)\b|\d{7,})/i.test(text)
    && redactSecrets(text) === text && !parseAiCommandText(text).matched
    && !parseAiCommandText(text, commandPrefix).matched;
}

/** Use only the scanner's existing window. No history, model, or network request. */
export function learnFromChat(
  storage: Storage, config: ConfigManager, chat: FeishuUserChatItem,
  messages: FeishuUserMessageItem[], selfId: string,
): number {
  const { feishuCopilot: cfg, aiCommand } = config.config;
  const { chatId, chatType } = chat;
  if (!selfId || !chatId || chatId.startsWith("sim_") || chat.isMuted || chat.p2pTargetId === selfId ||
      cfg.ignoredChatIds.some(id => id.trim() === chatId) ||
      (chatType === "group" ? !cfg.includeGroups : !cfg.includeP2P)) return 0;
  const now = Date.now();
  if (!messages.some(m => m.senderId === selfId)) return 0;
  const since = Math.max(config.chatLearningSince, storage.chatLearningResumedAt(chatId), now - cfg.lookbackMinutes * 60_000);
  const usable = (m: FeishuUserMessageItem) =>
    m.chatId === chatId && m.messageId && !m.messageId.startsWith("sim_") && !m.deleted &&
    m.senderType === "user" && m.senderId && m.createdAtMs >= since && m.createdAtMs <= now &&
    (m.msgType === "text" || m.msgType === "post") && !m.images?.length && !m.files?.length;

  const fresh = messages.filter(m => m.senderId === selfId && usable(m) &&
    !storage.hasReplySampleBySourceMessageId(m.messageId));
  if (!fresh.length || (chatType === "group" && isHabitGroupExempt(storage, chatId))) return 0;
  const openId = chatType === "p2p" ? chat.p2pTargetId : "";
  const profile = storage.findContactProfile({ chatId, openId, chatType, contactName: chat.name });
  if (profile && !profile.autoDistillEnabled) return 0;
  const contactName = profile?.contactName || chat.name || chatId;
  const isCopilot = storage.copilotReplyMatcher(chatId, cfg.aiGeneratedTagText);
  const seen = new Set<string>();
  const candidates = [];
  for (const own of fresh) {
    const text = own.text.trim();
    if (text.length < 2 || text.length > 180 || isCopilot(own.messageId, text, own.createdAtMs) ||
        !suitableStyleText(text, aiCommand.prefix)) continue;
    const key = normalizeReplyText(text);
    if (!key || seen.has(key)) continue;
    // A group message may answer any of several parallel discussions. Only an
    // explicit quote can supply a parent. DMs also allow an adjacent turn.
    const previous = messages[messages.indexOf(own) - 1];
    const parent = own.parentId ? messages.find(m => m.messageId === own.parentId) :
      chatType === "p2p" && !own.threadId && !own.rootId && !previous?.threadId && !previous?.rootId &&
        previous && own.createdAtMs - previous.createdAtMs <= 60 * 60_000 ? previous : undefined;
    let incomingText = "";
    if (parent && usable(parent) && parent.senderId !== selfId && parent.createdAtMs < own.createdAtMs &&
        (!openId || parent.senderId === openId) && suitableStyleText(parent.text, aiCommand.prefix)) {
      incomingText = parent.text.trim().slice(0, 160);
    }
    // Standalone updates carry wording only. Avoid collecting isolated acknowledgements.
    if (!incomingText && key.length < 5) continue;
    seen.add(key);
    candidates.push({
      sourceMessageId: own.messageId, createdAt: new Date(own.createdAtMs).toISOString(),
      incomingText, finalReply: text,
    });
  }
  if (!candidates.length) return 0;
  candidates.sort((a, b) => Number(!!b.incomingText) - Number(!!a.incomingText) ||
    b.createdAt.localeCompare(a.createdAt));
  return storage.saveChatSamples({ chatId, chatType, chatName: chat.name, contactName, openId }, candidates);
}
