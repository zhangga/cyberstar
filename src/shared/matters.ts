import type { MemoryRecord } from "./schemas.js";

export type MatterStatus = "active" | "paused" | "done";
export type MatterSignal = "progress" | "blocked" | "review";
export interface MatterInput {
  title: string;
  goal?: string;
  keywords?: string[];
  dueText?: string;
  commitmentIds?: number[];
  projectId?: number;
}
export interface MatterEvent {
  source: "message" | "command" | "proposal" | "commitment" | "manual" | "system" | "git";
  ref: string;
  label: string;
  text: string;
  at: string;
  chatId?: string;
  signal: MatterSignal;
}
export interface Matter {
  id: number;
  title: string;
  goal: string;
  keywords: string[];
  dueText: string;
  commitments: MemoryRecord[];
  projectId?: number;
  status: MatterStatus;
  signal: MatterSignal;
  attention: string;
  nextStep: string;
  events: MatterEvent[];
  createdAt: string;
  updatedAt: string;
}
export interface MatterPatch extends Partial<MatterInput> {
  expectedUpdatedAt: string;
  status?: MatterStatus;
  note?: string;
  signal?: MatterSignal;
}
