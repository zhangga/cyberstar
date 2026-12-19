import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, CalendarClock, Check, ChevronRight, CircleAlert, CircleCheck, ExternalLink,
  Link2, MessageSquareText, NotebookPen, Pause, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2,
} from "lucide-react";
import type { Matter, MatterEvent, MatterInput, MatterPatch, MatterSignal } from "../../shared/matters.js";
import type { MemoryRecord, SafeAppConfig } from "../../shared/schemas.js";
import { getCommitmentTiming } from "../../shared/commitments.js";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { FollowUpDraft } from "../components/FollowUpDraft";
import { MatterEditor, commitmentLabel, matterField } from "../components/MatterEditor";
import { api, ApiError, request } from "../lib/api";

type Props = {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onNavigate: (target: string) => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
};
const signals = { progress: "跟进中", blocked: "有阻塞", review: "待确认" };
const filters = { all: "全部", attention: "需关注", paused: "已暂停", done: "已完成" };
type Filter = keyof typeof filters;
const matches = (m: Matter, filter: Filter) => filter === "all" || m.status === filter ||
  (filter === "attention" && m.status === "active" && !!m.attention);
const path = (id: number) => "/matters#matter-" + id;
const dateTime = (at: string) => new Date(at).toLocaleString("zh-CN", {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  year: new Date(at).getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
});

function Status({ item }: { item: Matter }) {
  if (item.status !== "active") return <span className="muted">{filters[item.status]}</span>;
  return <span className={"text-xs font-medium " + (item.attention ? "text-amber-600" : "text-emerald-600")}>
    {signals[item.signal]}
  </span>;
}

function EventLink({ event, config, onNavigate }: Pick<Props, "config" | "onNavigate"> & { event: MatterEvent }) {
  if (event.source === "message" && event.chatId?.startsWith("oc_") && config) {
    const host = config.feishu.domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    return <a href={`https://${host}/client/chat/open?openChatId=${encodeURIComponent(event.chatId)}`}
      target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-blue-600">
      原会话<ExternalLink />
    </a>;
  }
  if (!/^\d+$/.test(event.ref)) return null;
  const target = event.source === "command" && config?.ui.mode === "developer" ? "/ai-commands#command-"
    : event.source === "proposal" && config?.extensions.bytedance ? "/plugins#proposal-"
    : event.source === "commitment" ? "/memory#item-" : "";
  return target && <button className="text-blue-600 hover:underline" onClick={() => onNavigate(target + event.ref)}>查看来源</button>;
}

function Timeline({ item, config, onNavigate }: Pick<Props, "config" | "onNavigate"> & { item: Matter }) {
  const [limit, setLimit] = useState(8);
  return <section>
    <h3 className="mb-3 font-semibold">跟进记录</h3>
    <ol>
      {item.events.slice(0, limit).map(event => <li key={event.source + event.ref + event.at}
        className="relative ml-1 border-l border-zinc-200 pb-4 pl-5 last:border-transparent last:pb-0 dark:border-zinc-700">
        <span className={"absolute top-1.5 -left-[5px] size-[9px] rounded-full " +
          (event.source === "system" ? "bg-zinc-400" : event.signal === "blocked" ? "bg-rose-500" :
            event.signal === "review" ? "bg-amber-500" : "bg-blue-500")} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-medium">{event.label}</span>
          {event.source !== "system" && event.signal !== "progress" &&
            <span className={event.signal === "blocked" ? "text-rose-600" : "text-amber-600"}>{signals[event.signal]}</span>}
          <time className="text-zinc-500" dateTime={event.at}>{dateTime(event.at)}</time>
          <EventLink {...{ event, config, onNavigate }} />
        </div>
        <p className="mt-1 whitespace-pre-line">{event.text}</p>
      </li>)}
    </ol>
    {!item.events.length && <p className="muted">还没有新进展，可先补充已知情况。</p>}
    {limit < item.events.length && <button className="mt-3 text-blue-600" onClick={() => setLimit(limit + 12)}>显示更早的记录</button>}
  </section>;
}

