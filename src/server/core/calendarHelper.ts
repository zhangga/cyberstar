import type { FeishuCalendarEventItem } from "../../shared/schemas.js";

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

const SCHEDULING_PATTERNS: Array<{ re: RegExp; label: string; minDays: number }> = [
  { re: /(?:下周|下礼拜|下星期|next\s+week)/i, label: "下周排期", minDays: 7 },
  { re: /(?:本周|这周|这星期|周[一二三四五六日天]|星期[一二三四五六日天]|后天)/i, label: "近日排期", minDays: 5 },
  { re: /(?:明天|明早|明晚|明日|tomorrow)/i, label: "明日日程", minDays: 3 },
  { re: /(?:今天|今日|今早|今晚|上午|下午|中午|晚上|today)/i, label: "今日时间", minDays: 2 },
  {
    re: /(?:有空|方便吗|方便不|什么时候|几点|约一下|约个|约会|开会|会议|评审|对齐|同步一下|拉个会|碰一下|过一下|聊一下|1on1|1v1|日程|排期|时间段|meeting|schedule|available|calendar|free\s+slot|sync\s+up)/i,
    label: "时间/会议询问",
    minDays: 3,
  },
];

export interface SchedulingIntent {
  needed: boolean;
  lookaheadDays: number;
  matchedLabels: string[];
}

/**
 * Detect whether an incoming Feishu message asks about availability, meetings,
 * or scheduling so we only query the user's calendar when genuinely relevant.
 */
export function detectSchedulingIntent(messageText: string): SchedulingIntent {
  const text = (messageText ?? "").trim();
  if (!text) return { needed: false, lookaheadDays: 0, matchedLabels: [] };

  const matchedLabels: string[] = [];
  let lookaheadDays = 0;

  // Require either an explicit scheduling/meeting keyword OR a time reference paired with a question/request
  const hasExplicitAction =
    /(?:有空|方便|什么时候|几点|约一下|约个|开会|会议|评审|对齐|同步|拉个会|碰一下|过一下|聊一下|1on1|1v1|日程|排期|时间|meeting|schedule|available|calendar|sync|review|slot|free)/i.test(
      text,
    );

  for (const rule of SCHEDULING_PATTERNS) {
    if (rule.re.test(text)) {
      matchedLabels.push(rule.label);
      if (rule.minDays > lookaheadDays) lookaheadDays = rule.minDays;
    }
  }

  // Pure casual mention like "今天天气不错" without any time/meeting/question cue should NOT hit calendar
  if (!hasExplicitAction) {
    const hasClockOrQuestion =
      /(?:\d{1,2}\s*[点:：]\s*(?:\d{2}|半)?)|(?:吗|么|？|\?|行不行|可以不|能不能)/.test(text);
    if (!hasClockOrQuestion || matchedLabels.length === 0) {
      return { needed: false, lookaheadDays: 0, matchedLabels: [] };
    }
  }

  if (matchedLabels.length === 0) {
    return { needed: false, lookaheadDays: 0, matchedLabels: [] };
  }

  return {
    needed: true,
    lookaheadDays: Math.max(2, Math.min(7, lookaheadDays || 3)),
    matchedLabels,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatWeekdayZh(d: Date): string {
  return WEEKDAY_ZH[d.getDay()] ?? "";
}

function formatHHMM(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function parseHHMMToMs(dayStart: Date, hhmm: string, fallbackH: number, fallbackM: number): number {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  const h = m ? Math.min(23, Math.max(0, Number.parseInt(m[1], 10))) : fallbackH;
  const min = m ? Math.min(59, Math.max(0, Number.parseInt(m[2], 10))) : fallbackM;
  return new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate(), h, min, 0, 0).getTime();
}

export interface DayFreeBusySummary {
  dateLabel: string;
  weekdayLabel: string;
  relativeLabel: string;
  allDay: string[];
  busy: Array<{ start: string; end: string; summary: string }>;
  free: Array<{ start: string; end: string }>;
}

/**
 * Compute busy intervals and >= 30-minute free windows for a specific local day.
 * For today, free windows begin no earlier than `now` (rounded up to next 10-minute mark).
 */
export function computeDayFreeBusy(
  events: FeishuCalendarEventItem[],
  dayDate: Date,
  opts: {
    now?: Date;
    workStart?: string;
    workEnd?: string;
    minFreeMinutes?: number;
  } = {},
): DayFreeBusySummary {
  const now = opts.now ?? new Date();
  const dayStart = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), 0, 0, 0, 0);
  const dayEndMs = dayStart.getTime() + 86_400_000;
  const workStartMs = parseHHMMToMs(dayStart, opts.workStart || "09:30", 9, 30);
  const workEndMs = parseHHMMToMs(dayStart, opts.workEnd || "19:00", 19, 0);
  const minFreeMs = Math.max(15, opts.minFreeMinutes ?? 30) * 60_000;

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const diffDays = Math.round((dayStart.getTime() - todayStart.getTime()) / 86_400_000);
  const relativeLabel =
    diffDays === 0 ? "今日" : diffDays === 1 ? "明日" : diffDays === 2 ? "后日" : "";

  const allDay: string[] = [];
  const timedEvents: Array<{ startMs: number; endMs: number; summary: string }> = [];

  for (const ev of events) {
    if (ev.status === "cancelled") continue;
    if (ev.endMs <= dayStart.getTime() || ev.startMs >= dayEndMs) continue;
    if (ev.isAllDay) {
      allDay.push(ev.summary || "全天日程");
      continue;
    }
    const clippedStart = Math.max(ev.startMs, dayStart.getTime());
    const clippedEnd = Math.min(ev.endMs, dayEndMs);
    if (clippedEnd <= clippedStart) continue;
    timedEvents.push({
      startMs: clippedStart,
      endMs: clippedEnd,
      summary: ev.summary || "已安排会议",
    });
  }

  timedEvents.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const busy = timedEvents.map((e) => ({
    start: formatHHMM(e.startMs),
    end: formatHHMM(e.endMs),
    summary: e.summary,
  }));

  // Compute free windows inside [effectiveStart, workEndMs]
  let effectiveStart = workStartMs;
  if (diffDays === 0) {
    // Round up `now` to next 10-minute boundary so we never propose a past slot
    const roundedNow = Math.ceil(now.getTime() / (10 * 60_000)) * (10 * 60_000);
    effectiveStart = Math.max(workStartMs, roundedNow);
  }

  const free: Array<{ start: string; end: string }> = [];
  if (effectiveStart < workEndMs) {
    // Merge overlapping busy intervals clipped to [effectiveStart, workEndMs]
    const merged: Array<[number, number]> = [];
    for (const ev of timedEvents) {
      const s = Math.max(ev.startMs, effectiveStart);
      const e = Math.min(ev.endMs, workEndMs);
      if (e <= s) continue;
      if (merged.length === 0 || s > merged[merged.length - 1][1]) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      }
    }

    let cursor = effectiveStart;
    for (const [bStart, bEnd] of merged) {
      if (bStart - cursor >= minFreeMs) {
        free.push({ start: formatHHMM(cursor), end: formatHHMM(bStart) });
      }
      cursor = Math.max(cursor, bEnd);
    }
    if (workEndMs - cursor >= minFreeMs) {
      free.push({ start: formatHHMM(cursor), end: formatHHMM(workEndMs) });
    }
  }

  return {
    dateLabel: `${pad2(dayStart.getMonth() + 1)}/${pad2(dayStart.getDate())}`,
    weekdayLabel: formatWeekdayZh(dayStart),
    relativeLabel,
    allDay,
    busy,
    free,
  };
}

