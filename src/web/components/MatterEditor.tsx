import { useEffect, useState, type FormEvent } from "react";
import { ChevronDown, Link2, Orbit, X } from "lucide-react";
import type { Matter, MatterInput } from "../../shared/matters.js";
import type { LocalProjectRecord, MemoryRecord } from "../../shared/schemas.js";
import { commitmentSubjects } from "../../shared/commitments.js";
import { api } from "../lib/api";

export const matterField = "w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-2 text-sm dark:border-zinc-600";
const examples = ["帮我盯一下客户端发版，直到正式上线", "跟进差旅报销，直到款项到账"];

export function commitmentLabel(task: MemoryRecord) {
  const contact = task.contactName || "对方";
  if (task.direction === "theirs" && task.title.startsWith(contact + " 承诺")) return task.title;
  return (task.direction === "theirs" ? "等" + contact : task.contactName ? contact + "等我" : "我负责") + " · " + task.title;
}

function CommitmentPicker({ selected, onChange }: {
  selected: MemoryRecord[];
  onChange: (items: MemoryRecord[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<MemoryRecord[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    setItems(null);
    setError("");
    const timer = window.setTimeout(() => {
      api.listMemories({ category: "commitment", status: "open", limit: 30, search: query }, { signal })
        .then(result => { if (!signal.aborted) setItems(result.items); })
        .catch(err => { if (!signal.aborted) setError("无法读取承诺，重新展开可重试。" + String(err)); });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query, open]);
  const remove = (id: number) => onChange(selected.filter(m => m.id !== id));
  return <div className="space-y-2">
    <button className="flex items-center gap-2 text-sm font-medium text-blue-600" type="button"
      aria-expanded={open} onClick={() => setOpen(!open)}>
      <Link2 />关联承诺{selected.length > 0 && "（" + selected.length + "/20）"}<ChevronDown className={open ? "rotate-180" : ""} />
    </button>
    {selected.map(item => <div key={item.id} className="flex items-center justify-between gap-3 rounded-lg bg-zinc-50 pl-3 text-sm dark:bg-zinc-800">
      <span>{commitmentLabel(item)}</span>
      <button type="button" className="icon-button" aria-label={"解除关联 " + item.title} onClick={() => remove(item.id)}><X /></button>
    </div>)}
    {open && <div className="space-y-1">
      <input type="search" className={matterField} value={query} onChange={e => setQuery(e.target.value)}
        placeholder="搜索未完成的承诺，最多关联 20 项" aria-label="搜索未完成的承诺"
        onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
      {error ? <div role="alert" className="text-rose-600">{error}</div>
        : !items ? <div role="status" className="muted">正在读取承诺…</div>
        : items.length === 0 ? <div className="muted">没有符合条件的未完成承诺。</div>
        : <div className="max-h-48 overflow-auto">
          {items.map(item => {
            const checked = selected.some(m => m.id === item.id);
            return <label key={item.id} className="flex cursor-pointer items-center gap-2 px-1 py-2 hover:bg-zinc-50 dark:hover:bg-zinc-800">
              <input type="checkbox" checked={checked} disabled={!checked && selected.length >= 20}
                onChange={() => checked ? remove(item.id) : onChange([...selected, item])} />
              {commitmentLabel(item)}
            </label>;
          })}
          {items.length === 30 && <div className="muted">只显示前 30 项，可搜索更多承诺。</div>}
        </div>}
    </div>}
  </div>;
}

function ProjectPicker({ developer, value, onChange }: {
  developer: boolean; value: number; onChange: (id: number) => void;
}) {
  const [projects, setProjects] = useState<LocalProjectRecord[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!developer) return;
    const controller = new AbortController();
    const { signal } = controller;
    api.listLocalProjects({ signal })
      .then(result => {
        if (!signal.aborted) setProjects(result.items.filter(p => p.enabled && p.gitBranch && p.gitBranch !== "svn"));
      })
      .catch(err => { if (!signal.aborted) setError("无法读取本地工程。" + String(err)); });
    return () => controller.abort();
  }, [developer]);
  if (!developer && !value) return null;
  const available = developer && projects?.some(p => p.id === value);
  return <label className="grid min-w-0 gap-1.5">
    本地 Git 工程（可选）
    <select className={matterField} aria-label="本地 Git 工程" value={value} onChange={e => onChange(Number(e.target.value))}>
      <option value={0}>不关联工程</option>
      {value > 0 && !available && <option value={value}>保留已关联的工程 #{value}</option>}
      {developer && projects?.map(p => <option key={p.id} value={p.id}>{p.name}（{p.rootPath}）</option>)}
    </select>
    {error && <span role="alert" className="text-rose-600">{error}</span>}
    <span className="muted">{!developer ? "通用办公模式下暂停跟进工程。"
      : projects && value && !available ? "原工程不可用，可保留关联或改选其他工程。"
      : projects?.length === 0 ? "暂无可选工程，可在数字记忆中登记并启用 Git 工程。"
      : "每 5 分钟从所选工程的本地 Git 提交标题中匹配关键词，不拉取远端。"}</span>
  </label>;
}

export function MatterEditor({ item, commitment, busy, developer, onCancel, onSave }: {
  item?: Matter;
  commitment?: MemoryRecord;
  busy: boolean;
  developer: boolean;
  onCancel?: () => void;
  onSave: (data: MatterInput) => void;
}) {
  const [title, setTitle] = useState(item?.title ?? commitment?.title.slice(0, 120) ?? "");
  const [goal, setGoal] = useState(item?.goal ?? "");
  const [dueText, setDueText] = useState(item?.dueText ?? commitment?.dueText ?? "");
  const [keywords, setKeywords] = useState(() => {
    if (item) return item.keywords.join("、") === item.title.slice(0, 60) ? "" : item.keywords.join("、");
    if (commitment?.direction !== "theirs" || !commitment.sourceRef.startsWith("counterparty:")) return "";
    return commitmentSubjects(commitment.content).filter(s => s.length <= 60).slice(0, 3).join("、");
  });
  const [projectId, setProjectId] = useState(item?.projectId ?? 0);
  const [links, setLinks] = useState(item?.commitments ?? (commitment ? [commitment] : []));
  const [more, setMore] = useState(Boolean(item || commitment));
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);

  function save(e: FormEvent) {
    e.preventDefault();
    const terms = [...new Set(keywords.split(/[,，、;；\n]/).map(s => s.trim()).filter(Boolean))];
    if (terms.length > 8 || terms.some(term => term.length < 2 || term.length > 60)) {
      setMore(true);
      setError("最多填写 8 个关键词，每个 2 到 60 字。");
      return;
    }
    setError("");
    onSave({ title: title.trim(), goal: goal.trim(), dueText: dueText.trim(), keywords: terms,
      ...(projectId !== (item?.projectId ?? 0) && { projectId }),
      commitmentIds: links.map(m => m.id) });
  }

  return <form onSubmit={save} data-dirty={dirty} className="surface p-4 text-sm sm:p-6"
    onChange={e => { if (!(e.target instanceof HTMLInputElement && e.target.type === "search")) setDirty(true); }}>
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        <Orbit className="text-blue-600" />{item ? "编辑托管事项" : "想让我帮你盯着什么？"}
      </h2>
      <input className={matterField} type="text" value={title} minLength={2} maxLength={120} required autoFocus
        aria-label="托管事项" onChange={e => setTitle(e.target.value)} placeholder="写下你想跟进的事，也可以说「直到…」" />
      {title && title.trim().length < 2 && <p className="text-amber-600">事项名称至少需要 2 个字。</p>}
      {!item && !commitment && !title && <div className="flex flex-wrap gap-x-5 gap-y-2">
        {examples.map(example => <button key={example} type="button" className="text-left text-blue-600 hover:underline"
          onClick={() => { setTitle(example); setDirty(true); }}>{example}</button>)}
      </div>}
      <button type="button" className="flex items-center gap-1 text-zinc-500" aria-expanded={more}
        onClick={() => setMore(!more)}>
        <ChevronDown className={more ? "rotate-180" : ""} />{more ? "收起设置" : "设置完成条件、期限、关键词和关联来源"}
      </button>
      <div hidden={!more} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <label className="grid gap-1.5">完成条件
            <input className={matterField} type="text" placeholder="例如正式上线，并通过验收" maxLength={300}
              value={goal} onChange={e => setGoal(e.target.value)} />
          </label>
          <label className="grid gap-1.5">截止日期
            <input className={matterField} type="text" placeholder="如本周五" maxLength={100}
              value={dueText} onChange={e => setDueText(e.target.value)} />
          </label>
        </div>
        <label className="grid gap-1.5">关键词
          <input className={matterField} type="text" placeholder="例如客户端发版、版本验收"
            value={keywords} onChange={e => setKeywords(e.target.value)} />
          <span className="muted">留空时按标题生成。多个词用顿号分隔，匹配任意一个就记录进展。</span>
        </label>
        {more && <ProjectPicker developer={developer} value={projectId} onChange={setProjectId} />}
        <CommitmentPicker selected={links} onChange={rows => { setLinks(rows); setDirty(true); }} />
      </div>
      {error && <div role="alert" className="text-rose-600">{error}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="desk-action" disabled={busy || title.trim().length < 2}>
          {busy ? "保存中…" : item ? "保存修改" : "开始托管"}
        </button>
        {onCancel && <button type="button" className="secondary-action" onClick={onCancel}>取消</button>}
      </div>
    </fieldset>
  </form>;
}
