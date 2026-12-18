import { useEffect, useState } from "react";
import { Check, MessageCircle, BellMinus, Pause, Play, RotateCcw } from "lucide-react";
import type { SafeAppConfig } from "../../shared/schemas.js";
import type { ReplyHabitsSnapshot } from "../../shared/replyHabits.js";
import { api } from "../lib/api";
import { ConfirmDialog } from "./ConfirmDialog";

type Props = {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onConfigSaved: (saved: SafeAppConfig) => void;
  onToast: (message: string, tone?: "ok" | "err") => void;
};

export function ReplyHabits({ config, refreshSignal, onConfigSaved, onToast }: Props) {
  const [data, setData] = useState<ReplyHabitsSnapshot>();
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reset, setReset] = useState(false);
  const memory = config?.memory;
  const blocked = !memory?.enabled || !memory.learnFromReplies;
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    api.getHabits(controller.signal).then(res => {
      if (controller.signal.aborted) return;
      setData(res);
      setFailed(false);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [refreshSignal, retry, busy, blocked, memory?.learnReplyHabits]);

  async function update(action: () => Promise<void>, success: string) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      onToast(success, "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(false);
      setReset(false);
    }
  }

  if (failed) return <div role="alert" className="surface p-5 text-sm">
    无法读取个人习惯。<button className="secondary-action" onClick={() => setRetry(retry + 1)}>重试</button>
  </div>;
  if (!data) return <p role="status" className="muted">正在读取习惯…</p>;
  const enabled = data.enabled;
  const remaining = data.minStyleSamples - data.styleSamples;
  const active = data.groups.filter(group => group.digest).length;
  return <div className="space-y-4">
    <section className="surface space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">个人习惯
            <span className={`rounded-md px-2 py-1 text-xs ${enabled ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-zinc-500/10 text-zinc-500"}`}>
              {enabled ? "学习中" : "已暂停"}
            </span>
          </h2>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">近 {data.windowDays} 天 · 共 {data.total} 次有效操作</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {blocked ? <button className="secondary-action" onClick={() => { location.hash = memory?.enabled ? "samples/learnFromReplies" : "samples/enabled"; }}>
            查看学习设置
          </button> : <button className="secondary-action" disabled={busy} onClick={() => void update(async () => {
            const saved = await api.updateConfig({ memory: { learnReplyHabits: !enabled } });
            onConfigSaved(saved);
            setData(await api.getHabits());
          }, enabled ? "习惯学习已暂停" : "习惯学习已恢复")}>
            {enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}{enabled ? "暂停学习" : "恢复学习"}
          </button>}
          <button type="button" className="secondary-action" disabled={busy || data.total === 0} onClick={() => setReset(true)}>
            <RotateCcw className="size-3.5" />清空习惯
          </button>
        </div>
      </div>
      {!enabled && <p className="rounded-lg bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
        {blocked ? "数字记忆或回复学习已关闭。" : ""}暂停期间不再记录或应用新习惯，原有的回复样本由「回复样本与策略」单独管理。
      </p>}
      <dl className="grid grid-cols-2 gap-4 border-t border-zinc-200 pt-4 sm:grid-cols-4 dark:border-zinc-700">
        {([["确认发送", data.sent], ["原会话回复", data.replied], ["表情回复", data.reactions], ["单条忽略", data.dismissed]] as const).map(([title, n]) =>
          <div key={title}><dt className="text-xs text-zinc-500 dark:text-zinc-400">{title}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{n}</dd></div>)}
      </dl>
    </section>
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <section className="surface space-y-3 p-4 sm:p-5">
        <h3 className="flex items-center gap-2 font-semibold"><MessageCircle className="size-4 text-indigo-500"/>回复风格</h3>
        <p className="text-sm leading-6 text-zinc-500 dark:text-zinc-400">已统计 {data.styleSamples} 条本人回复，其中 {data.edited} 条由你改写。原样发送的建议不计入措辞统计。{!enabled || !memory?.injectIntoDrafts ? "目前未用于起草。" : "起草时参考稳定的表达习惯。"}</p>
        {data.preferences.length > 0
          ? <ul className="space-y-3 text-sm">{data.preferences.map(t => <li key={t} className="flex gap-2"><Check className="mt-1 size-4 shrink-0 text-emerald-600"/>{t}</li>)}</ul>
          : <div className="rounded-xl bg-indigo-500/5 p-4 text-sm">
            {remaining > 0 ? <>再积累 {remaining} 条文字回复后开始判断风格
              <progress className="mt-3 block h-1.5 w-full accent-indigo-600" value={data.styleSamples} max={data.minStyleSamples} aria-label="回复风格学习进度"/>
            </> : "你的表达方式还没有稳定规律，暂不添加风格建议。"}
          </div>}
      </section>
      <section className="surface space-y-3 p-4 sm:p-5">
        <h3 className="flex items-center gap-2 font-semibold"><BellMinus className="size-4 text-indigo-500"/>群消息汇总{active > 0 && <span className="text-sm text-indigo-600 dark:text-indigo-300">{active} 个群</span>}</h3>
        <p className="text-sm leading-6 text-zinc-500 dark:text-zinc-400">一个群内有至少 {data.minGroupSamples} 次普通消息操作，且主动忽略占 {data.minDismissPercent}% 以上时，同类新消息改为定时汇总。高优、@我和直接找你的消息仍按原规则提醒。</p>
        {data.groups.length === 0 && <p className="rounded-xl bg-zinc-500/5 p-4 text-sm">还没有主动忽略过普通消息的群聊。</p>}
        <ul className="max-h-80 divide-y divide-zinc-200 overflow-auto dark:divide-zinc-700">
          {data.groups.map(g => <li key={g.chatId} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div><p className="text-sm font-medium">{g.chatName}</p><p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              {g.exempt ? "已排除" : g.digest ? "习惯汇总" : "沿用提醒设置"} · 忽略 {g.dismissed} / {g.total} 次
            </p></div>
            <button className="secondary-action" disabled={busy} onClick={() => void update(async () => {
              setData(await api.exemptHabitGroup(g.chatId, !g.exempt));
            }, g.exempt ? "已恢复这个群的学习" : "已停止学习这个群，后续消息沿用提醒设置")}>{g.exempt ? "恢复此群" : "排除此群"}</button>
          </li>)}
        </ul>
      </section>
    </div>
    <p className="text-xs leading-5 text-zinc-500 dark:text-zinc-400">习惯统计仅在本机保留最近 30 天内最多 1,000 次操作的特征和相关群名，不保存消息正文。模拟、批量忽略和手动标记已处理不参与学习。</p>
    <ConfirmDialog open={reset} title="清空个人习惯？" description="这将删除本机的习惯统计、风格建议和自动汇总依据。已排除的群、回复样本和待办都会保留。清空后无法恢复。" busy={busy}
      confirmLabel="确认清空" onCancel={() => setReset(false)}
      onConfirm={() => void update(async () => { setData(await api.resetHabits()); }, "已清空个人习惯")} />
  </div>;
}
