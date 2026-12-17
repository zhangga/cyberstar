/** Only counts and generated descriptions are exposed. No message text or per-draft history. */
export interface ReplyHabitGroup {
  chatId: string;
  chatName: string;
  dismissed: number;
  total: number;
  digest: boolean;
  exempt: boolean;
}

export interface ReplyHabitsSnapshot {
  enabled: boolean;
  windowDays: number;
  total: number;
  sent: number;
  /** A subset of sent. */
  edited: number;
  reactions: number;
  replied: number;
  dismissed: number;
  styleSamples: number;
  preferences: string[];
  groups: ReplyHabitGroup[];
  minStyleSamples: number;
  minGroupSamples: number;
  minDismissPercent: number;
}
