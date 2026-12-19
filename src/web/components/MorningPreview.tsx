import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, CheckSquare, RefreshCw, Send, Star, Sunrise, X } from "lucide-react";
import { commitmentCardTitle, getCommitmentTiming } from "../../shared/commitments.js";
import type { MorningBriefingPayload, SafeAppConfig } from "../../shared/schemas.js";
import { computeDayFreeBusy } from "../../server/core/calendarHelper.js";
import { api } from "../lib/api";

function BriefingContent({ data, group }: { data: MorningBriefingPayload; group: boolean }) {
  const { priorities, openCommitments, pendingDrafts } = data;
  const open = priorities?.open ?? openCommitments.length;
  const date = new Date(data.dateLabel + "T09:00:00");
  // Use the same local calendar day, cancelled-event filter and limits as the Feishu card.
  const day = data.calendarConnected ? computeDayFreeBusy(data.todayEvents, date, { now: date }) : null;
  const events = day ? [
    ...day.allDay.slice(0, 3).map(summary => ({ time: "全天", summary })),
    ...day.busy.slice(0, 8).map(({ start, end, summary }) => ({ time: start + "–" + end, summary })),
  ] : [];
  const heading = "mb-2 flex items-center gap-2 font-semibold text-[var(--ink)]";
  return (
    <div className="divide-y divide-[var(--line)] text-sm">
      <section className="pb-4">
        <div className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-[var(--soft)]">
          <span>待处理草稿 {pendingDrafts}</span>
          {priorities && <>
            <span className={priorities.overdue ? "font-semibold text-rose-600" : ""}>逾期 {priorities.overdue}</span>
            <span>今日到期 {priorities.today}</span>
            <span>明日到期 {priorities.tomorrow}</span>
          </>}
        </div>
        <h3 className={heading}><Star className="size-4 text-blue-600" />今日优先</h3>
        {priorities?.focus.length ? <ol className="space-y-2">
          {priorities.focus.map((item, i) => {
            const title = item.kind === "command" ? "AI 任务 #" + item.id :
              item.waitingForOthers && group ? "承诺 #" + item.id :
              item.kind === "reply" && group ? "飞书回复 #" + item.id : item.title;
            return <li key={item.kind + item.id} className="flex items-baseline gap-2">
              <span className="font-semibold text-blue-600">{i + 1}.</span>
              <span className="min-w-0 flex-1">{title}</span>
              <span className="shrink-0 text-xs text-[var(--soft)]">{item.reason}</span>
            </li>;
          })}
        </ol> : <p className="text-[var(--soft)]">暂时没有需要优先处理的事项。</p>}
      </section>
      {!group && !!data.matters?.attention && <section className="py-4">
        <h3 className={heading}>托管事项需关注（{data.matters.attention}）</h3>
        {data.matters.highlights.map(m => <p key={m.id}>{m.title} · {m.attention}</p>)}
      </section>}
      <section className="py-4">
        <h3 className={heading}><CalendarDays className="size-4 text-blue-600" />今日飞书日程</h3>
        {events.length ? <ul className="space-y-1.5">{events.map(({ time, summary }, i) =>
          <li key={i} className="flex gap-3">
            <span className="w-24 shrink-0 tabular-nums text-[var(--soft)]">{time}</span>
            <span>{summary}</span>
          </li>)}</ul> : <p className="text-[var(--soft)]">
          {day ? "今天暂无日程。" : "未连接飞书日历，可在「飞书副驾」检查日历只读授权。"}
        </p>}
      </section>
      <section className="pt-4">
        <h3 className={heading}><CheckSquare className="size-4 text-blue-600" />承诺待办（{open}）</h3>
        {open > 0 ? <ul className="space-y-2">
          {openCommitments.slice(0, 8).map((task, index) => {
            const timing = getCommitmentTiming(task, date);
            return <li key={task.id}>
              {commitmentCardTitle(task, group)}
              {index < 4 && task.dueText && <span className={"ml-2 text-xs " +
                (timing.bucket === "overdue" ? "text-rose-600" : "text-[var(--soft)]")}>{timing.label}</span>}
            </li>;
          })}
          {open > 8 && <li className="text-[var(--soft)]">另有 {open - 8} 项，可在工作台查看。</li>}
        </ul> : <p className="text-[var(--soft)]">没有未完成的待办。</p>}
      </section>
    </div>
  );
}

