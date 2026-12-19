import { CalendarClock, ExternalLink, MessageSquareText } from "lucide-react";
import { useState } from "react";
import { getCommitmentTiming } from "../../shared/commitments.js";
import type { MemoryRecord, FeishuDomain } from "../../shared/schemas.js";
import { FollowUpDraft } from "./FollowUpDraft";

function followUpText(item: MemoryRecord) {
  const original = item.sourceType === "copilot_incoming" && item.content.startsWith("原消息：")
    ? item.content.slice("原消息：".length).trim() : "";
  const subject = (original || item.title).replace(/\s+/g, " ");
  const excerpt = subject.length > 72 ? subject.slice(0, 72) + "…" : subject;
  const intro = original ? `上次你提到「${excerpt}」，` : `想跟进一下「${excerpt}」，`;
  return intro + "方便说下目前的进展吗？如果时间有调整，也麻烦告诉我一声，谢谢！";
}

export function CommitmentDate({ item, domain, disabled, onChange, helped, onHelped, onDismissDelivery, onManage, onToast }: {
  item: MemoryRecord;
  domain?: FeishuDomain;
  disabled: boolean;
  helped: boolean;
  onHelped: () => void;
  onChange: (due: string) => Promise<boolean>;
  onDismissDelivery: () => void;
  onManage: () => void;
  onToast: (msg: string, tone: "ok" | "err") => void;
}) {
  const [editingAt, setEditingAt] = useState<string | null>(null);
  const editing = editingAt === item.updatedAt;
  const [drafting, setDrafting] = useState(false);
  const [date, setDate] = useState("");
  const timing = getCommitmentTiming(item);
  const waiting = item.direction === "theirs";
  const color = timing.bucket === "overdue" ? "text-rose-600 dark:text-rose-300"
    : timing.bucket === "today" ? "text-amber-700 dark:text-amber-300" : "text-zinc-600 dark:text-zinc-400";
  const host = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
  const save = async (value: string) => { if (await onChange(value)) setEditingAt(null); };
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1.5 text-xs">
    <span className={`inline-flex items-center gap-1 font-medium ${color}`} title={item.dueText}>
      <CalendarClock className="size-3.5"/>{timing.label}{timing.date && <span className="font-normal"> · {timing.date}</span>}
    </span>
    {editing ? <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void save(date.trim()); }}>
      <input aria-label="承诺到期日" autoFocus type="text" value={date} onChange={e => setDate(e.target.value)} maxLength={100}
        onKeyDown={e => { if (e.key === "Escape") setEditingAt(null); }}
        placeholder="如明天下午 3 点、周五或具体日期"
        className="w-60 max-w-full rounded-lg border border-zinc-300 bg-transparent px-2 py-2 text-sm focus:border-indigo-500 dark:border-zinc-700"/>
      <button type="submit" disabled={disabled} className="text-indigo-600 dark:text-indigo-300">{date.trim() ? "保存日期" : "移除日期"}</button>
      <button type="button" disabled={disabled} onClick={() => setEditingAt(null)}>取消</button>
    </form> : <>
      <button disabled={disabled} className="py-1 text-indigo-600 dark:text-indigo-300" onClick={() => {
        setDate(item.dueText);
        setEditingAt(item.updatedAt);
      }}>{item.dueText ? "修改日期" : "设定日期"}</button>
      {!item.delivery && (timing.bucket === "overdue" || timing.bucket === "today") &&
        <button className="py-1 text-indigo-600 dark:text-indigo-300" disabled={disabled} onClick={() => void save("明天")}>
          {waiting ? "继续等到明天" : "顺延到明天"}
        </button>}
      {waiting && !item.delivery && !drafting && <button type="button" disabled={disabled}
        onClick={() => setDrafting(true)} className="inline-flex items-center gap-1 py-1 font-medium text-indigo-600 dark:text-indigo-300">
        <MessageSquareText className="size-3.5" />拟催办
      </button>}
      <button type="button" disabled={disabled} onClick={onManage} className="py-1 text-indigo-600 dark:text-indigo-300">
        托管这件事
      </button>
      {helped ? <span className="text-emerald-700 dark:text-emerald-300">已反馈「差点忘了」</span> :
        <button className="py-1 text-indigo-600 dark:text-indigo-300" disabled={disabled} onClick={onHelped}
          title="记录提醒对你有帮助，待办继续保留">差点忘了</button>}
      {item.chatId.startsWith("oc_") && <a className="inline-flex items-center gap-1 py-1 text-indigo-600 dark:text-indigo-300"
        href={`https://${host}/client/chat/open?openChatId=${encodeURIComponent(item.chatId)}`} target="_blank" rel="noopener noreferrer">
        原会话<ExternalLink className="size-3"/>
      </a>}
    </>}
    {waiting && item.delivery && <div className="basis-full space-y-1 rounded-lg bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <strong>发现交付线索，待验收</strong>
        <time dateTime={item.delivery.at}>{new Date(item.delivery.at).toLocaleString("zh-CN", { hour12: false })}</time>
        <button type="button" disabled={disabled} className="underline underline-offset-2" onClick={onDismissDelivery}>
          忽略线索，继续等待
        </button>
      </div>
      <p className="whitespace-pre-wrap text-sm">{item.delivery.text}</p>
    </div>}
    {waiting && drafting && <FollowUpDraft initial={followUpText(item)}
      label={item.contactName ? "催办草稿 · " + item.contactName : "催办草稿"}
      onToast={onToast} onClose={() => setDrafting(false)} />}
  </div>;
}
