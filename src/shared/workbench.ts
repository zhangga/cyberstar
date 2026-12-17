export type QueueKind = "reply" | "task" | "command" | "proposal";
export interface WorkItem {
  kind: QueueKind;
  id: number;
  title: string;
  detail: string;
  time: string;
  state: string;
  priority: string;
}

export interface Workbench {
  counts: Record<QueueKind, number>;
  today: { drafts: number; memories: number; completed: number };
  queue: WorkItem[];
  recent: WorkItem[];
  account: { name: string; valid: boolean; missing: number };
  scan: { last: string | null; muted: boolean; connection: string };
  sender: { channel: "web_browser" | "openapi"; ready: boolean };
}