function followUpText(item: Matter) {
  const when = getCommitmentTiming(item).date;
  const question = item.signal === "review" ? "现在方便发一下验收结果吗？"
    : item.signal === "blocked" ? "目前还有哪些阻塞，需要我帮忙协调吗？" : "现在进展如何，预计什么时候能完成？";
  return `你好，想跟进一下「${item.title}」${when ? "（原定 " + when + "）" : ""}。${question}`;
}

type Save = (patch: Omit<MatterPatch, "expectedUpdatedAt">, message: string) => Promise<boolean>;

function ProgressNote({ save, close, busy, item }: { save: Save; close: () => void; busy: boolean; item: Matter }) {
  const [note, setNote] = useState("");
  const [override, setOverride] = useState<{ signal: MatterSignal; revision: string }>();
  const changed = override && override.revision !== item.updatedAt;
  const signal = override?.signal ?? item.signal;
  const valid = !busy && !changed && item.status === "active" && (!!note.trim() || signal !== item.signal);
  return <form className="space-y-2" data-dirty={!!note.trim() || signal !== item.signal}
    onSubmit={async e => {
      e.preventDefault();
      if (valid && await save({ note: note.trim() || undefined, signal: override?.signal }, "已更新进展")) close();
    }}>
    {changed && <p role="alert" className="text-amber-600">
      事项有新进展，请重新选择状态。<button type="button" className="underline" onClick={() => setOverride(undefined)}>沿用最新状态</button>
    </p>}
    <textarea className={matterField} rows={2} maxLength={500} autoFocus value={note} aria-label="补充进展"
      placeholder="如已拿到测试包，等明早验收" onChange={e => setNote(e.target.value)} />
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="进展状态" className="rounded-lg border border-zinc-300 bg-transparent px-2 py-2 dark:border-zinc-600"
        value={signal} onChange={e => setOverride({ signal: e.target.value as MatterSignal, revision: item.updatedAt })}>
        <option value="progress">正常跟进</option>
        <option value="blocked">有阻塞</option>
        <option value="review">待确认</option>
      </select>
      <button className="desk-action" disabled={!valid}>记录进展</button>
      <button className="secondary-action" type="button" disabled={busy} onClick={close}>取消</button>
    </div>
  </form>;
}

