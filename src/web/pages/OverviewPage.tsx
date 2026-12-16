import { useState, type FormEvent } from "react";
import { ArrowRight, Play, RefreshCw } from "lucide-react";
import type { EventRecord, OverviewResponse } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { EventRow } from "../components/EventRow";
import type { NavTab } from "../components/Sidebar";

export function OverviewPage({
  overview,
  recentEvents,
  onRefresh,
  onNavigate,
  onToast,
}: {
  overview: OverviewResponse | null;
  recentEvents: EventRecord[];
  onRefresh: () => Promise<boolean>;
  onNavigate: (tab: NavTab) => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [sender, setSender] = useState("产品经理-林舟");
  const [subtitle, setSubtitle] = useState("");
  const [body, setBody] = useState("下午 2 点紧急评审上线方案，看到麻烦飞书回我一下！");
  const [dryRun, setDryRun] = useState(false);
  const [running, setRunning] = useState(false);
  const [lastResult, setLastResult] = useState<EventRecord | null>(null);

  const stats = overview?.stats;
  const mac = overview?.macDiagnostics;

  async function handleSimulate(e: FormEvent) {
    e.preventDefault();
    setRunning(true);
    try {
      const rec = await api.simulateWechat({ sender, subtitle, body, dryRun });
      setLastResult(rec);
      if (rec.status === "forwarded") {
        onToast("模拟微信消息已成功推送到飞书！", "ok");
      } else if (rec.status === "failed") {
        onToast(`飞书推送失败：${rec.errorMessage}`, "err");
      } else {
        onToast(`处理完成（${rec.reason}）`);
      }
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">总览与联调</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            实时掌握各通道健康度，并可随时模拟微信通知验证规则过滤、AI 研判与飞书卡片送达。
          </p>
        </div>
        <button
          type="button"
          onClick={async () => {
            const ok = await onRefresh();
            if (ok) onToast("状态已刷新", "ok");
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
        >
          <RefreshCw className="h-4 w-4" />
          刷新状态
        </button>
      </div>

      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <KpiCard
          label="今日已转发"
          value={stats?.todayForwarded ?? 0}
          sub={`累计 ${stats?.forwarded ?? 0} 条`}
          accent="text-emerald-600 dark:text-emerald-400"
        />
        <KpiCard
          label="今日已拦截"
          value={stats?.todayFiltered ?? 0}
          sub={`累计 ${stats?.filtered ?? 0} 条`}
          accent="text-zinc-600 dark:text-zinc-300"
        />
        <KpiCard
          label="发送失败"
          value={stats?.todayFailed ?? 0}
          sub={`累计 ${stats?.failed ?? 0} 条`}
          accent="text-rose-600 dark:text-rose-400"
        />
        <KpiCard
          label="事件总量"
          value={stats?.total ?? 0}
          sub={`今日 ${stats?.todayTotal ?? 0} 条`}
        />
      </div>

      {/* Readiness strip */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div className="grid gap-4 md:grid-cols-3">
          <StatusItem
            tone={
              overview?.feishuCanSend
                ? "ok"
                : overview?.feishuConfigured
                  ? "warn"
                  : "err"
            }
            title="飞书自建应用通道"
            desc={
              overview?.feishuCanSend
                ? "凭证与接收目标完整，可正常推送"
                : overview?.feishuConfigured
                  ? "已配置凭证，尚缺接收目标 ID"
                  : "未配置（前往「飞书与 AI 配置」填写）"
            }
          />
          <StatusItem
            tone={overview?.aiReady ? "ok" : "neutral"}
            title="AI 重要度研判"
            desc={overview?.aiReady ? "已启用智能过滤与摘要" : "未启用（当前仅使用规则引擎）"}
          />
          <StatusItem
            tone={!mac?.supported ? "warn" : mac?.readable ? "ok" : "err"}
            title="Mac 微信通知库"
            desc={
              !mac?.supported
                ? "非 macOS 待机中（可用下方模拟器联调）"
                : mac?.readable
                  ? mac.wechatRegistered
                    ? `只读正常（rec_id=${mac.maxRecId ?? 0}）`
                    : "只读正常，等待首次微信弹窗"
                  : "缺少完全磁盘访问权限或未找到库"
            }
          />
        </div>
        {mac?.hint && (
          <div className="mt-3.5 rounded-lg bg-zinc-100 px-3.5 py-2.5 text-xs text-zinc-600 dark:bg-zinc-800/80 dark:text-zinc-300">
            {mac.hint}
          </div>
        )}
      </div>

      {/* Simulator + Recent */}
      <div className="grid gap-5 lg:grid-cols-12">
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900 lg:col-span-7">
          <h2 className="text-base font-semibold">微信通知全链路模拟器</h2>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            无需等待真实微信消息，即可在 Windows 或 Mac 上测试「规则过滤 → AI 研判 → 隐私脱敏 → 飞书卡片」。
          </p>

          <form onSubmit={handleSimulate} className="mt-4 space-y-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  发送人 / 群名
                </label>
                <input
                  value={sender}
                  onChange={(e) => setSender(e.target.value)}
                  required
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  副标题（可选，如群内成员）
                </label>
                <input
                  value={subtitle}
                  onChange={(e) => setSubtitle(e.target.value)}
                  placeholder="留空表示单聊"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                微信消息正文
              </label>
              <textarea
                rows={3}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                required
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                  className="h-4 w-4 rounded accent-blue-600"
                />
                仅演练规则与 AI（不实际发飞书）
              </label>
              <button
                type="submit"
                disabled={running}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {running ? "处理中..." : "立即模拟触发"}
              </button>
            </div>
          </form>

          {lastResult && (
            <div className="mt-4">
              <div className="mb-1.5 text-xs font-medium text-zinc-500">本次模拟结果：</div>
              <EventRow item={lastResult} />
            </div>
          )}
        </div>

        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900 lg:col-span-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold">最近动态</h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">通过 SSE 实时更新</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("history")}
              className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
            >
              查看全部 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-4 space-y-2.5">
            {recentEvents.length === 0 ? (
              <div className="py-10 text-center text-xs text-zinc-400">
                暂无记录，可使用左侧模拟器发一条测试消息。
              </div>
            ) : (
              recentEvents.map((item) => <EventRow key={item.id} item={item} />)
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  accent = "",
}: {
  label: string;
  value: number;
  sub: string;
  accent?: string;
}) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
      <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{label}</div>
      <div className={`mt-1.5 text-3xl font-bold tabular-nums tracking-tight ${accent}`}>
        {value}
      </div>
      <div className="mt-1 text-xs text-zinc-400">{sub}</div>
    </div>
  );
}

function StatusItem({
  tone,
  title,
  desc,
}: {
  tone: "ok" | "warn" | "err" | "neutral";
  title: string;
  desc: string;
}) {
  const dotCls = {
    ok: "bg-emerald-500",
    warn: "bg-amber-500",
    err: "bg-rose-500",
    neutral: "bg-zinc-400",
  }[tone];

  return (
    <div className="flex items-start gap-2.5">
      <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${dotCls}`} />
      <div>
        <div className="text-sm font-semibold">{title}</div>
        <div className="text-xs text-zinc-500 dark:text-zinc-400">{desc}</div>
      </div>
    </div>
  );
}
