import { useState, type FormEvent } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Play,
  RefreshCw,
  Rocket,
} from "lucide-react";
import type { EventRecord, OverviewResponse, SafeAppConfig, UiMode } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { EventRow } from "../components/EventRow";
import type { NavTab } from "../components/Sidebar";

export function OverviewPage({
  overview,
  config,
  recentEvents,
  onRefresh,
  onReloadConfig,
  onNavigate,
  onToast,
}: {
  overview: OverviewResponse | null;
  config: SafeAppConfig | null;
  recentEvents: EventRecord[];
  onRefresh: () => Promise<boolean>;
  onReloadConfig: () => Promise<void>;
  onNavigate: (tab: NavTab) => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [sender, setSender] = useState("产品经理-林舟");
  const [subtitle, setSubtitle] = useState("");
  const [body, setBody] = useState("下午 2 点紧急评审上线方案，看到麻烦飞书回我一下！");
  const [dryRun, setDryRun] = useState(false);
  const [running, setRunning] = useState(false);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [lastResult, setLastResult] = useState<EventRecord | null>(null);
  const uiMode: UiMode = config?.ui?.mode ?? "developer";

  async function handleSwitchUiMode(nextMode: UiMode) {
    if (nextMode === uiMode || switchingMode) return;
    setSwitchingMode(true);
    try {
      await api.updateConfig({ ui: { mode: nextMode } });
      await onReloadConfig();
      onToast(
        nextMode === "standard"
          ? "已切换为「通用办公模式」（隐藏代码开发功能，界面更清爽）"
          : "已切换为「研发工程师模式」（启用 /ai 代码助手与本地工程定位）",
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSwitchingMode(false);
    }
  }
  const [guideOpenOverride, setGuideOpenOverride] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem("cyberstar-onboarding-open");
      if (saved === "1") return true;
      if (saved === "0") return false;
      return null;
    } catch {
      return null;
    }
  });

  const stats = overview?.stats;
  const mac = overview?.macDiagnostics;

  const onboardingSteps: Array<{
    id: string;
    title: string;
    desc: string;
    done: boolean;
    optional?: boolean;
    actionLabel: string;
    target: NavTab;
  }> = [
    {
      id: "feishu",
      title: "1. 接入飞书自建应用与接收目标",
      desc: "填入 App ID、App Secret 与你的 open_id（或测试群），发一张测试卡片确认连通。",
      done: Boolean(overview?.feishuCanSend),
      actionLabel: "去配置飞书",
      target: "settings",
    },
    {
      id: "ai",
      title: "2. 启用 AI 推理引擎",
      desc: "支持 OpenAI 兼容 API、本机 Codex CLI 或 Antigravity CLI，用于消息分级与草稿起草。",
      done: Boolean(overview?.aiReady),
      actionLabel: "去配置 AI",
      target: "settings",
    },
    {
      id: "copilot",
      title: "3. 开通飞书消息 AI 副驾授权",
      desc: "一键补齐二期权限与卡片回调，扫码完成用户态 OAuth，即可监听未读与卡片一键回复。",
      done: Boolean(overview?.copilotAuthorized),
      actionLabel: "前往飞书副驾",
      target: "copilot",
    },
    ...(uiMode === "developer"
      ? [
          {
            id: "projects",
            title: "4. 登记本地代码工程（可选）",
            desc: "关联常用本地仓库后，副驾自动排查代码位置，并支持飞书发 /ai 指令自动改代码验证。",
            done: (overview?.projectCount ?? 0) > 0,
            optional: true,
            actionLabel: "去关联工程",
            target: "memory" as NavTab,
          },
        ]
      : []),
  ];
  const completedSteps = onboardingSteps.filter((s) => s.done).length;
  const coreReady =
    Boolean(overview?.feishuCanSend) &&
    Boolean(overview?.aiReady) &&
    Boolean(overview?.copilotAuthorized);
  const showGuideBody = guideOpenOverride ?? !coreReady;

  function toggleGuideCollapsed() {
    const next = !showGuideBody;
    setGuideOpenOverride(next);
    try {
      localStorage.setItem("cyberstar-onboarding-open", next ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  }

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

      {/* Onboarding Quick-Start Checklist (auto-collapses once core 3 steps are ready) */}
      {overview && (
        <div className="rounded-xl border border-blue-200/80 bg-gradient-to-br from-blue-50/70 via-white to-indigo-50/50 shadow-xs dark:border-blue-500/25 dark:from-blue-950/30 dark:via-zinc-900 dark:to-indigo-950/20">
          <button
            type="button"
            onClick={toggleGuideCollapsed}
            className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left"
          >
            <div className="flex flex-wrap items-center gap-2.5">
              {showGuideBody ? (
                <ChevronDown className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              ) : (
                <ChevronRight className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              )}
              <Rocket className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {coreReady ? "基础配置已就绪" : "新手快速上手向导"}
              </span>
              <span className="rounded-full bg-blue-100 px-2.5 py-0.5 text-[11px] font-semibold text-blue-700 dark:bg-blue-500/20 dark:text-blue-300">
                已就绪 {completedSteps} / {onboardingSteps.length}
              </span>
            </div>
            <span className="text-xs font-medium text-blue-600 dark:text-blue-400">
              {showGuideBody ? "收起向导" : "展开查看"}
            </span>
          </button>

          {showGuideBody && (
            <div className="space-y-3 border-t border-blue-200/60 px-5 py-4 dark:border-blue-500/20">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200/60 bg-white/80 px-3.5 py-2.5 text-xs dark:border-blue-500/20 dark:bg-zinc-900/70">
                <span className="font-medium text-zinc-700 dark:text-zinc-300">
                  使用场景模式（可随时在设置中切换）：
                </span>
                <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-100 p-0.5 dark:border-zinc-700 dark:bg-zinc-800">
                  <button
                    type="button"
                    disabled={switchingMode}
                    onClick={() => void handleSwitchUiMode("standard")}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      uiMode === "standard"
                        ? "bg-white text-blue-600 shadow-xs dark:bg-zinc-900 dark:text-blue-400"
                        : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-zinc-100"
                    }`}
                  >
                    通用办公模式（清爽）
                  </button>
                  <button
                    type="button"
                    disabled={switchingMode}
                    onClick={() => void handleSwitchUiMode("developer")}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      uiMode === "developer"
                        ? "bg-white text-blue-600 shadow-xs dark:bg-zinc-900 dark:text-blue-400"
                        : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-zinc-100"
                    }`}
                  >
                    研发工程师模式（含代码与 /ai）
                  </button>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
              {onboardingSteps.map((step) => (
                <div
                  key={step.id}
                  className={`flex items-start justify-between gap-3 rounded-lg border p-3.5 ${
                    step.done
                      ? "border-emerald-200/80 bg-emerald-50/50 dark:border-emerald-500/25 dark:bg-emerald-500/10"
                      : "border-zinc-200/90 bg-white/90 dark:border-zinc-800 dark:bg-zinc-900/90"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    {step.done ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Circle className="mt-0.5 h-4 w-4 shrink-0 text-zinc-300 dark:text-zinc-600" />
                    )}
                    <div>
                      <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                        {step.title}
                      </div>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                        {step.desc}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate(step.target)}
                    className={`shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      step.done
                        ? "border border-emerald-200 bg-white text-emerald-700 hover:bg-emerald-50 dark:border-emerald-500/30 dark:bg-zinc-900 dark:text-emerald-300 dark:hover:bg-emerald-500/15"
                        : "bg-blue-600 text-white hover:bg-blue-700"
                    }`}
                  >
                    {step.done ? "查看" : step.actionLabel}
                  </button>
                </div>
              ))}
              </div>
            </div>
          )}
        </div>
      )}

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
