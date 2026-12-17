import type { ReactNode } from "react";

export const STATUS_LABELS: Record<string, string> = {
  forwarded: "已转发",
  filtered: "已拦截",
  failed: "发送失败",
  dry_run: "仅演练",
  running: "运行中",
  standby: "待机",
  stopped: "已停止",
  error: "异常",
  planned: "规划中",
};

const TONE_CLASSES: Record<string, string> = {
  forwarded: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  running: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  live: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  standby: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  dry_run: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  high: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  failed: "bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300",
  error: "bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300",
  filtered: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
  stopped: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
  planned: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
  neutral: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
};

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: string;
  children: ReactNode;
}) {
  const cls = TONE_CLASSES[tone] ?? TONE_CLASSES.neutral;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${cls}`}>
      {children}
    </span>
  );
}

export function Switch({
  id,
  label,
  checked,
  disabled,
  onChange,
}: {
  id?: string;
  label?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
        checked ? "bg-blue-600" : "bg-zinc-300 dark:bg-zinc-700"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-6" : "translate-x-1"
        }`}
      />
    </button>
  );
}