/**
 * Format a compact multi-day Chinese schedule block for AI draft generation.
 */
export function formatCalendarPromptBlock(
  events: FeishuCalendarEventItem[],
  opts: {
    now?: Date;
    lookaheadDays?: number;
    workStart?: string;
    workEnd?: string;
  } = {},
): string {
  const now = opts.now ?? new Date();
  const days = Math.max(1, Math.min(7, opts.lookaheadDays ?? 3));
  const nowDateStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}（${formatWeekdayZh(now)}）${pad2(now.getHours())}:${pad2(now.getMinutes())}`;

  const lines: string[] = [
    "【我的飞书日程与空闲时段（只读参考；若对方询问时间/约会/评审，请结合以下真实日程直接给出具体可用时段，不要编造未列出的会议）】",
    `当前时间：${nowDateStr}`,
  ];

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  for (let i = 0; i < days; i += 1) {
    const dayDate = new Date(todayStart.getTime() + i * 86_400_000);
    const info = computeDayFreeBusy(events, dayDate, {
      now,
      workStart: opts.workStart,
      workEnd: opts.workEnd,
    });
    const prefix = info.relativeLabel
      ? `${info.relativeLabel} ${info.dateLabel}（${info.weekdayLabel}）`
      : `${info.dateLabel}（${info.weekdayLabel}）`;
    const allDayPart = info.allDay.length > 0 ? `全天：${info.allDay.slice(0, 3).join("、")}；` : "";
    const busyPart =
      info.busy.length > 0
        ? `已有日程：${info.busy
            .slice(0, 6)
            .map((b) => `${b.start}-${b.end} ${b.summary.slice(0, 20)}`)
            .join("、")}`
        : "暂无会议安排";
    const freePart =
      info.free.length > 0
        ? `空闲时段：${info.free.map((f) => `${f.start}-${f.end}`).join("、")}`
        : "工作时段已排满或已过";
    lines.push(`- ${prefix}：${allDayPart}${busyPart}｜${freePart}`);
  }

  return lines.join("\n");
}

/**
 * Format compact today-event lines for the Morning Briefing card.
 */
export function formatBriefingEventLines(
  events: FeishuCalendarEventItem[],
  now = new Date(),
): string[] {
  const info = computeDayFreeBusy(events, now, { now });
  const lines: string[] = [];
  for (const title of info.allDay.slice(0, 3)) {
    lines.push(`📆 **全天** · ${title}`);
  }
  for (const b of info.busy.slice(0, 8)) {
    lines.push(`🕒 **${b.start}–${b.end}** · ${b.summary}`);
  }
  return lines;
}
