export interface FeishuReactionPreset {
  emojiType: string;
  emoji: string;
  label: string;
  usage: string;
}

/**
 * Curated official Feishu IM reaction emoji_type codes (exact case-sensitive enum names).
 * Kept in a zero-dependency shared module so frontend bundles never pull in server Zod schemas.
 */
export const FEISHU_REACTION_PRESETS: readonly FeishuReactionPreset[] = [
  { emojiType: "Get", emoji: "☑️", label: "收到", usage: "已阅/收到通知/同步确认" },
  { emojiType: "THUMBSUP", emoji: "👍", label: "赞", usage: "赞同/点赞/做得好/收到" },
  { emojiType: "OK", emoji: "👌", label: "OK", usage: "好的/没问题/同意" },
  { emojiType: "OnIt", emoji: "👀", label: "在看", usage: "正在看/马上跟进处理" },
  { emojiType: "DONE", emoji: "✅", label: "搞定", usage: "已完成/已处理完毕" },
  { emojiType: "THANKS", emoji: "🙏", label: "感谢", usage: "谢谢/辛苦了/麻烦了" },
  { emojiType: "LGTM", emoji: "🚀", label: "LGTM", usage: "代码/方案/评审通过" },
  { emojiType: "JIAYI", emoji: "➕", label: "+1", usage: "附议/同意大家意见" },
  { emojiType: "APPLAUSE", emoji: "👏", label: "鼓掌", usage: "恭喜/好消息/干得漂亮" },
  { emojiType: "HEART", emoji: "❤️", label: "比心", usage: "暖心/感谢关心/鼓励" },
  { emojiType: "OneSecond", emoji: "⏳", label: "稍等", usage: "稍等片刻/马上来看" },
  { emojiType: "SALUTE", emoji: "🫡", label: "敬礼", usage: "收到安排/马上执行" },
  { emojiType: "PARTY", emoji: "🎉", label: "庆祝", usage: "上线成功/喜讯庆祝" },
  { emojiType: "SMILE", emoji: "😊", label: "微笑", usage: "友好寒暄/打招呼" },
  { emojiType: "Typing", emoji: "⌨️", label: "敲键盘", usage: "正在处理/触发副驾捞回已读消息" },
  { emojiType: "Pin", emoji: "📌", label: "标记", usage: "标记待处理/重点关注" },
] as const;

const REACTION_ALIAS_MAP: Record<string, string> = {
  get: "Get",
  收到: "Get",
  thumbsup: "THUMBSUP",
  thumbs_up: "THUMBSUP",
  "👍": "THUMBSUP",
  赞: "THUMBSUP",
  点赞: "THUMBSUP",
  ok: "OK",
  "👌": "OK",
  好的: "OK",
  onit: "OnIt",
  on_it: "OnIt",
  "👀": "OnIt",
  在看: "OnIt",
  done: "DONE",
  checkmark: "DONE",
  "✅": "DONE",
  搞定: "DONE",
  完成: "DONE",
  thanks: "THANKS",
  thanksface: "THANKS",
  "🙏": "THANKS",
  感谢: "THANKS",
  谢谢: "THANKS",
  lgtm: "LGTM",
  jiayi: "JIAYI",
  "+1": "JIAYI",
  applause: "APPLAUSE",
  clap: "APPLAUSE",
  "👏": "APPLAUSE",
  heart: "HEART",
  "❤️": "HEART",
  onesecond: "OneSecond",
  "⏳": "OneSecond",
  salute: "SALUTE",
  saluteface: "SALUTE",
  "🫡": "SALUTE",
  party: "PARTY",
  "🎉": "PARTY",
  smile: "SMILE",
  "😊": "SMILE",
  typing: "Typing",
  "⌨️": "Typing",
  敲键盘: "Typing",
  打字: "Typing",
  pin: "Pin",
  "📌": "Pin",
  标记: "Pin",
};

export function normalizeFeishuEmojiType(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const exact = FEISHU_REACTION_PRESETS.find((p) => p.emojiType === s);
  if (exact) return exact.emojiType;
  const ci = FEISHU_REACTION_PRESETS.find((p) => p.emojiType.toLowerCase() === s.toLowerCase());
  if (ci) return ci.emojiType;
  const alias = REACTION_ALIAS_MAP[s.toLowerCase()] ?? REACTION_ALIAS_MAP[s];
  return alias ?? "";
}

export function getFeishuReactionPreset(emojiType: string): FeishuReactionPreset | null {
  const norm = normalizeFeishuEmojiType(emojiType);
  if (!norm) return null;
  return FEISHU_REACTION_PRESETS.find((p) => p.emojiType === norm) ?? null;
}
