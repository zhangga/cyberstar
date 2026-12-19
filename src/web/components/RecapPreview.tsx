import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChartNoAxesCombined, RefreshCw, Send, X } from "lucide-react";
import { commitmentCardTitle, getCommitmentTiming } from "../../shared/commitments.js";
import type { MemoryRecapPayload, SafeAppConfig } from "../../shared/schemas.js";
import { recapTrendRows, type ValueReport } from "../../shared/valueReport.js";
import { api } from "../lib/api";

function ValuePreview({ report }: { report: ValueReport }) {
  const [period, setPeriod] = useState<1 | 7 | 30>(1);
  const range = period === 7 ? report.week : period === 30 ? report.month : null;
  const total = range?.total ?? report.today;
  const days = range?.days ?? [report.today];
  const tracked = days.filter(day => day.tracked);
  const step = period === 30 ? 5 : 1;
  const rate = (n: number | null) => n == null ? "—" : n + "%";
  const metrics = [
    ["估算省下操作", total.saved + " 次", "草稿采纳率", rate(total.adoptionRate)],
    ["少打扰", total.avoided + " 次", "提醒压缩率", rate(total.compressionRate)],
    ["提醒后完成", total.afterReminder + " 项", "按时完成率", rate(total.onTimeRate)],
  ];
  return <section className="space-y-3 tabular-nums">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">价值统计</h3>
      <div role="group" aria-label="复盘统计周期" className="flex rounded-lg bg-[var(--subtle)] p-1 text-xs">
        {([1, 7, 30] as const).map(n => <button key={n} type="button" aria-pressed={period === n}
          className="min-h-8 rounded-md px-2 aria-pressed:bg-[var(--paper)] aria-pressed:font-semibold aria-pressed:text-[var(--accent)] aria-pressed:shadow-sm"
          onClick={() => setPeriod(n)}>{n === 1 ? "今日" : "近 " + n + " 天"}</button>)}
      </div>
    </div>
    {!tracked.length ? <p>这段时间尚未开始记录。</p> : <>
      <div className="grid grid-cols-3 divide-x divide-[var(--line)] text-center text-xs">
        {metrics.map(([label, count, ratio, percent]) => <div key={label} className="px-1">
          {label}<strong className="my-1 block text-lg text-[var(--accent)]">{count}</strong>
          <span className="text-[var(--soft)]">{ratio} <span className="whitespace-nowrap">{percent}</span></span>
        </div>)}
      </div>
      <p className="text-xs text-[var(--soft)]">统计提醒后 24 小时内完成的承诺 · 反馈「差点忘了」{total.helped} 项</p>
      {range && <table className="w-full text-right text-xs">
        <caption className="pb-1 text-left text-[var(--soft)]">
          已记录 {tracked.length} 天 · {step === 1 ? "按天" : "每 5 天汇总"}
          {report.startedOn === tracked[0].date && " · 首日数据可能不完整"}
        </caption>
        <thead><tr><th className="py-1 text-left">日期</th><th>省下操作</th><th>少打扰</th><th>提醒后完成</th></tr></thead>
        <tbody>{recapTrendRows(days, step).map(row =>
          <tr key={row.range} className="border-t border-[var(--line)]">
            <th className="py-1 text-left font-normal">{row.range}</th>
            <td>{row.saved} 次</td><td>{row.avoided} 次</td><td>{row.afterReminder} 项</td>
          </tr>)}</tbody>
      </table>}
    </>}
  </section>;
}

function RecapContent({ recap, group }: { recap: MemoryRecapPayload; group: boolean }) {
  const tasks = recap.openCommitments.slice(0, 10);
  const total = recap.totalOpenCommitments ?? recap.openCommitments.length;
  const date = new Date(recap.dateLabel + "T12:00:00");
  return <div className="space-y-4 text-sm">
    {recap.valueReport && <ValuePreview report={recap.valueReport} />}
    <p className="text-xs leading-relaxed text-[var(--soft)]">
      今日回复 {recap.todaySentReplies} 条 · 新建草稿 {recap.todayDraftsCreated} 条 · 待确认 {recap.pendingDrafts} 条<br />
      新增记忆 {recap.todayMemoriesAdded} 条 · 学习回复样本 {recap.todaySamplesLearned} 条
    </p>
    <section className="space-y-2 border-t border-[var(--line)] pt-3">
      <h3 className="font-semibold">卡片中的承诺与待办（共 {total} 项）</h3>
      {tasks.length ? <ol className="list-inside list-decimal space-y-1">{tasks.map((task, i) => <li key={task.id}>
        {commitmentCardTitle(task, group)}
        {i < 6 && <span className="ml-2 text-xs text-[var(--soft)]">
          {task.dueText && getCommitmentTiming(task, date).label}
          {recap.helpedIds?.includes(task.id) && " 「差点忘了」已记录"}
        </span>}
      </li>)}</ol> : <p>目前没有待跟进的承诺或待办。</p>}
      {total > tasks.length && <p className="text-xs text-[var(--soft)]">另有 {total - tasks.length} 项仅显示数量。</p>}
    </section>
    {!!recap.recentContacts.length && <section className="space-y-2 border-t border-[var(--line)] pt-3">
      <h3 className="font-semibold">卡片中的近期联系人与样本数</h3>
      <p>{recap.recentContacts.slice(0, 5).map(c => c.contactName + "（" + c.sampleCount + " 条）").join(" · ")}</p>
    </section>}
  </div>;
}

