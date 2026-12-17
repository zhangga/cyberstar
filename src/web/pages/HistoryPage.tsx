import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import type { EventRecord } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { EventRow } from "../components/EventRow";

const STATUS_TABS = [
  { id: "all", label: "全部" },
  { id: "forwarded", label: "已转发" },
  { id: "filtered", label: "已拦截" },
  { id: "failed", label: "发送失败" },
  { id: "dry_run", label: "仅演练" },
];

function historyFilter() {
  const hash = location.hash.slice(1);
  const todayOnly = hash.startsWith("today/");
  const id = /^event-([1-9]\d*)$/.exec(hash)?.[1];
  const status = STATUS_TABS.find(tab => tab.id === hash.replace(/^today\//, ""))?.id ?? "all";
  return { status, todayOnly, id: id ? Number(id) : undefined };
}

export function HistoryPage({
  refreshSignal,
  onCleared,
  onToast,
}: {
  refreshSignal: number;
  onCleared: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [{ status, todayOnly, id }, setFilter] = useState(historyFilter);
  useEffect(() => {
    const sync = () => {
      const next = historyFilter();
      if (next.id) setSearch("");
      setFilter(next);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const [search, setSearch] = useState("");
  const [items, setItems] = useState<EventRecord[]>([]);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await api.listEvents({ limit: 150, status, search, todayOnly, id }, { signal });
        if (signal?.aborted) return;
        setItems(res.items);
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
        onToast(err instanceof Error ? err.message : String(err), "err");
      }
    },
    [status, search, todayOnly, id, onToast],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => void load(ctrl.signal), search ? 200 : 0);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [load, refreshSignal, search]);

  async function executeClear() {
    setClearing(true);
    try {
      await api.clearEvents();
      setConfirmClearOpen(false);
      await Promise.all([load(), onCleared()]);
      onToast("历史记录已清空", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="desk-head">
        <div>
          <h1>事件历史</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            这里记录微信通知和模拟演练。飞书回复记录可在「飞书副驾」的收件箱查看。
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void load()}
            className="icon-button line"
            aria-label="刷新事件历史"
            title="刷新事件历史"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setConfirmClearOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-sm font-medium text-rose-600 hover:bg-rose-50 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:bg-rose-950/40"
          >
            <Trash2 className="h-4 w-4" />
            清空日志
          </button>
        </div>
      </div>

      <div className="surface p-4 sm:p-5">
        {id && <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
          来自最近动态 · 事件 #{id}
          <button className="text-blue-600 underline" onClick={() => { location.hash = "all"; }}>查看全部事件</button>
        </div>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          {!id && <label className="inline-flex items-center gap-2 text-sm">
            <input type="checkbox" checked={todayOnly} onChange={e => { location.hash = (e.target.checked ? "today/" : "") + status; }} />
            仅看今日
          </label>}
          <div className="flex flex-wrap gap-1.5">
            {STATUS_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={!id && status === t.id}
                onClick={() => { location.hash = (todayOnly ? "today/" : "") + t.id; }}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                  !id && status === t.id
                    ? "bg-blue-600 text-white"
                    : "border border-zinc-200 bg-zinc-50 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          {!id && <input
            type="search"
            aria-label="搜索发送人、正文或决策原因"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索发送人、正文或决策原因..."
            className="w-full max-w-xs rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
          />}
        </div>

        <div className="mt-4 divide-y divide-zinc-200 border-t border-zinc-200 dark:divide-zinc-700 dark:border-zinc-700">
          {items.length === 0 ? (
            <div className="py-12 text-center text-sm text-zinc-400">
              {id ? "这条事件已被清理或不存在。" : "当前筛选条件下暂无事件记录"}
            </div>
          ) : (
            items.map((item) => <EventRow key={item.id} item={item} />)
          )}
          {items.length === 150 && <p className="muted pt-3">当前显示最近 150 条匹配记录，可用关键词缩小范围。</p>}
        </div>
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        title="清空所有事件历史记录"
        description="确定清空本地存储中的全部通知事件日志吗？此操作不可撤销。"
        confirmLabel="确认清空"
        busy={clearing}
        onConfirm={() => void executeClear()}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </div>
  );
}
