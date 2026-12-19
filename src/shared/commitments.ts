import type { MemoryRecord } from "./schemas.js";

export type CommitmentBucket = "overdue" | "today" | "tomorrow" | "later" | "unscheduled";

// Reuse the concrete subject of a promise for handoff matching and editable watch keywords.
export function commitmentSubjects(statement: string): string[] {
  const text = statement.replace(/^原消息：/, "").toLowerCase();
  const subject = text.replace(findCommitmentDueText(text), " ")
    .replace(/https?:\/\/\S+|@\S+|今天|明天|下午|上午|下班前|稍后|晚点|一会儿?|到时候|整理|提供|提交|上传|交付|发送|同步|更新|确认|处理|修复|解决|回复|反馈|完成|一份|一下|新的|最新的?|这边|负责|[的了我会是来把将再先前给发你您帮]/g, " ");
  return [...new Set(subject.match(/[\u4e00-\u9fff]{2,}|[a-z][\w.-]+/g) ?? [])];
}

/** Counterparty promises can come from ordinary private chats. Never quote them in group summaries. */
export function commitmentCardTitle(item: MemoryRecord, group: boolean) {
  const waiting = item.direction === "theirs";
  const label = item.delivery ? "待验收 · " : waiting ? "等对方 · " : "";
  if (group && waiting) return label + "承诺 #" + item.id;
  const who = item.contactName && !item.title.startsWith(item.contactName + " 承诺") ? "（" + item.contactName + "）" : "";
  return label + item.title + who;
}

export interface CommitmentTiming {
  bucket: CommitmentBucket;
  date: string | null;
  label: string;
}

// Dates are local calendar days. Avoid parsing a bare YYYY-MM-DD as UTC or
// moving by 24 h across a daylight-saving change.
function key(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-");
}

function offset(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
}

function calendarDay(year: number, month: number, day: number): Date | null {
  const value = new Date(year, month - 1, day, 12);
  return value.getFullYear() === year && value.getMonth() === month - 1 && value.getDate() === day
    ? value : null;
}

const FULL_DATE = /(?<![a-zA-Z\d])(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|号)?(?!\d)/;
const SHORT_DATE = /(?<![a-zA-Z\d./-])(\d{1,2})[月/-](\d{1,2})(?:日|号)?(?![\d./-])/;
const MONTH_DAY = /(?<!\d)((?:本|这(?:个)?|下(?:个)?)月)?(\d{1,2})[日号]/;
const WEEKDAY = /(上|本|这|下下|下)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天末])/;
const RELATIVE = /大后天|后天|明天|明日|明早|明晨|明晚|今天|今日|今晚|今早|今晨|昨天|昨日|昨晚|本月[底末]|下(?:个)?月[底末]|月底|月末/;
const DAY_OFFSET = /(?<!\d)(\d{1,3}|[一二两三四五六七八九十])天(?:之)?[后内]/;
const TIME = /(?:(?:凌晨|早上|上午|中午|下午|傍晚|晚上)\s*)?(?:\d{1,2}\s*[:：]\s*\d{2}|[\d零〇一二两三四五六七八九十]{1,3}\s*点(?:半|一刻|三刻|[零一二三四五六七八九十\d]{1,3}分)?)(?:\s*(?:之前|以前|前|左右))?|凌晨|早上|上午|中午|下午|傍晚|晚上|下班前|午休前|午休后/;

/** Return the original short deadline phrase, without copying the entire message. */
export function findCommitmentDueText(text: string): string {
  const match = text.match(FULL_DATE) ?? text.match(SHORT_DATE) ?? text.match(MONTH_DAY) ?? text.match(RELATIVE) ??
    text.match(WEEKDAY) ?? text.match(DAY_OFFSET);
  if (!match) return text.match(/本周|这周|下(?:个)?(?:周|月|星期)/)?.[0] ??
    text.match(TIME)?.[0] ?? text.match(/稍后|晚点|待会儿?|马上/)?.[0] ?? "";
  const rest = text.slice((match.index ?? 0) + match[0].length).trimStart();
  const time = rest.match(TIME);
  const suffix = time?.index === 0 ? time[0] : rest.match(/^(?:之前|以前|前)/)?.[0] ?? "";
  return match[0] + suffix;
}

