import { CalendarClock, ExternalLink } from "lucide-react";
import { useState } from "react";
import { getCommitmentTiming } from "../../shared/commitments.js";
import type { MemoryRecord, FeishuDomain } from "../../shared/schemas.js";

export function CommitmentDate({ item, domain, disabled, onChange, helped, onHelped }: {
  item: MemoryRecord;
  domain?: FeishuDomain;
  disabled: boolean;
  helped: boolean;
  onHelped: () => void;
  onChange: (due: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState("");
  const timing = getCommitmentTiming(item);
  const color = timing.bucket === "overdue" ? "text-rose-600 dark:text-rose-300"
    : timing.bucket === "today" ? "text-amber-700 dark:text-amber-300" : "text-zinc-600 dark:text-zinc-400";
  const host = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
  const save = async (value: string) => { if (await onChange(value)) setEditing(false); };
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1.5 text-xs">
    <span className={`inline-flex items-center gap-1 font-medium ${color}`} title={item.dueText}>
      <CalendarClock className="size-3.5"/>{timing.label}{timing.date && <span className="font-normal"> · {timing.date}</span>}
    </span>
    {editing ? <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void save(date.trim()); }}>
      <input aria-label="承诺到期日" autoFocus type="text" value={date} onChange={e => setDate(e.target.value)} maxLength={100}
        onKeyDown={e => { if (e.key === "Escape") setEditing(false); }}
        placeholder="如明天下午 3 点、周五或具体日期"
        className="w-60 max-w-full rounded-lg border border-zinc-300 bg-transparent px-2 py-2 text-sm focus:border-indigo-500 dark:border-zinc-700"/>
      <button type="submit" disabled={disabled} className="text-indigo-600 dark:text-indigo-300">{date.trim() ? "保存日期" : "移除日期"}</button>
      <button type="button" disabled={disabled} onClick={() => setEditing(false)}>取消</button>
    </form> : <>
      <button disabled={disabled} className="py-1 text-indigo-600 dark:text-indigo-300" onClick={() => {
        setDate(item.dueText);
        setEditing(true);
      }}>{item.dueText ? "修改日期" : "设定日期"}</button>
      {(timing.bucket === "overdue" || timing.bucket === "today") &&
        <button className="py-1 text-indigo-600 dark:text-indigo-300" disabled={disabled} onClick={() => void save("明天")}>顺延到明天</button>}
      {helped ? <span className="text-emerald-700 dark:text-emerald-300">已反馈「差点忘了」</span> :
        <button className="py-1 text-indigo-600 dark:text-indigo-300" disabled={disabled} onClick={onHelped}
          title="记录提醒对你有帮助，待办继续保留">差点忘了</button>}
      {item.chatId.startsWith("oc_") && <a className="inline-flex items-center gap-1 py-1 text-indigo-600 dark:text-indigo-300"
        href={`https://${host}/client/chat/open?openChatId=${encodeURIComponent(item.chatId)}`} target="_blank" rel="noopener noreferrer">
        原会话<ExternalLink className="size-3"/>
      </a>}
    </>}
  </div>;
}
