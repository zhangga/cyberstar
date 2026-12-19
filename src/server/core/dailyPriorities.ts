import type { DailyPriorities, WorkItem } from "../../shared/workbench.js";
import { getCommitmentTiming, normalizeCommitmentDueText } from "../../shared/commitments.js";
import type { MemoryRecord } from "../../shared/schemas.js";

function rank(item: WorkItem) {
  if (item.state === "failed") return 10;
  if (item.needsReview) return 9;
  if (item.dueBucket === "overdue") return 9;
  if (item.kind === "reply" && item.priority === "high") return 8;
  if (item.dueBucket === "today") return 7;
  if (item.dueBucket === "later") return -2;
  if (item.priority === "high") return 6;
  if (item.digest === "queued" || item.priority === "low") return -1;
  if (item.dueBucket === "tomorrow") return -1;
  return 0;
}

/** The homepage and scheduled card share the same selection. Never manufacture
 * work to fill a third slot, or show an incoming request twice. */
export function prioritizeDay(queue: WorkItem[], tasks: MemoryRecord[], now: Date,
  pendingOrigins: ReadonlyMap<string, number> = new Map()): DailyPriorities {
  const result: DailyPriorities = {
    dateLabel: [now.getFullYear(), now.getMonth()+1, now.getDate()].map(n => String(n).padStart(2,"0")).join("-"),
    open: tasks.length, overdue: 0, today: 0, tomorrow: 0, focus: [],
    waitingForOthers: tasks.filter(t => t.direction === "theirs").length,
    deliveries: tasks.filter(t => t.delivery).length,
  };
  const origins = new Map<number, string>();
  const due = new Map<number, string>();
  const taskItems: WorkItem[] = [];
  for (const task of tasks) {
    const { bucket, label, date } = getCommitmentTiming(task, now);
    if (bucket === "overdue" || bucket === "today" || bucket === "tomorrow") result[bucket]++;
    const origin = /^(?:incoming|sent):(\d+):/.exec(task.sourceRef)?.[1] ?? pendingOrigins.get(task.sourceRef);
    if (origin) origins.set(task.id, "reply-" + origin);
    if (date) due.set(task.id, date);
    taskItems.push({
      kind: "task", id: task.id, state: task.status, title: task.title.slice(0, 140),
      waitingForOthers: task.direction === "theirs", needsReview: !!task.delivery,
      priority: task.importance, dueBucket: bucket,
      dueText: normalizeCommitmentDueText(task.dueText, new Date(task.dueText.includes("已顺延") ? task.updatedAt : task.createdAt)),
      time: task.updatedAt, detail: [task.delivery ? "待验收" : task.direction === "theirs" ? "等对方" : "", label, task.contactName].filter(Boolean).join(" · ").slice(0, 80),
    });
  }
  const urgency: Record<string, number> = { high: 2, normal: 1, low: 0 };
  const compare = (a: WorkItem, b: WorkItem) => rank(b) - rank(a) ||
    (a.kind === "task" && b.kind === "task"
      ? (due.get(a.id) ?? "").localeCompare(due.get(b.id) ?? "") || urgency[b.priority] - urgency[a.priority]
      : 0) || b.time.localeCompare(a.time) || b.id - a.id;
  queue.push(...taskItems.sort(compare).slice(0, 12));
  queue.sort(compare);
  const used = new Set<string>();
  for (const item of queue) {
    if (item.kind === "proposal" || (item.kind === "reply" && item.detail === "模拟演练") ||
        (!item.needsReview && (item.dueBucket === "later" || item.dueBucket === "tomorrow")) || rank(item) < 0) continue;
    const key = item.kind === "task" && origins.has(item.id) ? origins.get(item.id)! : item.kind + "-" + item.id;
    if (used.has(key)) continue;
    used.add(key);
    const reason = item.kind === "command" ? "等待你确认" :
      item.kind === "reply" ? (item.state === "failed" ? "发送失败" : item.priority === "high" ? "高优消息" : "待回复") :
      item.needsReview ? "待验收" : item.waitingForOthers ? (item.dueBucket === "overdue" ? "等对方 · 已逾期" : "等对方") :
      item.dueBucket === "overdue" ? "已逾期" : item.dueBucket === "today" ? "今天到期" :
      item.priority === "high" ? "重要待办" : "待跟进";
    result.focus.push({ kind: item.kind, id: item.id, title: item.title, updatedAt: item.time, reason,
      ...(item.waitingForOthers ? { waitingForOthers: true } : {}) });
    if (result.focus.length === 3) break;
  }
  return result;
}