function MatterDetails({ item, config, onNavigate, onToast, busy, update, remove }: Omit<Props, "refreshSignal"> & {
  item: Matter; busy: boolean;
  update: (item: Matter, patch: Omit<MatterPatch, "expectedUpdatedAt">, message: string) => Promise<boolean>;
  remove: (item: Matter) => Promise<boolean>;
}) {
  const [panel, setPanel] = useState<"note" | "draft" | null>(null);
  const [editing, setEditing] = useState<Matter | null>(null);
  const [deleting, setDeleting] = useState<Matter | null>(null);
  const timing = getCommitmentTiming(item);
  const active = item.status === "active";
  const save: Save = (patch, message) => update(item, patch, message);
  const close = () => setPanel(null);
  if (editing) return <>
    {editing.updatedAt !== item.updatedAt && <div role="alert" className="mb-3 text-amber-600">
      这件事有新进展，请取消编辑后核对最新内容。
    </div>}
    <MatterEditor item={editing} busy={busy} developer={config?.ui.mode === "developer"} onCancel={() => setEditing(null)}
      onSave={async input => { if (await update(editing, input, "已保存修改")) setEditing(null); }} />
  </>;
  return <article className="surface space-y-4 p-4 text-sm sm:p-5">
    <header>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {item.attention !== signals[item.signal] && <Status item={item} />}
        {item.dueText && <span className="muted inline-flex items-center gap-1.5" title={item.dueText}>
          <CalendarClock />{active ? timing.label : timing.date || item.dueText}
          {active && timing.date && " · " + timing.date}
        </span>}
        <div className="ml-auto flex gap-1">
          <button className="icon-button" aria-label="编辑事项" title="编辑事项" disabled={busy || !!panel}
            onClick={() => setEditing(item)}><Pencil /></button>
          <button className="icon-button" aria-label="删除事项" title="删除事项" disabled={busy || !!panel}
            onClick={() => setDeleting(item)}><Trash2 /></button>
        </div>
      </div>
      <h2 className="mt-1 text-xl font-semibold">{item.title}</h2>
      {item.goal && <p className="mt-1.5">完成条件　{item.goal}</p>}
      <p className="muted mt-1">关键词　{item.keywords.join("、") || item.title}</p>
      {!!item.projectId && <p className="muted mt-1">已关联本地 Git 工程 #{item.projectId}
        {config?.ui.mode === "standard" && "，当前模式下暂停跟进提交"}</p>}
    </header>
    {active && (item.attention || item.nextStep) && <div className={item.attention
      ? "rounded-lg bg-amber-50 px-3.5 py-3 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200" : "text-zinc-500"}>
      {item.attention && <p className="mb-1 flex items-center gap-2 font-semibold"><CircleAlert />{item.attention}</p>}
      {item.nextStep && <p>{item.nextStep}</p>}
    </div>}
    {!active && <p className="muted">{item.status === "done" ? "事项已完成" : "托管已暂停"}，已停止收集进展。</p>}
    {panel === "note" ? <ProgressNote {...{ item, save, busy, close }} />
      : panel === "draft" ? <FollowUpDraft label="跟进草稿" initial={followUpText(item)} onToast={onToast} onClose={close} />
      : <div className="flex flex-wrap items-center gap-2">
        {active ? <>
          <button disabled={busy} className="secondary-action" onClick={() => setPanel("note")}><NotebookPen />补充进展</button>
          <button disabled={busy} className="secondary-action" onClick={() => setPanel("draft")}><MessageSquareText />拟跟进消息</button>
          <button disabled={busy} className="secondary-action" onClick={() => save({ status: "paused" }, "已暂停托管")}><Pause />暂停</button>
        </> : <button disabled={busy} className="secondary-action" onClick={() => save({ status: "active" }, "已恢复托管")}>
          {item.status === "paused" ? <><Play />恢复托管</> : <><RotateCcw />重新打开</>}
        </button>}
        {item.status !== "done" && <button disabled={busy} className="desk-action" onClick={() => save({ status: "done" }, "事项已完成")}>
          <Check />确认完成
        </button>}
      </div>}
    {item.commitments.length > 0 && <section>
      <h3 className="mb-1 font-semibold">关联承诺</h3>
      {item.commitments.map(task => <button key={task.id} className="flex w-full items-center gap-2 py-1.5 text-left text-blue-600"
        onClick={() => onNavigate("/memory#item-" + task.id)}>
        {task.status === "done" ? <CircleCheck /> : <Link2 />}
        <span className="flex-1">{commitmentLabel(task)}</span>
        <span className="muted">{task.status === "done" ? "已完成" : task.status === "archived" ? "已归档"
          : task.delivery ? "待验收" : getCommitmentTiming(task).label}</span>
        <ChevronRight />
      </button>)}
    </section>}
    <hr className="border-zinc-200 dark:border-zinc-700" />
    <Timeline {...{ item, config, onNavigate }} />
    <ConfirmDialog open={!!deleting} title="删除托管事项？" confirmLabel="删除事项" busy={busy}
      description={`将永久删除「${item.title}」及其跟进记录，保留原始承诺和消息。`}
      onCancel={() => setDeleting(null)} onConfirm={async () => {
        if (deleting && !await remove(deleting)) setDeleting(null);
      }} />
  </article>;
}

