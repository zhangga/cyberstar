import type { DatabaseSync } from "node:sqlite";
import type { AiCommandRecord, CopilotDraftRecord, MemoryRecord } from "../../shared/schemas.js";
import type { ValueDay, ValueMetrics, ValueReport } from "../../shared/valueReport.js";
import { getCommitmentTiming } from "../../shared/commitments.js";

export type Decision = "immediate" | "low" | "focus" | "habit" | "policy" | "filtered" | "recall";
export type Outcome = "adopted" | "edited" | "reactions" | "ai" | "manual" | "reply" | "dismissed" | "undo";
type Kind = "route" | "filtered" | "notification" | "outcome" | "standalone" |
  "captured" | "deadline" | "reminder" | "done" | "helped";
type Event = { kind: Kind; detail: string; flag: number; happened_at: number; day: string };

function localDay(date: Date, offset = 0): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 12);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}

function empty(): ValueMetrics {
  return {
    saved: 0, adopted: 0, edited: 0, reactions: 0, ai: 0, handled: 0, adoptionRate: null,
    avoided: 0, eligible: 0, immediate: 0, deferred: 0, low: 0, focus: 0, habit: 0, policy: 0,
    digestCards: 0, compressionRate: null, filtered: 0, recovered: 0, recoveryRate: null,
    captured: 0, due: 0, onTime: 0, onTimeRate: null, afterReminder: 0, rescued: 0, helped: 0,
  };
}

function ratio(numerator: number, denominator: number) {
  return denominator ? Math.round(numerator * 1000 / denominator) / 10 : null;
}

function calculate(m: ValueMetrics) {
  m.saved = (m.adopted * 10 + m.edited * 5 + m.reactions * 3 + m.ai * 10) / 10;
  m.deferred = m.low + m.focus + m.habit + m.policy;
  m.eligible = m.deferred + m.immediate;
  m.avoided = m.deferred - m.digestCards;
  m.adoptionRate = ratio(m.adopted + m.edited, m.handled);
  m.compressionRate = ratio(m.avoided, m.eligible);
  m.recoveryRate = ratio(m.recovered, m.filtered);
  m.onTimeRate = ratio(m.onTime, m.due);
  return m;
}

function period(days: ValueDay[]) {
  const total = empty();
  for (const day of days) {
    for (const key of ["adopted", "edited", "reactions", "ai", "handled", "immediate", "low", "focus",
      "habit", "policy", "digestCards", "filtered", "recovered", "captured", "due", "onTime",
      "afterReminder", "rescued", "helped"] as const) total[key] += day[key];
  }
  return { days, total: calculate(total) };
}

/** Local, reversible facts. The composite key represents one contribution per subject
 * per metric, so retries and undo never add another copy. No chat text or identity. */
