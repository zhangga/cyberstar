import { useState, useEffect, useRef, type FormEvent } from "react";
import {
  ArrowRight, CheckCircle2, ChevronDown, ChevronRight, Circle, Clock3,
  FlaskConical, Layers3, ListChecks, MessageSquareText, Orbit, Play, Plus, RefreshCw,
  SquareTerminal, Zap, Activity, Inbox, Settings2, Send, ShieldCheck, CircleAlert, ChartColumn,
  Check, Undo2, X, CalendarClock, Star, UserRound, Radar,
} from "lucide-react";
import type { EventRecord, OverviewResponse, SafeAppConfig } from "../../shared/schemas.js";
import type { QueueKind, Workbench, WorkItem } from "../../shared/workbench.js";
import { api } from "../lib/api";
import { EventRow } from "../components/EventRow";
import { itemTarget } from "../components/Sidebar";
import { ReplyPreview } from "../components/ReplyPreview";
import { MorningPreview } from "../components/MorningPreview";
import { ValuePanel } from "../components/ValuePanel";
import "./OverviewPage.css";

const kinds = {
  reply: { name: "飞书回复", short: "飞书", icon: MessageSquareText, path: "/copilot#outstanding" },
  task: { name: "承诺待办", short: "待办", icon: ListChecks, path: "/memory#commitments" },
  command: { name: "AI 任务", short: "AI", icon: SquareTerminal, path: "/ai-commands#pending" },
  proposal: { name: "Meego", short: "Meego", icon: Layers3, path: "/plugins#proposals" },
};
function when(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const min = Math.floor((now.getTime() - date.getTime()) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return min + " 分钟前";
  if (date.toDateString() !== now.toDateString()) return (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function activity(item: WorkItem) {
  const names: Record<string, string> = {
    failed: "处理失败", pending: item.kind === "reply" ? "生成回复草稿" : "生成评论提案",
    sent: "已回复", resolved: "已处理", dismissed: "已忽略", published: "已发布评论", skipped: "已跳过",
    open: "新增记忆", done: "完成待办", archived: "记忆已归档", awaiting_confirm: "方案待确认",
    committed: "已提交代码", completed: "任务已完成", reverted: "已回退", cancelled: "已取消",
  };
  return names[item.state] ?? "处理中";
}

export function OverviewPage({ overview, config, recentEvents, onRefresh, onNavigate, onToast, work }: {
  overview: OverviewResponse | null;
  config: SafeAppConfig | null;
  recentEvents: EventRecord[];
  onRefresh: () => Promise<boolean>;
  onNavigate: (target: string) => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
  work: Workbench | null;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [showTools, setShowTools] = useState(location.hash === "#simulate");
  const [guide, setGuide] = useState<boolean | null>(() => {
    try {
      const stored = localStorage.getItem("cyberstar-onboarding-open");
      return stored === "1" ? true : stored === "0" ? false : null;
    } catch { return null; }
  });
  function toggleGuide(open: boolean) {
    setGuide(open);
    try { localStorage.setItem("cyberstar-onboarding-open", open ? "1" : "0"); }
    catch { /* Use the in-memory preference when storage is unavailable. */ }
  }
  useEffect(() => {
    const jump = () => {
      if (location.hash === "#simulate") {
        setShowTools(true);
        requestAnimationFrame(() => document.getElementById("simulate")?.scrollIntoView());
      }
    };
    jump();
    window.addEventListener("hashchange", jump);
    return () => window.removeEventListener("hashchange", jump);
  }, [Boolean(work)]);
  if (!work || !overview || !config) return <div className="p-10 text-center text-sm text-zinc-500" role="status">正在读取工作台…</div>;
  const dev = config.ui.mode === "developer";
  const tabs = (Object.keys(kinds) as QueueKind[]).filter(k =>
    (dev || k !== "command") && (config.extensions.bytedance || k !== "proposal"));
  const total = tabs.reduce((n, k) => n + work.counts[k], 0);
  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 5 ? "夜深了" : hour < 12 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
  const connected = work.account.valid && work.account.missing === 0;
  const running = overview.plugins.find(p => p.id === "feishu_copilot")?.state === "running";
  const steps: [string, boolean, string][] = [
    [overview.feishuConfigured && !overview.feishuCanSend ? "设置接收目标" : "配置飞书应用", overview.feishuCanSend, "/settings#feishu"],
    ["选择 AI 引擎", overview.aiReady, "/settings#ai"],
    [work.account.valid && work.account.missing ? "补齐飞书权限" : "授权飞书账号", connected, "/copilot#channels"],
    ["开启自动巡检", config.feishuCopilot.enabled, "/copilot#strategy"],
  ];
  const done = steps.filter(([, ok]) => ok).length;
  const nextStep = steps.find(([, ok]) => !ok);
  const guideOpen = guide ?? Boolean(nextStep && !total);
  const { stats, macDiagnostics: mac } = overview;
  const { briefing } = work;
  const events = [
    ["今日转发", stats.todayForwarded, "累计", stats.forwarded, "forwarded", Send],
    ["今日拦截", stats.todayFiltered, "累计", stats.filtered, "filtered", ShieldCheck],
    ["今日发送失败", stats.todayFailed, "累计", stats.failed, "failed", CircleAlert],
    ["事件总量", stats.total, "今日", stats.todayTotal, "all", ChartColumn],
  ] as const;
  const status: [string, string, string, boolean][] = [
    ["飞书账号", connected ? "授权有效" : work.account.missing && work.account.valid ? "需补权限" : "待授权", "/copilot#channels", connected],
    ["AI 引擎", overview.aiReady ? "已配置" : "未配置", "/settings#ai", overview.aiReady],
    ["自动巡检", work.scan.muted ? "免打扰" : running ? "运行中" : config.feishuCopilot.enabled ? "待检查" : "未开启", "/copilot#strategy", running],
    ["发送通道", work.sender.ready ? (config.feishuCopilot.webAutoFillOnly && work.sender.channel === "web_browser" ? "仅填入" : "已就绪") : "待连接", "/copilot#channels", work.sender.ready],
  ];
  const updates = [
    ...work.recent.filter(item => tabs.includes(item.kind)).map(item => ({
      title: activity(item), detail: item.title, time: item.time,
      path: item.kind === "task" ? "/memory#item-" + item.id : itemTarget(item),
    })),
    ...recentEvents.map(e => ({ title: e.source === "simulator" ? "模拟通知" : "微信通知", detail: e.reason || e.status, path: "/history#event-" + e.id, time: e.createdAt })),
  ].sort((a,b) => b.time.localeCompare(a.time)).slice(0,4);
  return (
    <div className="desk">
      <div className="desk-head">
        <h1>工作台</h1>
        <div className="flex items-center gap-2">
          <button type="button" className="icon-button line" aria-label="快速上手" title="快速上手"
            aria-expanded={guideOpen} onClick={() => toggleGuide(!guideOpen)}><Orbit /></button>
          <button className="icon-button line" onClick={async () => {
            setRefreshing(true);
            try { if (await onRefresh()) onToast("已更新工作台", "ok"); } finally { setRefreshing(false); }
          }} disabled={refreshing} title="刷新工作台" aria-label="刷新工作台"><RefreshCw className={refreshing ? "animate-spin" : ""} /></button>
          <button className="desk-action" onClick={() => onNavigate("/memory#add")}><Plus />新建待办</button>
        </div>
      </div>

      <section className="sky daily-sky" aria-label="今日概览">
        <div className="daily-head">
          <time dateTime={briefing?.dateLabel}>{now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" })}</time>
          <div className="daily-links">
            <MorningPreview config={config} onToast={onToast} onSettings={() => onNavigate("/memory#samples/morningBriefingEnabled")} />
            <button onClick={() => onNavigate("/memory#habits")}><UserRound />个人习惯</button>
          </div>
        </div>
        <div className="sky-text">
          <h2>{greeting}{work.account.name ? "，" + work.account.name : ""}</h2>
          {briefing && briefing.open > 0 ? (
            <button className="daily-dates" onClick={() => onNavigate("/memory#commitments")}
              title={"查看全部 " + briefing.open + " 项未完成承诺"}>
              <span data-late={briefing.overdue > 0}>逾期 <strong>{briefing.overdue}</strong></span>
              <span>今日到期 <strong>{briefing.today}</strong></span>
              <span>明日到期 <strong>{briefing.tomorrow}</strong></span>
              <span>承诺追踪<ChevronRight /></span>
            </button>
          ) : <div className="daily-dates">
            <span>{total ? <>有 <strong>{total}</strong> 件事等你处理</>
              : nextStep ? "设置副驾，筛选待回消息。" : "待处理事项已清空"}</span>
            <button onClick={() => onNavigate("/memory#commitments")}>承诺追踪<ChevronRight /></button>
          </div>}
        </div>
      </section>

      {guideOpen && <section className="surface">
        <button className="line-title" aria-expanded={guideOpen} onClick={() => toggleGuide(!guideOpen)}>
          <Orbit />快速上手 <span className="muted">{done} / {steps.length}</span>
          <ChevronDown className={"ml-auto " + (guideOpen ? "rotate-180" : "")} />
        </button>
        <div className="px-5 pb-5">
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">{steps.map(([name, ok, url]) =>
            <button key={url} className="step" onClick={() => onNavigate(url)} aria-current={url === nextStep?.[2] ? "step" : undefined}>
              {ok ? <><CheckCircle2 className="text-emerald-600" /><span className="sr-only">已完成</span></> :
                url === nextStep?.[2] ? <b>下一步</b> : <Circle />} {name}<ChevronRight className="ml-auto" />
            </button>)}</div>
          <div className="mt-3 flex flex-wrap gap-4 text-sm text-blue-600 dark:text-blue-300">
            <button onClick={() => onNavigate("/settings#general")}>使用模式 · {dev ? "研发工程师" : "通用办公"}</button>
            {dev && <button onClick={() => onNavigate("/memory#projects")}>{overview.projectCount ? "已关联本地工程 · " + overview.projectCount : "关联本地工程（可选）"}</button>}
          </div>
        </div>
      </section>}
      <div className="desk-grid">
        {work.valueReport && <ValuePanel report={work.valueReport} onNavigate={onNavigate} />}
        <WorkQueue {...{ work, tabs, total, nextStep, onRefresh, onToast, onNavigate }} domain={config.feishu.domain}
          notificationMode={config.feishuCopilot.notificationMode} />
        <div className="desk-side">
          <section className="surface">
            <button className="line-title" onClick={() => onNavigate("/matters")}>
              <Radar />事项托管
              <span className="muted ml-auto">{work.matters?.active || 0} 项跟进中</span><ChevronRight />
            </button>
            {work.matters?.highlights.map(item =>
              <button className="service-row" key={item.id} onClick={() => onNavigate("/matters#matter-" + item.id)}>
                <span className="truncate">{item.title}</span>
                <span className="ml-auto shrink-0 text-amber-700 dark:text-amber-300">{item.attention}</span><ChevronRight />
              </button>)}
            <div className="daily-activity">
              <button onClick={() => onNavigate("/memory#commitments-mine")}><strong>{(briefing?.open ?? 0) - (briefing?.waitingForOthers ?? 0)}</strong>谁在等我</button>
              <button onClick={() => onNavigate("/memory#commitments-theirs")}><strong>{briefing?.waitingForOthers ?? 0}</strong>我在等谁</button>
              <button onClick={() => onNavigate("/matters#new")}><strong>＋</strong>新建托管</button>
            </div>
          </section>
          {nextStep && !guideOpen && <button className="step" aria-current="step" onClick={() => onNavigate(nextStep[2])}>
            <b>下一步</b>{nextStep[0]}<ChevronRight className="ml-auto" />
          </button>}
          <section className="surface">
            <div className="line-title"><Activity />运行状态
              <button className="icon-button ml-auto" onClick={() => onNavigate("/settings#general")} title="设置" aria-label="打开设置"><Settings2 /></button>
            </div>
            {status.map(([label, text, url, ok]) =>
              <button className="service-row" key={label} onClick={() => onNavigate(url)}>
                {label}<span className="ml-auto flex items-center gap-2"><i className={ok ? "online" : ""} />{text}</span><ChevronRight />
              </button>)}
            <button className="service-row" onClick={() => onNavigate("/settings#feishu")}>
              飞书机器人<span className="ml-auto flex items-center gap-2"><i className={overview.feishuCanSend ? "online" : ""} />
                {overview.feishuCanSend ? "已配置" : overview.feishuConfigured ? "缺接收目标" : "待配置"}</span><ChevronRight />
            </button>
            {overview.platform === "darwin" && mac && <button className="service-row" title={mac.hint} onClick={() => onNavigate("/plugins#mac-wechat")}>
              微信通知库<span className="ml-auto flex items-center gap-2"><i className={mac.readable ? "online" : ""} />
                {!mac.readable ? "检查权限" : mac.wechatRegistered ? "读取正常" : "等待通知"}</span><ChevronRight />
            </button>}
            <button className="last-scan" onClick={() => onNavigate("/copilot#channels")}><Clock3 />
              {work.scan.last ? "上次巡检　" + when(work.scan.last) : "尚无巡检记录"}</button>
          </section>
          <section className="surface">
            <div className="line-title"><Zap />最近动态</div>
            <div className="daily-activity" role="group" aria-label="今日活动">
              <button onClick={() => onNavigate("/copilot#today-drafts")}>今日草稿 <strong>{work.today.drafts}</strong></button>
              <button onClick={() => onNavigate("/memory#today")}>新增记忆 <strong>{work.today.memories}</strong></button>
              {dev && <button onClick={() => onNavigate("/ai-commands#today-completed")}>AI 完成 <strong>{work.today.completed}</strong></button>}
            </div>
            <div className="timeline">
              {!updates.length && <p className="muted px-5 pb-5">消息、任务和记忆的最新进展会显示在这里。</p>}
              {updates.map((u,i) => <button key={i} onClick={() => onNavigate(u.path)}>
                <b>{u.title}</b><time className="muted">{when(u.time)}</time>
                <span className="muted truncate">{u.detail}</span>
              </button>)}
            </div>
          </section>
        </div>
      </div>
      <section className="surface event-strip" aria-label="微信通知与模拟演练统计">
        <h2>微信通知<small>含模拟演练</small></h2>
        {events.map(([name, value, period, count, key, Icon]) =>
          <button key={key} type="button" data-kind={key} data-alert={key === "failed" && value > 0}
            title={"查看微信通知与模拟演练 · " + name} onClick={() => onNavigate("/history#" + (key === "all" ? "all" : "today/" + key))}>
            <Icon aria-hidden="true" />
            <span>{name}<small>{period} {count.toLocaleString("zh-CN")} 条</small></span>
            <strong>{value.toLocaleString("zh-CN")}</strong>
          </button>)}
      </section>
      <section className="surface" id="simulate">
        <button className="line-title" aria-expanded={showTools} onClick={() => setShowTools(!showTools)}>
          <FlaskConical />微信通知模拟器 <span className="muted">默认仅演练</span><ChevronDown className={"ml-auto " + (showTools ? "rotate-180" : "")} />
        </button>
        {showTools && <Simulator {...{onToast, onRefresh, recentEvents, config, onNavigate}} />}
      </section>
    </div>
  );
}

type WorkQueueProps = Pick<Parameters<typeof OverviewPage>[0], "onRefresh" | "onToast" | "onNavigate"> & {
  notificationMode: SafeAppConfig["feishuCopilot"]["notificationMode"];
  work: Workbench;
  tabs: QueueKind[];
  total: number;
  domain: SafeAppConfig["feishu"]["domain"];
  nextStep?: [string, boolean, string];
};

function queueRows(work: Workbench, tabs: QueueKind[], filter: QueueKind | "all") {
  const rows = work.queue.filter(t => filter === "all" ? tabs.includes(t.kind) : t.kind === filter);
  const remaining = new Map(rows.map(item => [item.kind + item.id, item]));
  const focus = new Map<WorkItem, string>();
  // Keep the same order and reasons as the morning card. A focused item is still
  // a normal queue entry, with one set of controls and one contribution to totals.
  for (const entry of work.briefing?.focus.slice(0, 3) ?? []) {
    const key = entry.kind + entry.id;
    const item = remaining.get(key);
    if (item) {
      focus.set(item, entry.reason);
      remaining.delete(key);
    }
  }
  return { focus, tasks: [...focus.keys(), ...remaining.values()] };
}

type QueueAction = "complete" | "postpone";

function WorkQueue({ work, tabs, total, domain, nextStep, onRefresh, onToast, onNavigate, notificationMode }: WorkQueueProps) {
  const [selected, setSelected] = useState<QueueKind | "all">("all");
  const [limit, setLimit] = useState(6);
  const [preview, setPreview] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<{ item: WorkItem; action: QueueAction } | null>(null);
  const undoButton = useRef<HTMLButtonElement>(null);
  const filter = selected !== "all" && tabs.includes(selected) ? selected : "all";
  const { focus, tasks } = queueRows(work, tabs, filter);

  async function mark(item: WorkItem, action: QueueAction, restore = false) {
    if (busy || (item.kind !== "reply" && item.kind !== "task")) return;
    setBusy(true);
    try {
      // Keep status and date changes separate. Do not overwrite edits made on another device.
      const updated = item.kind === "reply"
        ? await api.resolveCopilotDraft(item.id, !restore, item.time)
        : (await api.updateMemory(item.id, action === "postpone"
          ? { dueText: restore ? item.dueText : "明天", expectedUpdatedAt: item.time }
          : { status: restore ? "open" : "done", expectedUpdatedAt: item.time })).item;
      if (item.kind === "reply" && preview === item.id) setPreview(null);
      setUndo(restore ? null : { item: { ...item, time: updated.updatedAt }, action });
      if (restore) onToast(action === "postpone" ? "已恢复原到期日" : "已恢复到待处理", "ok");
      if (!await onRefresh()) onToast("操作已保存，工作台尚未完全刷新，请刷新确认。", "err");
      if (!restore) requestAnimationFrame(() => {
        if (document.activeElement === document.body) undoButton.current?.focus();
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "无法更新，请刷新工作台后重试。", "err");
      void onRefresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="surface queue" aria-label="待处理" aria-busy={busy}>
      <div className="line-title">
        <Inbox /><h2>待处理</h2><span className="tiny-count">{total}</span>
        <button className="queue-action ml-auto" onClick={() => onNavigate("/copilot#strategy/notificationMode")}
          title="调整即时提醒范围">
          {notificationMode === "priority" ? "仅高优和 @我" : notificationMode === "focused" ? "减少群聊提醒" : "标准提醒"}
          <Settings2 />
        </button>
      </div>
      <div className="filter-row" role="group" aria-label="按类型筛选">
        {(["all", ...tabs] as const).map(key => <button key={key} aria-pressed={filter === key}
          onClick={() => { setSelected(key); setLimit(6); setPreview(null); }}>
          {key === "all" ? "全部" : <>
            <span className="max-[380px]:sr-only">{kinds[key].name}</span>
            <span aria-hidden="true" className="min-[380px]:hidden">{kinds[key].short}</span>
            {" "}<span className="filter-count">{work.counts[key]}</span>
          </>}
        </button>)}
      </div>
      {undo && <div className="queue-receipt">
        <CheckCircle2 />
        <span role="status" className="truncate">{undo.action === "postpone" ? "已顺延到明天" :
          undo.item.kind === "reply" ? "已处理，未发送" : "已完成待办"}　{undo.item.title}</span>
        <button className="queue-action" ref={undoButton} disabled={busy} onClick={() => void mark(undo.item, undo.action, true)}><Undo2 />撤销</button>
        <button className="icon-button" disabled={busy} onClick={() => setUndo(null)} aria-label="关闭操作提示"><X /></button>
      </div>}
      {tasks.slice(0, limit).map((item, index) => {
        const {icon: Icon, name} = kinds[item.kind];
        const isReply = item.kind === "reply";
        const expanded = isReply && preview === item.id;
        const action = isReply ? "我已处理" : item.needsReview ? "查看交付" : item.waitingForOthers ? "确认收到" : "完成待办";
        const open = () => onNavigate(itemTarget(item));
        const bucket = item.dueBucket;
        const canPostpone = item.kind === "task" && !item.needsReview && (bucket === "overdue" || bucket === "today") && item.dueText;
        const reason = focus.get(item);
        const secondary = item.state === "failed" || item.waitingForOthers || canPostpone ? name : reason || name;
        return <div className="queue-record" key={item.kind + item.id}>
          {index === 0 && focus.size > 0 && <h3 className="queue-group first"><Star />今日优先</h3>}
          {index === focus.size && focus.size > 0 && <h3 className="queue-group">其他待处理</h3>}
          <div className="queue-item">
            <button className="queue-open" onClick={open} title={"查看详情 · " + item.title}>
              <span className={"source-icon " + item.kind}><Icon /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <strong className="truncate">{item.title}</strong>
                  {item.state === "failed" ? <em>发送失败</em>
                    : item.priority === "high" && secondary === name && <em>高优</em>}
                </span>
                <span className="muted mt-1 flex gap-3">
                  <span className="truncate">{item.digest === "queued" ? "待汇总" : secondary}　<span data-due={bucket}>{item.detail}</span></span>
                  {item.kind !== "task" && <time className="shrink-0" dateTime={item.time}>{when(item.time)}</time>}
                </span>
              </span>
              <ChevronRight className="row-arrow" />
            </button>
            {(isReply || item.kind === "task") && <div className="queue-actions">
              {isReply && <button className="queue-action" aria-label={(expanded ? "收起预览" : "预览") + " · " + item.title}
                aria-expanded={expanded} aria-controls={expanded ? "preview-" + item.id : undefined}
                onClick={() => setPreview(expanded ? null : item.id)}>
                {expanded ? "收起" : "预览"}<ChevronDown className={expanded ? "rotate-180" : ""} />
              </button>}
              {canPostpone && <button disabled={busy} className="queue-action"
                aria-label={"顺延到明天 · " + item.title} onClick={() => void mark(item, "postpone")}>
                <CalendarClock />顺延到明天
              </button>}
              <button disabled={busy} className="queue-action queue-finish" onClick={() => item.needsReview ? open() : void mark(item, "complete")}
                aria-label={action + " · " + item.title} title={isReply ? "移出待处理，不发送消息" : action}>
                {item.needsReview ? <ChevronRight /> : <Check />}{action}
              </button>
            </div>}
          </div>
          {expanded && <ReplyPreview key={item.time} id={item.id} domain={domain} onOpen={open} onToast={onToast} />}
        </div>;
      })}
      {!tasks.length && <div className="quiet">
        <CheckCircle2 /><h3>{filter === "all" ? "暂时没有待处理事项" : "暂无待处理的" + kinds[filter].name}</h3>
        <p>{filter === "all" && nextStep ? "继续设置副驾，让需要回复的消息出现在这里。" :
          filter === "all" ? "可以记下接下来要做的事。" : "查看全部记录，或切换到其他类型。"}</p>
        <button onClick={() => onNavigate(filter !== "all" ? kinds[filter].path : nextStep?.[2] ?? "/memory#add")}>
          {filter !== "all" ? "打开" + kinds[filter].name : nextStep?.[0] ?? "新建待办"} <ArrowRight /></button>
      </div>}
      {tasks.length > limit && <button className="more" onClick={() => setLimit(n => n + 6)}>显示更多 <ChevronDown /></button>}
      {limit >= tasks.length && (filter === "all" ? tabs : [filter]).map(key =>
        work.counts[key] > work.queue.filter(t => t.kind === key).length &&
        <button className="more" key={key} onClick={() => onNavigate(kinds[key].path)}>查看全部{kinds[key].name} <ArrowRight /></button>)}
    </section>
  );
}

function Simulator({ onToast, onRefresh, recentEvents, config, onNavigate }: Pick<Parameters<typeof OverviewPage>[0], "onToast" | "onRefresh" | "recentEvents" | "config" | "onNavigate">) {
  const [sender, setSender] = useState("产品经理-林舟");
  const [subtitle, setSubtitle] = useState("");
  const [body, setBody] = useState("下午 2 点紧急评审上线方案，看到麻烦飞书回我一下！");
  const [dryRun, setDryRun] = useState(true);
  const [running, setRunning] = useState(false);
  const [lastResult, setLastResult] = useState<EventRecord | null>(null);
  async function handleSimulate(e: FormEvent) {
    e.preventDefault();
    if (!dryRun && !window.confirm("通过规则后，将真实推送到 " + config?.feishu.receiveId + "。确定继续吗？")) return;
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
      <div className="grid gap-5 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-7">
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
                  aria-label="发送人或群名"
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
                  aria-label="副标题"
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
                aria-label="微信消息正文"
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
                  checked={!dryRun}
                  onChange={(e) => setDryRun(!e.target.checked)}
                  className="h-4 w-4 rounded accent-blue-600"
                />
                同步推送到飞书（真实发送）
              </label>
              <button
                type="submit"
                disabled={running || (!dryRun && !config?.feishu.receiveId)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {running ? "处理中..." : dryRun ? "仅演练" : "演练并发送到飞书"}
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

        <div className="min-w-0 lg:col-span-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold">最近通知</h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">微信通知记录</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("/history")}
              className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
            >
              查看全部 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-4 divide-y divide-zinc-200 dark:divide-zinc-700">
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
  );
}