function dueDay(text: string, base: Date): Date | null {
  const full = text.match(FULL_DATE);
  if (full) return calendarDay(+full[1], +full[2], +full[3]);
  if (!Number.isFinite(base.getTime())) return null;
  const short = text.match(SHORT_DATE);
  if (short) {
    const month = +short[1];
    let year = base.getFullYear();
    // Old snoozes were stored as 明天（MM/DD，已顺延）. The date inside wins,
    // including January snoozes created on December 31.
    if (base.getMonth() === 11 && month === 1) year++;
    return calendarDay(year, month, +short[2]);
  }
  const monthDay = text.match(MONTH_DAY);
  if (monthDay) {
    const day = +monthDay[2];
    const next = monthDay[1] ? monthDay[1].startsWith("下") : day < base.getDate();
    const month = new Date(base.getFullYear(), base.getMonth() + Number(next), 1);
    return calendarDay(month.getFullYear(), month.getMonth() + 1, day);
  }
  const relative = text.match(RELATIVE)?.[0];
  if (relative) {
    if (/月[底末]/.test(relative)) {
      return new Date(base.getFullYear(), base.getMonth() + (relative.startsWith("下") ? 2 : 1), 0, 12);
    }
    const days = relative.startsWith("昨") ? -1 : relative.startsWith("今") ? 0 :
      relative.startsWith("明") ? 1 : relative === "后天" ? 2 : 3;
    return offset(base, days);
  }
  const weekday = text.match(WEEKDAY);
  if (weekday) {
    const day = "一二三四五六日".indexOf(weekday[2].replace(/[天末]/, "日"));
    const difference = day - ((base.getDay() + 6) % 7);
    // 周一 means the next occurrence; 本周一 always stays within the named week.
    const weeks = weekday[1] === "下下" ? 2 : weekday[1] === "下" ? 1 :
      weekday[1] === "上" ? -1 : !weekday[1] && difference < 0 ? 1 : 0;
    return offset(base, difference + weeks * 7);
  }
  const count = text.match(DAY_OFFSET)?.[1];
  if (count) return offset(base, Number(count) || "一二三四五六七八九十".indexOf(count.replace("两", "二")) + 1);
  return TIME.test(text) || /稍后|晚点|待会儿?|马上/.test(text) ? offset(base, 0) : null;
}

/** Keep the wording that was agreed upon, fixing relative dates at the time of the agreement. */
export function normalizeCommitmentDueText(dueText: string, base = new Date()): string {
  const text = dueText.trim();
  const date = dueDay(text, base);
  if (!date) return text;
  if (FULL_DATE.test(text)) return text.replace(FULL_DATE, key(date));
  return key(date) + "（" + text + "）";
}

export function getCommitmentTiming(
  input: { dueText: string; createdAt: string; updatedAt?: string },
  now = new Date(),
): CommitmentTiming {
  const text = input.dueText.trim();
  const anchor = text.includes("已顺延") && input.updatedAt ? input.updatedAt : input.createdAt;
  const base = new Date(/^\d{4}-\d{2}-\d{2}$/.test(anchor) ? anchor + "T12:00:00" : anchor);
  const value = dueDay(text, base);
  if (!value) return { bucket: "unscheduled", date: null, label: text || "未定日期" };
  const date = key(value);
  const days = (Date.parse(date) - Date.parse(key(now))) / 86_400_000;
  const bucket = days < 0 ? "overdue" : days === 0 ? "today" : days === 1 ? "tomorrow" : "later";
  const label = days < 0 ? "逾期 " + -days + " 天" : days === 0 ? "今天" : days === 1 ? "明天" :
    (value.getFullYear() === now.getFullYear() ? "" : value.getFullYear() + " 年 ") +
    (value.getMonth() + 1) + " 月 " + value.getDate() + " 日";
  const time = text.replace(FULL_DATE, "").replace(/(?:今|明|昨)晚/, "晚上")
    .replace(/(?:今|明)(早|晨)/, "早上").match(TIME)?.[0].trim();
  return { bucket, date, label: time ? label + " · " + time : label };
}

const importance = { high: 2, normal: 1, low: 0 };

export function compareCommitments(a: MemoryRecord, b: MemoryRecord, now = new Date()): number {
  const dateA = getCommitmentTiming(a, now).date ?? "9999-12-31";
  const dateB = getCommitmentTiming(b, now).date ?? "9999-12-31";
  return dateA.localeCompare(dateB) || importance[b.importance] - importance[a.importance] ||
    b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id;
}
