export type QueueKind = "reply" | "task" | "command" | "proposal";
export type DueBucket = import("./commitments.js").CommitmentBucket;
export interface DailyPriorities {
  dateLabel: string;
  open: number;
  overdue: number;
  today: number;
  tomorrow: number;
  focus: Array<{ kind: "task" | "reply" | "command"; id: number; title: string; reason: string; updatedAt: string }>;
}
export interface WorkItem {
  kind: QueueKind;
  id: number;
  title: string;
  detail: string;
  time: string;
  state: string;
  priority: string;
  digest?: "queued" | "sent" | "none";
  dueBucket?: DueBucket;
  dueText?: string;
}

export interface Workbench {
  valueReport?: import("./valueReport.js").ValueReport;
  briefing?: DailyPriorities;
  counts: Record<QueueKind, number>;
  today: { drafts: number; memories: number; completed: number };
  queue: WorkItem[];
  recent: WorkItem[];
  account: { name: string; valid: boolean; missing: number };
  scan: { last: string | null; muted: boolean; connection: string };
  sender: { channel: "web_browser" | "openapi"; ready: boolean };
}