function NewFromCommitment({ id, ...editor }: { id: number; busy: boolean; developer: boolean; onCancel: () => void; onSave: (input: MatterInput) => void }) {
  const [source, setSource] = useState<MemoryRecord>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api.listMemories({ category: "commitment", status: "open", focusId: id, limit: 1 }, { signal })
      .then(result => {
        if (signal.aborted) return;
        const task = result.items.find(m => m.id === id);
        if (task) setSource(task);
        else setError("找不到未完成的原承诺，请返回核对。");
      })
      .catch(err => { if (!signal.aborted) setError("无法读取原承诺。" + String(err)); });
    return () => controller.abort();
  }, [id]);
  if (error) return <div role="alert">{error} <button className="text-blue-600" onClick={editor.onCancel}>返回</button></div>;
  return source ? <MatterEditor {...editor} commitment={source} /> : <div role="status">正在读取承诺…</div>;
}

export function MattersPage({ config, refreshSignal, onNavigate, onToast }: Props) {
  const [hash, setHash] = useState(location.hash);
  const [items, setItems] = useState<Matter[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [defaultId, setDefaultId] = useState<number>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    const jump = () => setHash(location.hash);
    const tick = window.setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
    window.addEventListener("hashchange", jump);
    return () => { window.clearInterval(tick); window.removeEventListener("hashchange", jump); };
  }, []);
  useEffect(() => {
    const current = ++generation.current;
    const controller = new AbortController();
    const { signal } = controller;
    request<{ items: Matter[] }>("/api/matters", { signal }).then(data => {
      if (signal.aborted || generation.current !== current) return;
      setItems(data.items);
      setError("");
    }).catch(err => {
      if (!signal.aborted && generation.current === current) setError("托管事项读取失败。" + String(err));
    });
    return () => controller.abort();
  }, [refreshSignal, revision]);

  const focusId = Number(/^#matter-(\d+)$/.exec(hash)?.[1]);
  const sourceId = Number(/^#commitment-(\d+)$/.exec(hash)?.[1]);
  const creating = hash === "#new" || !!sourceId || (!focusId && items?.length === 0);
  const visible = items?.filter(item => matches(item, filter)) ?? [];
  const selected = focusId ? items?.find(item => item.id === focusId)
    : visible.find(item => item.id === defaultId) ?? visible[0];
  useEffect(() => {
    if (selected && !focusId) setDefaultId(selected.id);
  }, [selected?.id, focusId]);

  function navigate(target: string, nextFilter?: Filter) {
    if (busy || (document.querySelector('main [data-dirty="true"]') && !window.confirm("放弃还没保存的修改？"))) return;
    if (nextFilter) {
      setFilter(nextFilter);
      setDefaultId(undefined);
    }
    onNavigate(target);
  }
  async function write(previous: Matter | null, data: MatterInput | MatterPatch | null, message: string) {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await request<{ item: Matter }>(previous ? "/api/matters/" + previous.id : "/api/matters", {
        method: !previous ? "POST" : data ? "PATCH" : "DELETE",
        body: JSON.stringify(data ?? { expectedUpdatedAt: previous?.updatedAt }),
      });
      ++generation.current;
      const next = data && result.item;
      setItems(rows => {
        const rest = (rows ?? []).filter(row => row.id !== previous?.id);
        return next ? [next, ...rest] : rest;
      });
      if (location.pathname === "/matters" && location.hash === hash) {
        if (!next || !matches(next, filter)) setFilter("all");
        if (!next || focusId !== next.id) onNavigate(next ? path(next.id) : "/matters");
      }
      onToast(message, "ok");
      refresh();
      return true;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) refresh();
      onToast(err instanceof Error ? err.message : String(err), "err");
      return false;
    } finally { setBusy(false); }
  }
  const create = (input: MatterInput) => { void write(null, input, "已开始托管"); };
  const back = () => navigate("/matters");
  const feishuOff = config && !config.feishuCopilot.enabled;
  const developer = config?.ui.mode === "developer";
  return <div className="desk text-sm [overflow-wrap:anywhere]">
    <div className="desk-head">
      <h1>事项托管</h1>
      <div className="flex gap-2">
        <button className="icon-button line" aria-label="刷新托管事项" title="刷新托管事项" disabled={busy} onClick={refresh}><RefreshCw /></button>
        {!creating && <button className="desk-action" disabled={busy} onClick={() => navigate("/matters#new")}><Plus />新建托管</button>}
      </div>
    </div>
    {error && <div role="alert" className="text-rose-600">{error} <button className="underline" onClick={refresh}>重试</button></div>}
    {config && (!config.memory.enabled || feishuOff) && <p className="text-amber-600">
      {!config.memory.enabled ? "数字记忆已关闭。" : "飞书自动巡检未开启。"}无法自动跟进飞书消息。
      <button className="ml-2 underline" onClick={() => onNavigate(!config.memory.enabled ? "/memory#samples" : "/copilot#strategy")}>查看设置</button>
    </p>}
    {items === null ? !error && <div role="status">正在读取托管事项…</div>
      : creating ? <>
        {sourceId ? <NewFromCommitment key={sourceId} id={sourceId} busy={busy} developer={developer} onSave={create}
          onCancel={() => onNavigate("/memory#task-" + sourceId)} />
          : <MatterEditor busy={busy} developer={developer} onSave={create} onCancel={items.length ? back : undefined} />}
        <p className="muted">从现在起，在本机匹配授权范围内的新飞书消息{developer && "、AI 任务"}
          {config?.extensions.bytedance && "、工单提案"}和关联承诺。发现交付线索后，由你确认完成。</p>
      </> : <>
        {!!focusId && <button className="flex w-fit items-center gap-1 text-blue-600 lg:hidden" onClick={back}><ArrowLeft />返回列表</button>}
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(285px,1fr)_minmax(0,2fr)]">
          <section className={"surface overflow-hidden " + (focusId ? "hidden lg:block" : "")}>
            <div className="filter-row pt-4" role="group" aria-label="筛选托管事项">
              {(Object.keys(filters) as Filter[]).map(key => <button key={key} aria-pressed={filter === key}
                disabled={busy} onClick={() => { if (filter !== key) navigate("/matters", key); }}>
                {filters[key]} <span className="filter-count">{items.filter(row => matches(row, key)).length}</span>
              </button>)}
            </div>
            <div className="max-h-[68vh] overflow-auto">
              {visible.map(row => <button key={row.id} disabled={busy} aria-current={row.id === selected?.id || undefined}
                onClick={() => navigate(path(row.id))}
                className="queue-item lg:aria-[current=true]:bg-blue-50 lg:dark:aria-[current=true]:bg-blue-500/10">
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
                    <Status item={row} />
                    <time className="text-zinc-500" dateTime={row.updatedAt}>{dateTime(row.updatedAt)}</time>
                  </div>
                  <strong className="line-clamp-2">{row.title}</strong>
                  <span className={"mt-1 line-clamp-1 text-xs " + (row.attention ? "text-amber-600" : "text-zinc-500")}>
                    {(row.attention !== signals[row.signal] && row.attention) || row.events[0]?.text || row.goal}
                  </span>
                </div>
                <ChevronRight className="row-arrow" />
              </button>)}
              {!visible.length && <p className="muted p-5">没有符合条件的事项。</p>}
            </div>
          </section>
          <div className={focusId ? "min-w-0" : "hidden min-w-0 lg:block"}>
            {selected ? <MatterDetails key={selected.id} item={selected} {...{ config, busy, onNavigate, onToast }}
              update={(row, patch, message) => write(row, { ...patch, expectedUpdatedAt: row.updatedAt }, message)}
              remove={row => write(row, null, "已删除托管事项")} />
              : !!focusId && <div role="alert">找不到这件事。<button className="text-blue-600" onClick={back}>返回列表</button></div>}
          </div>
        </div>
      </>}
  </div>;
}
