import type { EventRecord } from "../../shared/schemas.js";
import { Badge, STATUS_LABELS } from "./Badge";

function fmtTime(iso: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("zh-CN", { hour12: false });
}

export function EventRow({ item }: { item: EventRecord }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {item.sender}
            {item.subtitle ? ` · ${item.subtitle}` : ""}
          </span>
          <Badge tone="neutral">{item.source === "simulator" ? "模拟" : item.source}</Badge>
          {item.urgency === "high" && <Badge tone="high">高优</Badge>}
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={item.status}>{STATUS_LABELS[item.status] ?? item.status}</Badge>
          <span className="text-xs tabular-nums text-zinc-500 dark:text-zinc-400">
            {fmtTime(item.createdAt)}
          </span>
        </div>
      </div>

      <p className="mt-2 break-words text-sm text-zinc-800 dark:text-zinc-200">
        {item.maskedBody || item.body}
      </p>

      {item.aiSummary && (
        <p className="mt-1 text-xs text-blue-600 dark:text-blue-400">
          AI 摘要：{item.aiSummary}
        </p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
        <span>决策：{item.reason || "-"}</span>
        {item.feishuMessageId && (
          <span className="font-mono text-[11px] text-zinc-500">
            · msg: {item.feishuMessageId}
          </span>
        )}
      </div>

      {item.errorMessage && (
        <p className="mt-1.5 text-xs text-rose-600 dark:text-rose-400">
          错误：{item.errorMessage}
        </p>
      )}
    </div>
  );
}
