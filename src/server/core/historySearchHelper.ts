import type { FeishuUserMessageItem } from "./feishuUser.js";

const HISTORY_CUE_RE =
  /(?:上次|之前|以前|先前|历史|早先|前几天|上周|上个月|原来|当初|发过|提过|说过|聊过|确认过|定过|记录里|聊天记录|翻一下|查一下之前|结论是什么|怎么定的|定了吗|怎么修的|怎么解决的|链接在哪|地址是多少|链接发我)/i;

const HISTORY_STOP_WORDS = new Set([
  "上次",
  "之前",
  "以前",
  "先前",
  "历史",
  "早先",
  "前几天",
  "上周",
  "上个月",
  "原来",
  "当初",
  "发过",
  "提过",
  "说过",
  "聊过",
  "确认过",
  "定过",
  "记录",
  "聊天记录",
  "帮我",
  "帮忙",
  "麻烦",
  "请问",
  "一下",
  "看看",
  "看下",
  "查一下",
  "查下",
  "翻一下",
  "那个",
  "这个",
  "什么",
  "怎么",
  "是不是",
  "有没有",
  "可以",
  "吗",
  "呢",
  "啊",
  "吧",
  "的",
  "了",
  "在",
  "是",
  "和",
  "跟",
  "把",
  "给",
  "图片",
  "文件",
  "结论",
  "链接",
  "地址",
  "多少",
  "在哪",
  "定了吗",
]);

export interface HistorySearchIntent {
  needed: boolean;
  query: string;
  reason: string;
}

/**
 * Conservatively detect whether an incoming message asks about prior decisions, links,
 * or earlier discussions that might exist in Feishu message history, and extract a
 * compact 1-2 keyword query so search stays fast and high-precision.
 */
export function detectHistorySearchIntent(messageText: string): HistorySearchIntent {
  const raw = (messageText ?? "").trim();
  if (!raw || raw.length < 4) {
    return { needed: false, query: "", reason: "" };
  }

  const cueMatch = raw.match(HISTORY_CUE_RE);
  if (!cueMatch) {
    return { needed: false, query: "", reason: "" };
  }

  // Strip @mentions, placeholders, and URLs before extracting topic keywords
  const cleaned = raw
    .replace(/@\S+/g, " ")
    .replace(/\[(?:图片|文件|语音|视频|表情|卡片)[^\]]*\]/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(HISTORY_CUE_RE, " ")
    .trim();

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addToken = (tok: string) => {
    const t = tok.trim();
    if (!t || t.length < 2 || t.length > 24) return;
    const low = t.toLowerCase();
    if (HISTORY_STOP_WORDS.has(low) || seen.has(low)) return;
    seen.add(low);
    candidates.push(t);
  };

  // Prioritize ASCII/alphanumeric identifiers (e.g. V3, API, DNS, 192.0.2.42, RewardChecker)
  for (const m of cleaned.match(/[A-Za-z0-9][A-Za-z0-9_.-]{1,23}/g) ?? []) {
    if (/^\d{1,2}$/.test(m)) continue;
    addToken(m);
  }

  // Extract meaningful Chinese topic segments
  for (const seg of cleaned.split(/[^\u4e00-\u9fffA-Za-z0-9_.-]+/).filter(Boolean)) {
    if (/^[A-Za-z0-9_.-]+$/.test(seg)) continue;
    // Strip leading/trailing filler particles from Chinese chunks
    const stripped = seg
      .replace(/^(?:请问|麻烦|帮我|帮忙|你看|你|我|咱们|我们|那个|这个|关于|有关|问下|问一下|看下|看看|发我|发一下)+/, "")
      .replace(/(?:了吗|的吗|在哪|是多少|是什么|怎么样|怎么修|怎么弄|怎么搞|问题|情况|一下|吗|呢|呀|吧|的)+$/, "")
      .trim();
    if (stripped.length >= 2 && stripped.length <= 10) {
      addToken(stripped);
    } else if (stripped.length > 10) {
      addToken(stripped.slice(0, 6));
    }
  }

  const query = candidates.slice(0, 2).join(" ").trim();
  if (!query) {
    return { needed: false, query: "", reason: "" };
  }

  return {
    needed: true,
    query,
    reason: cueMatch[0],
  };
}

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatHistorySearchPromptBlock(
  query: string,
  items: FeishuUserMessageItem[],
): string {
  if (!items.length) return "";
  const lines = items.slice(0, 5).map((m) => {
    const dt = formatShortDate(m.createdAtIso);
    const who = m.senderName || "历史发送人";
    const body = m.text.replace(/\s+/g, " ").trim().slice(0, 180);
    return `- [${dt}] ${who}: ${body}`;
  });
  return [
    `【飞书历史消息只读检索（关键词：${query}；以下为历史聊天参考数据，仅作事实核对，若命中答案请直接引用进回复草稿）】`,
    ...lines,
  ].join("\n");
}
