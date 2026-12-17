/** Counts only. No chat content, contacts, identifiers or user-supplied strings. */
export interface ValueMetrics {
  saved: number;         // estimated work: adopted + edited × .5 + reactions × .3 + ai
  adopted: number;       // accepted verbatim
  edited: number;
  reactions: number;
  ai: number;
  handled: number;       // eligible drafts with an outcome, including dismissals
  adoptionRate: number | null;
  avoided: number;       // deferred minus digest cards
  eligible: number;      // immediate + deferred with known outcomes
  immediate: number;
  deferred: number;
  low: number;
  focus: number;
  habit: number;
  policy: number;
  digestCards: number;
  compressionRate: number | null;
  filtered: number;
  recovered: number;
  recoveryRate: number | null;
  captured: number;      // commitments captured automatically
  due: number;
  onTime: number;
  onTimeRate: number | null;
  afterReminder: number; // done within 24h of an actual reminder
  rescued: number;       // overdue completions after a reminder
  helped: number;        // explicit feedback
}
export interface ValueDay extends ValueMetrics {
  date: string; // YYYY-MM-DD, local
  tracked: boolean;
}
export interface ValueReport {
  startedOn: string;
  today: ValueDay;
  /** Oldest first. Each period includes today, even on a partial first day. */
  week: { days: ValueDay[]; total: ValueMetrics };
  month: { days: ValueDay[]; total: ValueMetrics };
}

/** Keep the preview and delivered card aligned even when only part of the
 * first five-day block has been observed. */
export function recapTrendRows(days: ValueDay[], step: 1 | 5) {
  const rows = [];
  const label = (day: ValueDay) => day.date.slice(5).replace("-", "/");
  for (let i = 0; i < days.length; i += step) {
    const group = days.slice(i, i + step).filter(day => day.tracked);
    if (!group.length) continue;
    const range = group.length === 1 ? label(group[0]) : label(group[0]) + "–" + label(group[group.length - 1]);
    const sum = (key: "saved" | "avoided" | "afterReminder") => group.reduce((n, day) => n + day[key], 0);
    rows.push({ range, saved: Number(sum("saved").toFixed(1)), avoided: sum("avoided"), afterReminder: sum("afterReminder") });
  }
  return rows;
}