export class AssistantActivity {
  readonly startedOn: string;
  constructor(private db: DatabaseSync, now = new Date()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_activity_events (
        kind TEXT NOT NULL, subject_id INTEGER NOT NULL,
        detail TEXT NOT NULL DEFAULT '', flag INTEGER NOT NULL DEFAULT 0,
        happened_at INTEGER NOT NULL, day TEXT NOT NULL,
        PRIMARY KEY(kind,subject_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_activity_day ON assistant_activity_events(day);
    `);
    db.prepare("INSERT OR IGNORE INTO assistant_activity_events(kind,subject_id,happened_at,day) VALUES('start',0,?,?)")
      .run(now.getTime(), localDay(now));
    this.startedOn = String(db.prepare("SELECT day FROM assistant_activity_events WHERE kind='start'").get()!.day);
  }

  /** A telemetry failure must never trigger a retry of a delivered message. SQLite
   * savepoints also work when a memory write already owns the transaction. */
  private write(fn: () => void) {
    try {
      this.db.exec("SAVEPOINT assistant_stats");
      try {
        fn();
      } catch (err) {
        this.db.exec("ROLLBACK TO assistant_stats");
        throw err;
      } finally {
        this.db.exec("RELEASE assistant_stats");
      }
    } catch {
      console.warn("[CyberStar] 本次价值统计写入失败");
    }
  }

  private get(kind: Kind, id: number) {
    return this.db.prepare("SELECT * FROM assistant_activity_events WHERE kind=? AND subject_id=?").get(kind, id) as Event | undefined;
  }

  private put(kind: Kind, id: number, now: Date, detail = "", flag = 0, day = localDay(now)) {
    this.db.prepare(`INSERT OR REPLACE INTO assistant_activity_events
      (kind,subject_id,detail,flag,happened_at,day) VALUES(?,?,?,?,?,?)`)
      .run(kind, id, detail, flag, now.getTime(), day);
  }

  private clear(kind: Kind, id: number) {
    this.db.prepare("DELETE FROM assistant_activity_events WHERE kind=? AND subject_id=?").run(kind, id);
  }

  decided(draft: CopilotDraftRecord, reason: Decision, now = new Date()) {
    if (!draft.feishuMessageId || draft.feishuMessageId.startsWith("sim_") || draft.chatId.startsWith("sim_")) return;
    const id = draft.id;
    this.write(() => {
      if (reason === "recall") {
        // Credit the original filtering cohort, even for a recovery on a later day.
        // The recalled message can be a non-anchor member of a previously
        // filtered batch. The original seen-message mapping survives a recall.
        this.db.prepare(`UPDATE assistant_activity_events SET flag=1 WHERE kind='filtered'
          AND subject_id IN (?, (SELECT draft_id FROM copilot_seen_messages WHERE feishu_message_id=?))`)
          .run(id, draft.feishuMessageId);
        if (["manual", "dismissed", "reply"].includes(this.get("outcome", id)?.detail ?? "")) this.clear("outcome", id);
        // A manual recall detaches the item from the next digest. A card that
        // actually went out stays credited, but an unsent batch has saved nothing.
        if (!this.get("notification", id)) this.put("route", id, now, "recall");
        return;
      }
      if (this.get("route", id) || this.get("filtered", id)) return;
      if (reason === "filtered") this.put("filtered", id, now);
      else this.put("route", id, now, reason);
    });
  }

  pushed(id: number, now = new Date()) {
    this.write(() => {
      if (this.get("route", id)?.detail === "immediate" && !this.get("notification", id)) {
        this.put("notification", id, now, "immediate");
      }
    });
  }

  digest(ids: number[], now = new Date()) {
    this.write(() => {
      let countCard = true;
      for (const id of new Set(ids)) {
        const route = this.get("route", id)?.detail;
        if (!route || route === "immediate" || route === "recall") continue;
        const notification = this.get("notification", id);
        if (notification && notification.flag !== 0) continue;
        // One member accounts for the card; all members settle on delivery day.
        // A slow digest may have gone out while an item was being completed.
        this.put("notification", id, now, route, countCard ? 1 : 2);
        countCard = false;
      }
    });
  }

  outcome(id: number, kind: Outcome, now = new Date()) {
    this.write(() => {
      const route = this.get("route", id)?.detail;
      if (!route) return; // no genuine scan (simulation, dry run or pre-upgrade)
      const old = this.get("outcome", id)?.detail;
      if (kind === "undo") {
        if (old === "manual" || old === "reply") this.clear("outcome", id);
        return;
      }
      if (old && (old === kind || ["adopted", "edited", "reactions", "ai"].includes(old))) return;
      this.put("outcome", id, now, kind);
      if (route !== "immediate" && route !== "recall" && !this.get("notification", id)) {
        this.put("notification", id, now, route);
      }
    });
  }

  standaloneAi(task: AiCommandRecord, now = new Date()) {
    if (!task.replySent || task.replyFilled || task.linkedDraftId || !task.linkedChatId ||
        task.linkedChatId.startsWith("sim_") || task.feishuMessageId.startsWith("sim_") ||
        (task.status !== "completed" && task.status !== "committed")) return;
    this.write(() => {
      if (!this.get("standalone", task.id)) this.put("standalone", task.id, now);
    });
  }

  /** The current deadline is the cohort. A completion counts as on time on the
   * due day, not the day it was checked off. Reopening removes its credit. */
  commitment(item: MemoryRecord, previous?: MemoryRecord, now = new Date()) {
    if (item.category !== "commitment" && previous?.category !== "commitment") return;
    if (item.sourceRef.includes("sim_") || item.chatId.startsWith("sim_")) return;
    this.write(() => {
      const id = item.id;
      if (item.category !== "commitment" || item.status === "archived") {
        this.clear("deadline", id);
        this.clear("reminder", id);
        return;
      }
      if (item.sourceType !== "manual" && (!previous || previous.category !== "commitment")) this.put("captured", id, now);
      const { date } = getCommitmentTiming(item, now);
      if (item.status === "done" && previous?.status === "open") {
        const last = this.get("reminder", id);
        const elapsed = last ? now.getTime() - last.happened_at : Infinity;
        const reminded = elapsed >= 0 && elapsed <= 86_400_000;
        this.put("done", id, now, reminded ? "reminded" : "", Number(reminded && !!date && date < localDay(now)));
      } else if (item.status === "open") {
        this.clear("done", id);
      }
      if (date && date >= this.startedOn) {
        const completed = this.get("done", id)?.day;
        this.put("deadline", id, now, "", Number(!!completed && completed <= date), date);
      } else {
        this.clear("deadline", id);
      }
    });
  }

  /** On upgrade and restore only the known outstanding deadlines carry over.
   * Old status strings say nothing about which assistant actions actually happened. */
  syncDeadlines(open: MemoryRecord[], now = new Date()) {
    this.write(() => {
      this.db.exec(`DELETE FROM assistant_activity_events WHERE kind IN ('deadline', 'reminder')
        AND subject_id NOT IN (SELECT id FROM memories WHERE category='commitment')`);
      for (const item of open) {
        if (item.sourceRef.includes("sim_") || item.chatId.startsWith("sim_")) continue;
        const { date } = getCommitmentTiming(item, now);
        if (date && date >= this.startedOn && !this.get("deadline", item.id)) {
          this.put("deadline", item.id, now, "", 0, date);
        }
      }
    });
  }

  /** Only open, visible commitments on successfully delivered cards qualify. */
  reminded(ids: number[], now = new Date()) {
    if (!ids.length) return;
    this.write(() => {
      const open = this.db.prepare("SELECT id FROM memories WHERE id=? AND status='open' AND category='commitment'");
      for (const id of new Set(ids)) if (open.get(id)) this.put("reminder", id, now);
    });
  }

  helped(id: number, now = new Date()): boolean {
    let recorded = false;
    this.write(() => {
      if (!this.get("helped", id)) this.put("helped", id, now);
      recorded = true;
    });
    return recorded;
  }

  helpedIds(ids: number[]) {
    if (!ids.length) return [];
    return this.db.prepare(`SELECT subject_id FROM assistant_activity_events WHERE kind='helped'
      AND subject_id IN (${ids.map(() => "?").join(",")})`).all(...ids).map(r => Number(r.subject_id));
  }

  removeCommitment(id: number) {
    this.write(() => {
      this.clear("deadline", id);
      this.clear("reminder", id);
    });
  }

  prune(now = new Date()) {
    this.write(() => {
      this.db.prepare(`DELETE FROM assistant_activity_events WHERE day < ? AND kind <> 'start'
        AND NOT (kind IN ('route', 'outcome', 'notification', 'filtered') AND subject_id IN (SELECT id FROM copilot_drafts))
        AND NOT (kind='standalone' AND subject_id IN (SELECT id FROM ai_commands))
        AND NOT (kind IN ('helped','done') AND subject_id IN (SELECT id FROM memories WHERE category='commitment'))`)
        .run(localDay(now, -35));
    });
  }

  report(now = new Date()): ValueReport {
    const days: ValueDay[] = Array.from({length: 30}, (_, i) => {
      const date = localDay(now, i - 29);
      return { date, tracked: date >= this.startedOn, ...empty() };
    });
    const byDate = new Map(days.map(day => [day.date, day]));
    const rows = this.db.prepare(`SELECT day,kind,detail,flag,count(*) AS n FROM assistant_activity_events
      WHERE day BETWEEN ? AND ? AND kind NOT IN ('route','reminder','start')
      GROUP BY day,kind,detail,flag`).all(days[0].date, days[29].date);
    for (const row of rows) {
      const d = byDate.get(String(row.day));
      if (!d?.tracked) continue;
      const n = Number(row.n);
      const detail = row.detail;
      switch (row.kind) {
        case "outcome":
          d.handled += n;
          if (detail === "adopted" || detail === "edited" || detail === "reactions" || detail === "ai") d[detail] += n;
          break;
        case "standalone": d.ai += n; break;
        case "notification":
          if (detail === "low" || detail === "habit" || detail === "focus" || detail === "policy" || detail === "immediate") d[detail] += n;
          if (row.flag === 1) d.digestCards += n;
          break;
        case "filtered":
          d.filtered += n;
          if (row.flag) d.recovered += n;
          break;
        case "captured": d.captured += n; break;
        case "deadline":
          d.due += n;
          if (row.flag) d.onTime += n;
          break;
        case "done":
          if (detail === "reminded") d.afterReminder += n;
          if (row.flag) d.rescued += n;
          break;
        case "helped": d.helped += n; break;
      }
    }
    days.forEach(calculate);
    return { startedOn: this.startedOn, today: days[29], week: period(days.slice(-7)), month: period(days) };
  }
}