export function RecapPreview({ config, onToast }: {
  config: SafeAppConfig | null;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [recap, setRecap] = useState<MemoryRecapPayload | null>(null);
  const [target, setTarget] = useState<SafeAppConfig["feishu"]>();
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef(0);
  const id = useId();
  const ready = target?.appId.trim() && target.hasAppSecret && target.receiveId.trim();
  const group = target?.receiveIdType === "chat_id";

  function close() {
    request.current++;
    dialog.current?.close();
    setTarget(undefined);
    setRecap(null);
  }

  async function preview() {
    const current = ++request.current;
    setTarget(config?.feishu);
    setError("");
    setRecap(null);
    if (!dialog.current?.open) dialog.current?.showModal();
    try {
      const result = await api.sendDailyMemoryRecap(true);
      if (!result.ok || !result.recap) throw new Error(result.message || "复盘生成失败。");
      if (current === request.current) setRecap(result.recap);
    } catch (err) {
      if (current === request.current) setError(err instanceof Error ? err.message : "无法读取复盘。");
    }
  }

  async function send() {
    if (!recap || !target || !ready || sending) return;
    setSending(true);
    setError("");
    try {
      const result = await api.sendDailyMemoryRecap(false, target);
      if (!result.ok || !result.cardMessageId) throw new Error(result.message || "未收到飞书回执，请先核对推送结果。");
      close();
      onToast(result.message, "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : "请先在飞书核对推送结果。");
    } finally {
      setSending(false);
    }
  }

  return <>
    <button type="button" className="secondary-action" aria-haspopup="dialog" onClick={preview}><ChartNoAxesCombined />预览复盘</button>
    {createPortal(<dialog ref={dialog} aria-labelledby={id}
      className="m-auto w-[calc(100%-1.5rem)] max-w-xl overflow-hidden rounded-2xl bg-[var(--paper)] p-0 text-[var(--ink)] shadow-xl"
      onCancel={e => { e.preventDefault(); if (!sending) close(); }}
      onClick={e => { if (!sending && e.target === e.currentTarget) close(); }}>
      <div className="flex max-h-[88dvh] flex-col [overflow-wrap:anywhere]">
        <header className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-3 sm:px-6">
          <ChartNoAxesCombined className="size-5 text-[var(--accent)]" />
          <h2 id={id} className="font-semibold">复盘预览</h2>
          <span className="text-xs text-[var(--soft)]">{recap?.dateLabel}</span>
          <button type="button" className="icon-button ml-auto" disabled={sending} onClick={close} aria-label="关闭复盘预览"><X /></button>
        </header>
        <div className="overflow-y-auto overscroll-contain p-4 sm:px-6">
          {recap ? <RecapContent recap={recap} group={group} /> : error
            ? <button type="button" className="secondary-action" onClick={preview}><RefreshCw />重试</button>
            : <p role="status" className="py-6 text-sm text-[var(--soft)]">正在整理今日复盘…</p>}
        </div>
        <footer className="max-h-[48dvh] shrink-0 space-y-2 overflow-y-auto border-t border-[var(--line)] bg-[var(--subtle)] px-4 py-3 text-xs sm:px-6">
          {error && <p role="alert" className="text-rose-600">{error}</p>}
          <p id={id + "-target"}>{ready ? <>
            确认后按最新数据推送到飞书{group ? "群聊" : "接收目标"} <strong>{target?.receiveId}</strong>，默认展示今日复盘。
            {group && <strong className="text-amber-700 dark:text-amber-300">群成员可见统计、待办、联系人和样本数，请先核对。</strong>}
          </> : "仅本地预览。请在「设置 → 飞书接入」配置应用和接收目标后再推送。"}</p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" className="min-h-9 text-sm font-medium text-[var(--accent)] hover:underline" disabled={sending}
              onClick={() => { close(); location.hash = "samples/dailyRecapEnabled"; }}>
              复盘设置{config?.memory.enabled && config.memory.dailyRecapEnabled && " · " + config.memory.dailyRecapTime}
            </button>
            <button type="button" className="desk-action" disabled={!recap || !ready || sending} aria-describedby={id + "-target"} onClick={send}>
              <Send className="size-4" />{sending ? "推送中…" : "确认推送到飞书"}
            </button>
          </div>
        </footer>
      </div>
    </dialog>, document.body)}
  </>;
}