export function MorningPreview({ config, onToast, onSettings }: {
  config: SafeAppConfig | null;
  onToast: (msg: string, tone?: "ok" | "err") => void;
  onSettings?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<MorningBriefingPayload | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const titleId = useId();
  const target = config?.feishu;
  const ready = Boolean(target?.appId.trim() && target.hasAppSecret && target.receiveId.trim());
  const group = target?.receiveIdType === "chat_id";

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    const button = trigger.current;
    element.showModal();
    return () => {
      element.close();
      button?.focus({ preventScroll: true });
    };
  }, [open]);

  function close() {
    request.current++;
    setOpen(false);
    setData(null);
  }

  async function preview() {
    const current = ++request.current;
    // The retry button disappears while loading. Keep keyboard focus in the dialog.
    title.current?.focus();
    setData(null);
    setError("");
    setOpen(true);
    try {
      const result = await api.sendMorningBriefing(true);
      if (!result.ok || !result.briefing) throw new Error(result.message || "晨报生成失败。");
      if (request.current === current) setData(result.briefing);
    } catch (err) {
      if (request.current === current) setError(err instanceof Error ? err.message : "无法读取晨报。");
    }
  }

  async function send() {
    if (!data || !target || !ready || sending) return;
    title.current?.focus();
    setSending(true);
    setError("");
    try {
      // The server rechecks the displayed target after loading the latest calendar.
      const result = await api.sendMorningBriefing(false, target);
      if (!result.ok || !result.cardMessageId) {
        setError(result.message || "未收到飞书发送回执，请检查接收目标。");
        return;
      }
      close();
      onToast(result.message, "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : "未确认推送结果，请先在飞书中核对。");
    } finally {
      setSending(false);
    }
  }

  return <>
    <button ref={trigger} type="button" className={onSettings ? undefined : "secondary-action"} aria-haspopup="dialog" onClick={preview}>
      <Sunrise />{onSettings ? "早间简报" : "预览晨报"}
    </button>
    {open && createPortal(
      <dialog ref={dialog} aria-labelledby={titleId} aria-modal="true"
        className="m-auto w-[calc(100%-1.5rem)] max-w-xl overflow-hidden rounded-2xl bg-[var(--paper)] p-0 text-[var(--ink)] shadow-xl"
        onCancel={event => { event.preventDefault(); if (!sending) close(); }}
        onClick={event => { if (!sending && event.target === event.currentTarget) close(); }}>
        <div className="flex max-h-[88dvh] flex-col [overflow-wrap:anywhere]">
          <header className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-3 sm:px-6">
            <Sunrise className="size-5 shrink-0 text-blue-600" />
            <h2 id={titleId} ref={title} tabIndex={-1} className="font-semibold">晨报预览</h2>
            {data && <span className="text-xs text-[var(--soft)]">{data.dateLabel} {data.weekdayLabel}</span>}
            <button type="button" className="icon-button ml-auto" disabled={sending} onClick={close} aria-label="关闭晨报预览"><X /></button>
          </header>
          <div className="overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
            {data ? <BriefingContent data={data} group={group} /> : !error &&
              <p role="status" className="py-6 text-sm text-[var(--soft)]">正在整理待办和日程…</p>}
            {!data && error && <button type="button" className="secondary-action" onClick={preview}><RefreshCw />重试</button>}
          </div>
          <footer className="max-h-[48dvh] shrink-0 space-y-2 overflow-y-auto border-t border-[var(--line)] bg-[var(--subtle)] px-4 py-3 text-xs sm:px-6">
            {error && <p role="alert" className="text-rose-600">{error}</p>}
            {ready ? <p id={titleId + "-target"}>
              确认后按最新数据推送到当前飞书{group ? "群聊" : "接收目标"} <strong>{target?.receiveId}</strong>。
              {group && <span className="font-medium text-amber-700 dark:text-amber-300">群成员可见日程、承诺和联系人，请先核对。</span>}
            </p> : <p id={titleId + "-target"}>仅本地预览。请在「设置 → 飞书接入」配置应用和接收目标后再推送。</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" className="min-h-9 text-sm font-medium text-blue-600 hover:underline" disabled={sending}
                onClick={() => { close(); if (onSettings) onSettings(); else location.hash = "samples/morningBriefingEnabled"; }}>
                晨报设置{config?.memory.enabled && config.memory.morningBriefingEnabled ? " · " + config.memory.morningBriefingTime : ""}
              </button>
              <button type="button" className="desk-action" disabled={!data || !ready || sending}
                aria-describedby={titleId + "-target"} onClick={send}>
                <Send className="size-4" />{sending ? "推送中…" : "确认推送到飞书"}
              </button>
            </div>
          </footer>
        </div>
      </dialog>, document.body)}
  </>;
}
