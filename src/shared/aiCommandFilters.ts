import type { AiCommandCounts, AiCommandStatus } from "./schemas.js";

// "active" is a group, while ?status=running remains an exact API filter.
export const AI_COMMAND_FILTERS = [
  { status: "awaiting_confirm", count: "awaitingConfirm", statuses: ["awaiting_confirm"] },
  { status: "active", count: "running", statuses: ["queued", "running", "committing", "executing"] },
  { status: "completed", count: "completed", statuses: ["completed"] },
  { status: "committed", count: "committed", statuses: ["committed"] },
  { status: "failed", count: "failed", statuses: ["failed"] },
  { status: "cancelled", count: "cancelled", statuses: ["cancelled"] },
  { status: "reverted", count: "reverted", statuses: ["reverted"] },
] as const satisfies readonly {
  status: AiCommandStatus | "active";
  count: Exclude<keyof AiCommandCounts, "total">;
  statuses: readonly AiCommandStatus[];
}[];
