import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  MessageSquareShare,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Search,
  Plus,
  ListChecks,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  AiCommandCommitMode,
  AiCommandCounts,
  AiCommandEngine,
  AiCommandExecutionPolicy,
  AiCommandRecord,
  AiCommandTaskMode,
  CopilotDraftRecord,
  KnowledgeReply,
  LocalProjectRecord,
  SafeAppConfig,
} from "../../shared/schemas.js";
import { AI_COMMAND_FILTERS } from "../../shared/aiCommandFilters.js";
import { api } from "../lib/api";
import { focusSetting } from "../lib/settingsSearch";
import { Badge, Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

const STATUS_META: Record<string, { label: string; tone: string }> = {
  queued: { label: "排队中", tone: "standby" },
  running: { label: "执行中", tone: "standby" },
  awaiting_confirm: { label: "待确认", tone: "high" },
  committing: { label: "提交中", tone: "standby" },
  executing: { label: "动作执行中", tone: "standby" },
  committed: { label: "已提交", tone: "live" },
  completed: { label: "已完成", tone: "forwarded" },
  reverted: { label: "已回退", tone: "filtered" },
  cancelled: { label: "已取消", tone: "filtered" },
  failed: { label: "失败", tone: "failed" },
};

const ENGINE_LABELS: Record<AiCommandEngine, string> = {
  codex_cli: "Codex CLI",
  agy_cli: "Antigravity CLI",
  openai_tools: "OpenAI API + 本地工具",
};

const filters = [
  { status: "all", count: "total" },
  ...AI_COMMAND_FILTERS,
  { status: "today_completed", count: "todayCompleted" },
] as const;
const sections = [
  { id: "history", label: "任务记录", Icon: ListChecks },
  { id: "new", label: "新建任务", Icon: Plus },
  { id: "config", label: "执行策略", Icon: ShieldCheck },
] as const;

function getLocation() {
  const hash = location.hash.slice(1);
  const field = /^config\/(\w+)$/.exec(hash)?.[1];
  const section = field ? "config" : sections.find((tab) => tab.id === hash)?.id ?? "history";
  const commandId = /^command-\d+$/.test(hash) ? Number(hash.slice(8)) : null;
  const statusFilter =
    hash === "today-completed" ? "today_completed" :
      hash === "pending" ? "awaiting_confirm" : hash === "active" || Object.hasOwn(STATUS_META, hash) ? hash : "all";
  return { section, statusFilter, commandId, field };
}

function replyFor(cmd: AiCommandRecord) {
  return (
    cmd.suggestedChatReply ||
    (cmd.commitHash ? `${cmd.summary || "问题已修复"}（已提交 ${cmd.commitHash}）。` : cmd.summary)
  );
}

type EditField = "commit" | "action" | "reply" | "followup";
type TaskEdit = { turn: number } & Partial<Record<EditField, string>>;
type TaskEdits = Record<number, TaskEdit>;

function taskEdit(edits: TaskEdits, cmd: AiCommandRecord) {
  const edit = edits[cmd.id];
  return edit?.turn === cmd.turnCount ? edit : undefined;
}

// Filtering out a task must not discard its edits. Only a newer turn or an
// operation which has settled the edited field can invalidate that field.
function reconcileEdits(prev: TaskEdits, items: AiCommandRecord[]): TaskEdits {
  if (!Object.keys(prev).length) return prev;
  const next = { ...prev };
  for (const cmd of items) {
    const edit = taskEdit(prev, cmd);
    if (!edit || cmd.status === "reverted") {
      delete next[cmd.id];
      continue;
    }
    const kept = { ...edit };
    if (cmd.status !== "awaiting_confirm" && cmd.status !== "committing") {
      delete kept.commit;
      delete kept.action;
    }
    if (cmd.replySent || cmd.replyFilled) delete kept.reply;
    if (Object.keys(kept).length === 1) delete next[cmd.id];
    else next[cmd.id] = kept;
  }
  return next;
}

export function AiCommandPage({
  config,
  refreshSignal,
  contextSignal = 0,
  onConfigSaved,
  onReloadApp,
  onToast,
}: {
  config: SafeAppConfig;
  refreshSignal: number;
  contextSignal?: number;
  onConfigSaved: (saved: SafeAppConfig) => void;
  onReloadApp: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [commands, setCommands] = useState<AiCommandRecord[]>([]);
  const [results, setResults] = useState<{ counts: AiCommandCounts; totalAll: number; query: string; replyFillOnly: boolean }>();
  const [projects, setProjects] = useState<LocalProjectRecord[]>([]);
  const [recentDrafts, setRecentDrafts] = useState<CopilotDraftRecord[]>([]);
  const [route, setLocation] = useState(getLocation);
  const { section, statusFilter, commandId, field } = route;
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [loadedKey, setLoadedKey] = useState("");
  const [loadError, setLoadError] = useState("");
  const [policyChanges, setPolicyChanges] = useState<Partial<SafeAppConfig["aiCommand"]>>({});
  const [contextRefresh, setContextRefresh] = useState(0);
  const revision = useRef(0);
  const loadKey = JSON.stringify([statusFilter, commandId, query]);
  const loaded = loadedKey === loadKey && query === search.trim();
  const counts = search.trim() === results?.query ? results.counts : null;
  const selectedFilter = filters.find(filter => filter.status === statusFilter);
  const selectedCount = selectedFilter && counts ? counts[selectedFilter.count] : undefined;
  const [expandedDiff, setExpandedDiff] = useState<Record<number, boolean>>({});
  const [edits, setEdits] = useState<TaskEdits>({});
  const [notify, setNotify] = useState<{ cmd: AiCommandRecord; text: string; fillOnly: boolean } | null>(null);
  function editTask(cmd: AiCommandRecord, key: EditField, value: string, initial = "") {
    setEdits(prev => {
      const next = { ...prev };
      const edit: TaskEdit = { turn: cmd.turnCount, ...taskEdit(prev, cmd) };
      if (value === initial) delete edit[key];
      else edit[key] = value;
      if (Object.keys(edit).length === 1) delete next[cmd.id];
      else next[cmd.id] = edit;
      return next;
    });
  }

  function acceptTaskUpdate(item: AiCommandRecord) {
    setEdits(prev => reconcileEdits(prev, [item]));
  }
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<
    | null
    | { type: "clear" }
    | { type: "commit-push"; cmd: AiCommandRecord }
    | { type: "execute-action"; cmd: AiCommandRecord }
    | { type: "revert"; cmd: AiCommandRecord }
  >(null);

  // Manual trigger / test form
  const [cmdText, setCmdText] = useState("");
  const [knowledge, setKnowledge] = useState<KnowledgeReply | null>(null);
  const [selectedTaskMode, setSelectedTaskMode] = useState<"auto" | AiCommandTaskMode>("auto");
  const [selectedProjectId, setSelectedProjectId] = useState<number>(0);
  const [selectedDraftId, setSelectedDraftId] = useState<number>(0);
  const [sendCard, setSendCard] = useState(true);

  const savedPolicy = config.aiCommand;
  const configDirty = Object.keys(policyChanges).length > 0;
  const {
    enabled, prefix, engine, commitMode, executionPolicy, enableFullLocalCapabilities,
    allowDirectCommitKeyword, allowExternalActionExecution, allowBareBotDm, timeoutSeconds,
    lookbackMinutes, codexModel, agyModel, extraSystemPrompt,
  } = { ...savedPolicy, ...policyChanges };

  function changePolicy<K extends keyof typeof savedPolicy>(key: K, value: (typeof savedPolicy)[K]) {
    setPolicyChanges(prev => {
      const next = { ...prev };
      if (value === savedPolicy[key]) delete next[key];
      else next[key] = value;
      return next;
    });
  }

  useEffect(() => {
    if (field) focusSetting(`aiCommand.${field}`);
  }, [route, field]);

  const unsaved = Boolean(
    cmdText ||
      configDirty ||
      Object.keys(edits).length,
  );

  useEffect(() => {
    const navigate = () => {
      const next = getLocation();
      setLocation(next);
      if (next.section !== "history" || next.commandId) {
        setSearch("");
        setQuery("");
      }
    };
    window.addEventListener("hashchange", navigate);
    window.addEventListener("popstate", navigate);
    return () => {
      window.removeEventListener("hashchange", navigate);
      window.removeEventListener("popstate", navigate);
    };
  }, []);

  function show(hash: string) {
    const previous = location.href;
    if (location.hash !== "#" + hash) history.pushState(null, "", "#" + hash);
    window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: previous, newURL: location.href }));
    window.scrollTo(0, 0);
  }

  useEffect(() => {
    if (section !== "new") return;
    let active = true;
    void Promise.all([api.listLocalProjects(), api.listCopilotDrafts({ limit: 10 })])
      .then(([projectList, draftList]) => {
        if (!active) return;
        setProjects(projectList.items);
        setRecentDrafts(draftList.items);
      })
      .catch((err) => {
        if (active) onToast(err instanceof Error ? err.message : String(err), "err");
      });
    return () => {
      active = false;
    };
  }, [section, contextRefresh, contextSignal, refreshSignal, onToast]);

  const missingProject = selectedTaskMode !== "action" && selectedProjectId > 0 &&
    !projects.some(p => p.id === selectedProjectId);
  const missingDraft = selectedDraftId > 0 && !recentDrafts.some(d => d.id === selectedDraftId);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadData = useCallback(async () => {
    const id = ++revision.current;
    try {
      const { items, counts, totalAll, replyFillOnly } = await api.listAiCommands({
        status: statusFilter,
        search: query,
        limit: 50,
      });
      if (commandId && !query && !items.some((item) => item.id === commandId)) {
        const detail = await api.getAiCommand(commandId).catch(() => null);
        if (detail?.item) items.unshift(detail.item);
      }
      if (revision.current !== id) return;
      setCommands(items);
      setEdits(prev => reconcileEdits(prev, items));
      setResults({ counts, totalAll, query, replyFillOnly });
      setLoadedKey(loadKey);
      setLoadError("");
    } catch (err) {
      if (id === revision.current) setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [loadKey, statusFilter, commandId, query]);

  useEffect(() => {
    if (!loaded || !commandId || query) return;
    document.getElementById(`command-${commandId}`)?.scrollIntoView({ block: "start" });
  }, [loaded, commandId, query]);

  const loadRef = useRef(loadData);
  loadRef.current = loadData;
  useEffect(() => {
    void loadData();
  }, [loadData, refreshSignal]);

  async function handleToggleEnabled(next: boolean) {
    setBusy("toggle");
    try {
      const saved = await api.updateConfig({ aiCommand: { enabled: next } });
      onConfigSaved(saved);
      onToast(`${activePrefix} 聊天指令监听已${next ? "开启" : "关闭"}`, "ok");
      await onReloadApp();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveConfig(e: FormEvent) {
    e.preventDefault();
    if (busy || !configDirty) return;
    setBusy("save-cfg");
    try {
      const patch = { ...policyChanges };
      if (patch.prefix !== undefined) patch.prefix = patch.prefix.trim() || "/ai";
      if (patch.codexModel !== undefined) patch.codexModel = patch.codexModel.trim();
      if (patch.agyModel !== undefined) patch.agyModel = patch.agyModel.trim();
      if (patch.extraSystemPrompt !== undefined) patch.extraSystemPrompt = patch.extraSystemPrompt.trim();
      const saved = await api.updateConfig({ aiCommand: patch });
      onConfigSaved(saved);
      setPolicyChanges({});
      onToast("AI 任务执行策略已保存并生效", "ok");
      await onReloadApp();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRunCommand(e: FormEvent) {
    e.preventDefault();
    if (missingProject || missingDraft) {
      onToast("可选工程或最近草稿已变化，请重新选择后再提交。", "err");
      return;
    }
    if (!cmdText.trim()) {
      onToast("请输入任务内容", "err");
      return;
    }
    setBusy("run");
    setKnowledge(null);
    try {
      const res = await api.runAiCommand({
        rawText: cmdText.trim(),
        projectId: selectedTaskMode === "action" ? undefined : selectedProjectId || undefined,
        linkedDraftId: selectedDraftId || undefined,
        taskMode: selectedTaskMode,
        sendCard,
      });
      if ("knowledge" in res) {
        setKnowledge(res.knowledge);
        if (res.knowledge.status !== "error") setCmdText("");
        return;
      }
      setCmdText("");
      onToast(
        `已创建${res.item.taskMode === "action" ? "办公" : "代码"}任务 #${res.item.id}（${ENGINE_LABELS[res.item.engine]}）`,
        "ok",
      );
      show(`command-${res.item.id}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleExecuteAction(cmd: AiCommandRecord) {
    setBusy(`exec-${cmd.id}`);
    try {
      const userNote = (taskEdit(edits, cmd)?.action ?? cmd.actionUserNote ?? "").trim();
      const res = await api.executeAiCommandAction(cmd.id, { userNote, expectedTurn: cmd.turnCount });
      acceptTaskUpdate(res.item);
      onToast(
        res.item.actionExecuted
          ? `任务 #${cmd.id} 已确认执行并验收：${res.item.summary}`
          : res.item.errorMessage || `任务 #${cmd.id} 执行未完成`,
        res.item.actionExecuted ? "ok" : "err",
      );
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadRef.current();
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  async function handleReplanAction(cmd: AiCommandRecord) {
    setBusy(`replan-${cmd.id}`);
    try {
      const userNote = (taskEdit(edits, cmd)?.action ?? cmd.actionUserNote ?? "").trim();
      const { item } = await api.replanAiCommandAction(cmd.id, { userNote });
      acceptTaskUpdate(item);
      onToast(`正在为任务 #${cmd.id} 重新拟定方案`, "ok");
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleFollowup(cmd: AiCommandRecord) {
    const edit = taskEdit(edits, cmd);
    const message = (edit?.followup ?? "").trim();
    if (!message) return;
    if (edit && (edit.reply !== undefined || edit.commit !== undefined || edit.action !== undefined) &&
        !window.confirm("继续追问会替换本轮结果，本轮未提交的编辑不会带入新一轮。确定继续吗？")) return;
    setBusy(`followup-${cmd.id}`);
    try {
      const res = await api.followupAiCommand(cmd.id, message);
      acceptTaskUpdate(res.item);
      onToast(
        `已发送任务 #${cmd.id} 的第 ${res.item.turnCount} 轮追问${cmd.agentSessionId ? "（已继续原会话）" : ""}`,
        "ok",
      );
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleCommit(cmd: AiCommandRecord, push: boolean) {
    setBusy(`commit-${cmd.id}-${push ? "push" : "local"}`);
    try {
      const msg = (taskEdit(edits, cmd)?.commit ?? cmd.commitMessage).trim();
      const res = await api.commitAiCommand(cmd.id, { commitMessage: msg, push });
      acceptTaskUpdate(res.item);
      onToast(
        res.item.pushed
          ? `任务 #${cmd.id} 已提交并推送（${res.item.commitHash}）`
          : res.item.errorMessage || `任务 #${cmd.id} 已本地提交（${res.item.commitHash}）`,
        res.item.errorMessage ? "err" : "ok",
      );
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadRef.current();
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  async function handlePush(cmd: AiCommandRecord) {
    setBusy(`push-${cmd.id}`);
    try {
      await api.pushAiCommand(cmd.id);
      onToast(`任务 #${cmd.id} 已成功推送到远端`, "ok");
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadRef.current();
    } finally {
      setBusy(null);
    }
  }

  async function handleRevert(cmd: AiCommandRecord) {
    setBusy(`revert-${cmd.id}`);
    try {
      const { item } = await api.revertAiCommand(cmd.id);
      acceptTaskUpdate(item);
      onToast(`已撤销任务 #${cmd.id} 的本次代码改动`, "ok");
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  async function handleCancel(cmd: AiCommandRecord) {
    setBusy(`cancel-${cmd.id}`);
    try {
      const { item } = await api.cancelAiCommand(cmd.id);
      acceptTaskUpdate(item);
      onToast(`已取消任务 #${cmd.id}`, "ok");
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRetry(cmd: AiCommandRecord) {
    setBusy(`retry-${cmd.id}`);
    try {
      const { item } = await api.retryAiCommand(cmd.id);
      acceptTaskUpdate(item);
      onToast(`已重新启动任务 #${cmd.id}`, "ok");
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleNotifyChat() {
    if (!notify || busy) return;
    const { cmd, text, fillOnly } = notify;
    setBusy(`notify-${cmd.id}`);
    try {
      const { item } = await api.notifyAiCommandChat(cmd.id, text, fillOnly ? "fill_only" : "send", cmd.turnCount);
      acceptTaskUpdate(item);
      setCommands((prev) => prev.map((c) => (c.id === item.id ? item : c)));
      onToast(
        item.replySent
          ? `已同步发送到「${cmd.linkedChatName || "原会话"}」`
          : "已填入飞书网页版，请手动确认发送。",
        "ok",
      );
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadRef.current();
    } finally {
      setNotify(null);
      setBusy(null);
    }
  }

  async function handleClear() {
    setBusy("clear");
    try {
      const res = await api.clearAiCommands();
      setEdits({});
      setExpandedDiff({});
      onToast(`已清空 ${res.deleted} 条 AI 任务记录`, "ok");
      await loadRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  const activePrefix = savedPolicy.prefix || "/ai";
  const canWriteOffice = savedPolicy.allowExternalActionExecution;
  const autoWrite = canWriteOffice && savedPolicy.executionPolicy === "autonomous";
  const fillOnly = results?.replyFillOnly ?? (
    config.feishuCopilot.webAutoFillOnly && config.feishuCopilot.replyDeliveryMode === "web_browser"
  );

  return (
    <div className="min-w-0 space-y-5 [overflow-wrap:anywhere]" data-dirty={unsaved}>
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">AI 任务</h1>
          <p className="mt-1.5 text-sm text-zinc-500 dark:text-zinc-400">
            {section === "history"
              ? "跟踪办公动作和代码任务，审查写入方案与代码变更。"
              : section === "new"
                ? "提交任务后，可在任务记录中查看进度并审查结果。"
                : "设置任务触发方式、引擎权限与写入前的确认步骤。"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div id="aiCommand.enabled" className="flex items-center gap-2 rounded-lg text-sm">
            监听 {activePrefix} 指令
            <Switch
              label="监听 AI 指令"
              checked={enabled}
              disabled={!config || busy !== null}
              onChange={(next) => void handleToggleEnabled(next)}
            />
          </div>
          {section !== "config" && (
            <button
              type="button"
              disabled={busy !== null}
              aria-label={section === "history" ? "刷新任务列表" : "刷新工程和草稿"}
              onClick={() => section === "history" ? void loadData() : setContextRefresh(v => v + 1)}
              className="inline-flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <RefreshCw className="size-4" />
              刷新
            </button>
          )}
        </div>
      </header>
      <nav
        aria-label="AI 任务分区"
        className="grid grid-cols-3 gap-x-1 border-b border-zinc-200 sm:flex sm:flex-wrap sm:gap-x-5 dark:border-zinc-800"
      >
        {sections.map(({ id, label, Icon }) => (
          <button
            key={id}
            aria-current={section === id ? "page" : undefined}
            className={`-mb-px inline-flex items-center gap-2 border-b-2 px-0.5 py-3 text-sm font-medium ${
              section === id
                ? "border-blue-600 text-blue-600 dark:text-blue-400"
                : "border-transparent text-zinc-600 hover:text-blue-600 dark:text-zinc-400"
            }`}
            onClick={() => show(id)}
          >
            <Icon className="hidden size-4 sm:block" />
            {label}
            {((id === "config" && configDirty) || (id === "new" && cmdText.trim())) && (
              <span title="未保存" aria-label="未保存" className="size-2 rounded-full bg-amber-500" />
            )}
          </button>
        ))}
      </nav>
      {section === "new" && (
        <div className="rounded-2xl border border-zinc-200 bg-white p-4 sm:p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center gap-2">
            <Play className="h-4 w-4 text-blue-600" />
            <h2 className="text-base font-semibold">任务详情</h2>
          </div>
          <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
            可以整理表格、更新文档，也可以在本地工程中修改代码。任务使用已保存的执行策略。
          </p>

          <form onSubmit={handleRunCommand} className="mt-5 space-y-5">
            <div className="grid gap-4 md:grid-cols-3 [&>div]:min-w-0">
              <div>
                <label htmlFor="command-mode" className="mb-1.5 block text-sm font-medium">任务模式</label>
                <select
                  id="command-mode"
                  aria-label="任务模式"
                  value={selectedTaskMode}
                  onChange={(e) => setSelectedTaskMode(e.target.value as "auto" | AiCommandTaskMode)}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value="auto">自动识别（推荐）</option>
                  <option value="action">办公动作（表格、文档等）</option>
                  <option value="code">本地代码任务</option>
                </select>
              </div>
              <div>
                <label htmlFor="command-project" className="mb-1.5 block text-sm font-medium">本地工程（可选）</label>
                <select
                  id="command-project"
                  aria-label="指定本地工程（代码模式可选）"
                  value={selectedProjectId}
                  disabled={selectedTaskMode === "action"}
                  onChange={(e) => setSelectedProjectId(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value={0}>{selectedTaskMode === "action" ? "办公动作无需工程" : "自动匹配关联工程"}</option>
                  {missingProject && <option disabled value={selectedProjectId}>原工程已移除，请重新选择</option>}
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.gitBranch || "目录"}){p.enabled ? "" : " · 未启用自动匹配"}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="command-draft" className="mb-1.5 block text-sm font-medium">关联草稿（可选）</label>
                <select
                  id="command-draft"
                  aria-label="关联副驾草稿上下文（可选）"
                  value={selectedDraftId}
                  onChange={(e) => setSelectedDraftId(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value={0}>自动识别最近草稿 / 不关联</option>
                  {missingDraft && <option disabled value={selectedDraftId}>原草稿不在最近列表，请重新选择</option>}
                  {recentDrafts.map((d) => (
                    <option key={d.id} value={d.id}>
                      #{d.id} · {d.senderName || d.chatName}: {(d.aiSummary || d.originalText).slice(0, 28)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label htmlFor="command-text" className="mb-1.5 block text-sm font-medium">任务内容</label>
              <textarea
                id="command-text"
                rows={4}
                value={cmdText}
                readOnly={busy === "run"}
                onChange={(e) => { setCmdText(e.target.value); setKnowledge(null); }}
                placeholder={selectedTaskMode === "code"
                  ? "修复上面提到的空指针报错，并运行单元测试验证"
                  : "整理本周项目进展，列出需要更新的表格行和依据"}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm text-zinc-600 dark:text-zinc-400">
                {selectedTaskMode !== "code" && (
                  <span className={autoWrite ? "font-medium text-amber-800 dark:text-amber-300" : undefined}>
                    {!canWriteOffice ? "办公动作写入已关闭" : autoWrite ? "办公动作可能直接写入" : "办公动作写入前需确认"}
                  </span>
                )}
                {selectedTaskMode !== "action" && (
                  <span>{savedPolicy?.commitMode === "auto_commit_and_push"
                    ? "代码可能自动提交并推送"
                    : savedPolicy?.commitMode === "auto_local_commit"
                      ? "Git 自动本地提交"
                      : "代码提交前需确认"}
                    {savedPolicy?.allowDirectCommitKeyword && "（允许关键词跳过确认）"}
                  </span>
                )}
                <button type="button" className="text-blue-600 dark:text-blue-400" onClick={() => show("config")}>
                  查看执行策略
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <label className="inline-flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-300">
                <input type="checkbox" checked={sendCard} onChange={(e) => setSendCard(e.target.checked)} />
                在飞书机器人会话中接收进度和确认卡片
              </label>
              <button
                type="submit"
                disabled={busy !== null || !cmdText.trim() || !config || missingProject || missingDraft}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {busy === "run" ? "正在提交…" : "启动任务"}
              </button>
            </div>
          </form>

          {knowledge && (
            <div role="status" className={`mt-4 whitespace-pre-wrap break-words border-l-2 pl-3 text-sm [overflow-wrap:anywhere] ${knowledge.status === "error" ? "border-amber-500" : "border-emerald-500"}`}>
              {knowledge.message}
            </div>
          )}
          <details className="mt-5 border-t border-zinc-200 pt-4 text-sm dark:border-zinc-800">
            <summary className="cursor-pointer font-medium">如何从飞书发起任务</summary>
            <p className="mt-2 leading-relaxed">
              在机器人私聊或此处的自动识别模式下，不指定工程或草稿，即可输入「记住：星桥 是团队发布平台」或「查询：星桥」。
              用「记住：」添加术语、事实、偏好或工程定位规则。记忆指令在本机处理，不创建任务或通知群聊。
            </p>
            <p className="mt-2 leading-relaxed">
              在会话里发送 <code>{activePrefix} 帮我查下最近提交</code>
              。引用机器人发出的草稿卡片还可关联上下文。
              {config?.aiCommand.allowBareBotDm && "在机器人私聊里也可直接发送任务，无需指令前缀。"}
            </p>
          </details>
        </div>
      )}
      {section === "config" && (
        <div className="rounded-2xl border border-zinc-200 bg-white p-4 sm:p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <form onSubmit={handleSaveConfig}>
            <fieldset disabled={busy === "save-cfg"} className="min-w-0 space-y-6">
              <section className="space-y-4">
                <h2 className="text-base font-semibold">指令与执行权限</h2>
                <div className="grid gap-4 sm:grid-cols-2 [&>div]:min-w-0">
                  <div>
                    <label htmlFor="aiCommand.prefix" className="mb-1.5 block text-sm font-medium">触发前缀</label>
                    <input
                      id="aiCommand.prefix"
                      value={prefix}
                      onChange={(e) => changePolicy("prefix", e.target.value)}
                      placeholder="/ai"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                  <div>
                    <label htmlFor="aiCommand.engine" className="mb-1.5 block text-sm font-medium">执行引擎</label>
                    <select
                      id="aiCommand.engine"
                      value={engine}
                      onChange={(e) => changePolicy("engine", e.target.value as AiCommandEngine)}
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <option value="codex_cli">Codex CLI（推荐）</option>
                      <option value="agy_cli">Antigravity CLI</option>
                      <option value="openai_tools">OpenAI API + 本地代码工具</option>
                    </select>
                    {engine !== "openai_tools" && (
                      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                        使用 <code>{engine === "codex_cli" ? "codex exec" : "agy"}</code> 运行
                      </p>
                    )}
                  </div>
                </div>
                <label className="flex items-start gap-2.5 text-sm leading-relaxed text-zinc-700 dark:text-zinc-200">
                  <input
                    id="aiCommand.allowBareBotDm"
                    type="checkbox"
                    className="mt-1"
                    checked={allowBareBotDm}
                    onChange={(e) => changePolicy("allowBareBotDm", e.target.checked)}
                  />
                  <span>
                    <strong>机器人私聊免前缀</strong> · 在机器人私聊中直接发送任务即可触发。其他会话仍需前缀。
                  </span>
                </label>
                <label className="flex items-start gap-2.5 text-sm leading-relaxed text-zinc-700 dark:text-zinc-200">
                  <input
                    id="aiCommand.enableFullLocalCapabilities"
                    type="checkbox"
                    className="mt-1"
                    checked={enableFullLocalCapabilities}
                    onChange={(e) => changePolicy("enableFullLocalCapabilities", e.target.checked)}
                  />
                  <span>
                    <strong>完整本机工具权限</strong> ·
                    执行任务时可使用本机技能、命令行、浏览器和桌面操作。拟定办公方案时始终使用受限模式。
                  </span>
                </label>
              </section>

              <section className="border-t border-zinc-200 pt-6 dark:border-zinc-800 space-y-4">
                <h2 className="text-base font-semibold">办公动作</h2>
                <label className="flex items-start gap-2.5 text-sm leading-relaxed text-zinc-700 dark:text-zinc-200">
                  <input
                    id="aiCommand.allowExternalActionExecution"
                    type="checkbox"
                    className="mt-1"
                    checked={allowExternalActionExecution}
                    onChange={(e) => changePolicy("allowExternalActionExecution", e.target.checked)}
                  />
                  <span>
                    <strong>允许办公动作写入</strong> · 使用本机工具更新飞书表格、文档、任务或内部单据。
                    {allowExternalActionExecution && (executionPolicy === "autonomous" ? "当前为自主执行，可能直接写入。" : "写入前需人工确认。")}
                  </span>
                </label>
                <div>
                  <label htmlFor="aiCommand.executionPolicy" className="mb-1.5 block text-sm font-medium">
                    写入策略（表格、文档、浏览器和桌面）
                  </label>
                  <select
                    id="aiCommand.executionPolicy"
                    value={executionPolicy}
                    onChange={(e) => changePolicy("executionPolicy", e.target.value as AiCommandExecutionPolicy)}
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <option value="confirm_before_write">写入前确认（推荐）</option>
                    <option value="autonomous">自主执行，可能直接写入</option>
                  </select>
                </div>
              </section>

              <section className="border-t border-zinc-200 pt-6 dark:border-zinc-800 space-y-4">
                <h2 className="text-base font-semibold">代码提交</h2>
                <div>
                  <label htmlFor="aiCommand.commitMode" className="mb-1.5 block text-sm font-medium">修改代码后的提交策略</label>
                  <select
                    id="aiCommand.commitMode"
                    value={commitMode}
                    onChange={(e) => changePolicy("commitMode", e.target.value as AiCommandCommitMode)}
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <option value="confirm_before_commit">审查改动后确认提交（推荐）</option>
                    <option value="auto_local_commit">Git 自动本地提交</option>
                    <option value="auto_commit_and_push">验证后自动提交并推送</option>
                  </select>
                  {commitMode !== "confirm_before_commit" && (
                    <p className="mt-2 text-sm text-amber-800 dark:text-amber-300">
                      {commitMode === "auto_local_commit"
                        ? "推送和 SVN 提交仍需确认。"
                        : "此模式会直接写入远端仓库，包括 SVN 提交。"}
                    </p>
                  )}
                </div>
                <label className="flex items-start gap-2.5 rounded-lg bg-amber-50 p-3 text-sm leading-relaxed text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
                  <input
                    id="aiCommand.allowDirectCommitKeyword"
                    type="checkbox"
                    className="mt-1"
                    checked={allowDirectCommitKeyword}
                    onChange={(e) => changePolicy("allowDirectCommitKeyword", e.target.checked)}
                  />
                  <span>
                    <strong>允许关键词跳过确认</strong> · 在 <code>{prefix || "/ai"}</code>{" "}
                    指令中写明「直接提交」「自动提交」或「直接push」时，允许跳过卡片确认，直接提交并推送。
                  </span>
                </label>
              </section>

              <section className="border-t border-zinc-200 pt-6 dark:border-zinc-800 space-y-4">
                <h2 className="text-base font-semibold">运行时间与模型</h2>
                <div className="grid gap-4 sm:grid-cols-2 [&>div]:min-w-0">
                  <div>
                    <label htmlFor="aiCommand.timeoutSeconds" className="mb-1.5 block text-sm font-medium">单任务超时（秒）</label>
                    <input
                      id="aiCommand.timeoutSeconds"
                      type="number"
                      min={30}
                      max={1800}
                      value={timeoutSeconds}
                      onChange={(e) => changePolicy("timeoutSeconds", Number(e.target.value))}
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                  <div>
                    <label htmlFor="aiCommand.lookbackMinutes" className="mb-1.5 block text-sm font-medium">指令回溯窗口（分钟）</label>
                    <input
                      id="aiCommand.lookbackMinutes"
                      type="number"
                      min={1}
                      max={120}
                      value={lookbackMinutes}
                      onChange={(e) => changePolicy("lookbackMinutes", Number(e.target.value))}
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                  <div>
                    <label htmlFor="aiCommand.codexModel" className="mb-1.5 block text-sm font-medium">Codex 指定模型（留空用默认）</label>
                    <input
                      id="aiCommand.codexModel"
                      value={codexModel}
                      onChange={(e) => changePolicy("codexModel", e.target.value)}
                      placeholder="留空沿用本机 Codex 默认模型"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                  <div>
                    <label htmlFor="aiCommand.agyModel" className="mb-1.5 block text-sm font-medium">AGY 指定模型（留空用默认）</label>
                    <input
                      id="aiCommand.agyModel"
                      value={agyModel}
                      onChange={(e) => changePolicy("agyModel", e.target.value)}
                      placeholder="留空沿用本机 AGY 默认模型"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="aiCommand.extraSystemPrompt" className="mb-1.5 block text-sm font-medium">附加工程规范 / 提交约束（可选）</label>
                  <textarea
                    id="aiCommand.extraSystemPrompt"
                    rows={2}
                    value={extraSystemPrompt}
                    onChange={(e) => changePolicy("extraSystemPrompt", e.target.value)}
                    placeholder="修改代码后运行 npm test，并按 Conventional Commits 规范填写提交说明。"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
              </section>

              <div className="sticky bottom-0 z-10 -mx-4 -mb-4 flex flex-wrap items-center justify-between gap-3 rounded-b-2xl border-t border-zinc-200 bg-white px-4 py-4 text-sm sm:-mx-6 sm:-mb-6 sm:px-6 dark:border-zinc-700 dark:bg-zinc-900">
                <span className="text-sm text-zinc-500 dark:text-zinc-400">
                  {configDirty ? "本页有未保存的修改" : "设置已同步"}
                </span>
                <div className="flex items-center gap-3">
                  {configDirty && (
                    <button type="button" disabled={busy !== null} onClick={() => setPolicyChanges({})}>
                      撤销修改
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={busy !== null || !configDirty}
                    className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    {busy === "save-cfg" ? "保存中…" : "保存执行策略"}
                  </button>
                </div>
              </div>
            </fieldset>
          </form>
        </div>
      )}
      {section === "history" && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <div role="group" aria-label="筛选任务" className="flex flex-wrap items-center gap-1">
              {filters.map(({ status, count }) => (
                <button
                  key={status}
                  aria-pressed={statusFilter === status}
                  onClick={() => show(status === "today_completed" ? "today-completed" : status === "awaiting_confirm" ? "pending" : status)}
                  title={status === "today_completed" ? "今天完成和提交的任务" : status === "active" ? "排队中、执行中、动作执行中和提交中" : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-2 text-sm font-medium ${
                    statusFilter === status
                      ? "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300"
                      : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
                  }`}
                >
                  {status === "all" ? "全部" : status === "today_completed" ? "今日完成" : status === "active" ? "进行中" : STATUS_META[status].label}
                  <span className={`text-xs tabular-nums ${status === "failed" && counts?.failed ? "text-rose-600 dark:text-rose-400" : ""}`}>
                    {counts?.[count] ?? "–"}
                  </span>
                </button>
              ))}
            </div>
            <label className="flex min-w-0 grow basis-48 items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 focus-within:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900">
              <Search className="size-4 text-zinc-500" />
              <input
                type="search"
                aria-label="搜索任务"
                className="min-w-0 flex-1 text-sm outline-none"
                placeholder="搜索任务、工程或会话"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </div>
          {statusFilter === "today_completed" && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">此处汇总今天完成和提交的任务。</p>
          )}
          {!selectedFilter && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              仅查看「{STATUS_META[statusFilter].label}」的任务
              <button className="ml-3 text-blue-600 dark:text-blue-400" onClick={() => show("active")}>查看所有进行中任务</button>
            </p>
          )}
          {loaded && query && counts && (
            <p role="status" className="text-sm text-zinc-600 dark:text-zinc-400">
              共匹配 {counts.total} 条任务，各状态数量已按搜索词统计。
              <button className="ml-2 text-blue-600 dark:text-blue-400" onClick={() => setSearch("")}>清空搜索</button>
            </p>
          )}
          {loadError && (
            <div
              role="alert"
              className="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 dark:bg-rose-500/10 dark:text-rose-300"
            >
              任务加载失败 · {loadError}{" "}
              <button className="ml-3 underline" onClick={() => void loadData()}>
                重试
              </button>
            </div>
          )}
          {loaded && commandId && !query && !commands.some((c) => c.id === commandId) && (
            <p role="status" className="text-sm text-zinc-500">
              未找到任务 #{commandId}，可能已被清理。
            </p>
          )}
          {!loaded ? (
            !loadError && (
              <p role="status" className="py-12 text-center text-sm text-zinc-500">
                加载任务中…
              </p>
            )
          ) : commands.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-2xl border border-zinc-200 bg-white px-6 py-14 text-center dark:border-zinc-800 dark:bg-zinc-900">
              <div className="mb-2 grid size-12 place-items-center rounded-2xl bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">
                <ListChecks />
              </div>
              <h2 className="font-semibold">
                {query ? "未找到匹配任务" : statusFilter === "all" ? "还没有任务" : "当前筛选下暂无任务"}
              </h2>
              <p className="text-sm text-zinc-500 dark:text-zinc-400">
                {query
                  ? "试试更短的关键词，或切换筛选条件。"
                  : "从这里或飞书发起任务后，可在此查看进展、审查改动和确认操作。"}
              </p>
              {(!query || statusFilter !== "all") && (
                <button
                  className="mt-2 text-sm font-medium text-blue-600 dark:text-blue-400"
                  onClick={() => show(statusFilter !== "all" ? "all" : "new")}
                >
                  {statusFilter !== "all" ? "查看全部状态" : "新建任务"}
                </button>
              )}
            </div>
          ) : (
            <div className="mt-4 space-y-4">
              {commands.map((cmd) => {
                const meta = STATUS_META[cmd.status] ?? { label: cmd.status, tone: "neutral" };
                const showDiff = Boolean(expandedDiff[cmd.id] ?? cmd.status === "awaiting_confirm");
                const edit = taskEdit(edits, cmd);
                const commitVal = edit?.commit ?? cmd.commitMessage;
                const replyVal = edit?.reply ?? replyFor(cmd);
                const followup = edit?.followup ?? "";
                return (
                  <div
                    key={cmd.id}
                    id={`command-${cmd.id}`}
                    className={`min-w-0 rounded-2xl border bg-white p-4 sm:p-5 dark:bg-zinc-900 ${
                      commandId === cmd.id
                        ? "border-blue-400 ring-2 ring-blue-500/10"
                        : "border-zinc-200 dark:border-zinc-800"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-zinc-500 dark:text-zinc-400">
                      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
                          {cmd.taskMode === "action" ? (
                            <><Bot className="size-4 shrink-0" />办公动作{cmd.actionExecuted ? " · 已验收" : ""}</>
                          ) : (
                            <><GitBranch className="size-4 shrink-0" />{cmd.projectName || "代码任务"}
                              {cmd.vcsBranch ? ` · ${cmd.vcsBranch}` : ""}
                              {cmd.vcsType !== "none" ? ` (${cmd.vcsType})` : ""}</>
                          )}
                        </span>
                        <span className="tabular-nums">#{cmd.id}</span>
                      </div>
                      <time dateTime={cmd.createdAt} className="tabular-nums">
                        {cmd.sourceChannel === "console" ? "控制台" : cmd.isBotDm ? "机器人私聊" : cmd.chatName || "飞书"}
                        {cmd.durationMs > 0 ? ` · ${(cmd.durationMs / 1000).toFixed(1)} 秒` : ""} ·{" "}
                        {new Date(cmd.createdAt).toLocaleString("zh-CN", { hour12: false })}
                      </time>
                    </div>

                    <h2 className="mt-3 whitespace-pre-wrap text-base font-semibold leading-relaxed">{cmd.instruction}</h2>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
                      <span>{ENGINE_LABELS[cmd.engine] ?? cmd.engine}</span>
                      {(cmd.turnCount > 1 || cmd.agentSessionId) && (
                        <span>{cmd.turnCount > 1 ? `多轮会话 · 第 ${cmd.turnCount} 轮` : "可继续原会话"}</span>
                      )}
                      {cmd.linkedDraftId > 0 && <span>关联草稿 #{cmd.linkedDraftId}</span>}
                      {cmd.commitHash && (
                        <span className="text-emerald-700 dark:text-emerald-400">
                          {cmd.commitHash}{cmd.pushed ? " · 已推送" : " · 仅本地"}
                        </span>
                      )}
                    </div>

                    <div className="mt-3 space-y-3 text-sm leading-relaxed text-zinc-700 empty:hidden dark:text-zinc-300">
                      {cmd.summary && (
                        <div>
                          <span className="mr-2 font-semibold text-zinc-800 dark:text-zinc-100">结果</span>
                          <span>{cmd.summary}</span>
                        </div>
                      )}
                      {cmd.analysis && (
                        <details>
                          <summary className="cursor-pointer text-sm text-zinc-600 dark:text-zinc-400">
                            分析详情
                          </summary>
                          <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                            {cmd.analysis}
                          </p>
                        </details>
                      )}
                      {cmd.taskMode === "action" && cmd.actionExecutionResult && (
                        <div className="whitespace-pre-wrap rounded-lg bg-emerald-50/70 px-4 py-3 text-sm leading-relaxed text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200">
                          <div className="mb-1 font-semibold">写入和核验结果</div>
                          {cmd.actionExecutionResult}
                        </div>
                      )}
                      {cmd.verification && (
                        <div className="text-sm text-emerald-700 dark:text-emerald-400">
                          <strong className="mr-2">验证</strong>{cmd.verification}
                        </div>
                      )}
                      {cmd.errorMessage && (
                        <div className="text-rose-600 dark:text-rose-400"><strong className="mr-2">异常</strong>{cmd.errorMessage}</div>
                      )}
                    </div>

                    {/* Changed Files + Collapsible Diff */}
                    {cmd.changedFiles.length > 0 && (
                      <div className="mt-4 border-t border-zinc-200 pt-4 dark:border-zinc-800">
                        <button
                          type="button"
                          aria-expanded={showDiff}
                          onClick={() => setExpandedDiff((prev) => ({ ...prev, [cmd.id]: !showDiff }))}
                          className="flex w-full items-center justify-between text-left text-sm font-semibold text-zinc-700 dark:text-zinc-200"
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {showDiff ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            改动文件（{cmd.changedFiles.length} 个）
                          </span>
                          <span className="text-sm font-normal text-blue-600 dark:text-blue-400">
                            {showDiff ? "收起差异" : "查看差异"}
                          </span>
                        </button>

                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {cmd.changedFiles.map((f) => (
                            <span
                              key={f.relPath}
                              className="inline-flex max-w-full items-center gap-1 rounded bg-zinc-100 px-2 py-0.5 font-mono text-xs text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                            >
                              <span className="font-bold text-amber-600">{f.status}</span>
                              {f.relPath}
                            </span>
                          ))}
                        </div>

                        {showDiff && !cmd.diffPreview && <p className="mt-2 text-sm text-zinc-500">暂无差异预览。</p>}
                        {showDiff && cmd.diffPreview && (
                          <pre className="mt-2.5 max-h-72 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100">
                            {cmd.diffPreview}
                          </pre>
                        )}
                      </div>
                    )}

                    {/* Structured Action Plan & Confirmation Area (action mode) */}
                    {cmd.taskMode === "action" && cmd.actionPlan && (
                      <div className="mt-4 space-y-3 border-t border-zinc-200 pt-4 text-sm dark:border-zinc-800">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="text-sm font-semibold">
                            <span className="mr-2 text-zinc-500">{cmd.actionExecuted ? "已执行方案" : "执行方案"}</span>{cmd.actionPlan.title}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge
                              tone={
                                cmd.actionPlan.riskLevel === "high"
                                  ? "error"
                                  : cmd.actionPlan.riskLevel === "low"
                                    ? "live"
                                    : "high"
                              }
                            >
                              {cmd.actionPlan.riskLevel === "high"
                                ? "高风险"
                                : cmd.actionPlan.riskLevel === "low"
                                  ? "低风险"
                                  : "中风险"}
                            </Badge>
                            {cmd.actionPlan.toolHint && (
                              <Badge tone="neutral">{cmd.actionPlan.toolHint}</Badge>
                            )}
                          </div>
                        </div>

                        {cmd.actionPlan.targetSummary && (
                          <div className="text-sm text-zinc-700 dark:text-zinc-300">
                            <span className="mr-2 font-medium text-zinc-500">目标</span>
                            {cmd.actionPlan.targetSummary}
                          </div>
                        )}

                        {cmd.actionPlan.changes.length > 0 && (
                          <div className="overflow-x-auto rounded-lg">
                            <table className="w-full text-left text-sm">
                              <thead className="bg-zinc-50 text-zinc-600 max-sm:sr-only dark:bg-zinc-800/70 dark:text-zinc-300">
                                <tr>
                                  <th className="px-3 py-2 font-medium">项目</th>
                                  <th className="px-3 py-2 font-medium">变更前</th>
                                  <th className="px-3 py-2 font-medium">拟变更后</th>
                                  <th className="px-3 py-2 font-medium">核验依据</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                {cmd.actionPlan.changes.map((ch, idx) => (
                                  <tr key={`${ch.item}-${idx}`} className="max-sm:grid max-sm:gap-1 max-sm:bg-zinc-50 max-sm:py-2 max-sm:[&>td]:py-1 dark:max-sm:bg-zinc-800">
                                    <td className="px-3 py-2 font-medium text-zinc-800 dark:text-zinc-100">
                                      {ch.item}
                                    </td>
                                    <td className="px-3 py-2 font-mono text-zinc-500">
                                      <span aria-hidden className="mr-2 inline-block w-16 font-sans sm:hidden">变更前</span>
                                      {ch.before || "-"}
                                    </td>
                                    <td className="px-3 py-2 font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                                      <span aria-hidden className="mr-2 inline-block w-16 font-sans sm:hidden">拟变更后</span>
                                      {ch.after}
                                    </td>
                                    <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">
                                      <span aria-hidden className="mr-2 inline-block w-16 font-sans sm:hidden">核验依据</span>
                                      {ch.reason || "-"}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}

                        {cmd.actionPlan.executionSteps.length > 0 && (
                          <div className="text-sm text-zinc-700 dark:text-zinc-300">
                            <div className="font-semibold">执行步骤</div>
                            <ol className="mt-1.5 list-decimal space-y-1 pl-5">
                              {cmd.actionPlan.executionSteps.map((st, idx) => (
                                <li key={idx}>{st}</li>
                              ))}
                            </ol>
                          </div>
                        )}

                        {cmd.actionPlan.warnings.length > 0 && (
                          <div className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-500/20 dark:text-amber-200">
                            <strong className="mr-2">请留意</strong>{cmd.actionPlan.warnings.join(" · ")}
                          </div>
                        )}

                        {cmd.status === "awaiting_confirm" && !cmd.actionExecuted && (
                          <div className="space-y-3 pt-1">
                            <div>
                              <label htmlFor={`action-note-${cmd.id}`} className="mb-1.5 block text-sm font-medium">
                                补充要求（可选，留空将按上述方案执行）
                              </label>
                              <input
                                id={`action-note-${cmd.id}`}
                                readOnly={busy !== null}
                                value={edit?.action ?? cmd.actionUserNote ?? ""}
                                onChange={(e) => editTask(cmd, "action", e.target.value, cmd.actionUserNote ?? "")}
                                placeholder="例如，将第一项改为计划归还，其余继续使用"
                                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-900"
                              />
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => setConfirmState({ type: "execute-action", cmd })}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                确认写入
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleReplanAction(cmd)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                              >
                                <RefreshCw className="h-3.5 w-3.5" />
                                重新拟定方案
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleCancel(cmd)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
                              >
                                <Square className="h-3 w-3" />
                                取消任务
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Commit Confirmation Area */}
                    {cmd.taskMode !== "action" &&
                      cmd.status === "awaiting_confirm" &&
                      cmd.changedFiles.length > 0 && (
                        <div className="mt-4 space-y-3">
                          {cmd.vcsType !== "none" && (
                            <div>
                              <label htmlFor={`commit-message-${cmd.id}`} className="mb-1.5 block text-sm font-medium">
                                提交说明
                              </label>
                              <input
                                id={`commit-message-${cmd.id}`}
                                readOnly={busy !== null}
                                value={commitVal}
                                onChange={(e) => editTask(cmd, "commit", e.target.value, cmd.commitMessage)}
                                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-900"
                              />
                            </div>
                          )}
                          <div className="flex flex-wrap gap-2">
                            {cmd.vcsType !== "none" && (
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => setConfirmState({ type: "commit-push", cmd })}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                {cmd.vcsType === "svn" ? "提交到 SVN" : "提交并推送"}
                              </button>
                            )}
                            {cmd.vcsType === "git" && (
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleCommit(cmd, false)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                              >
                                <GitCommitHorizontal className="h-3.5 w-3.5" />
                                仅本地提交
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy !== null}
                              onClick={() => setConfirmState({ type: "revert", cmd })}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              撤销本次改动
                            </button>
                          </div>
                        </div>
                      )}

                    {/* Optional Push or Notify Linked Chat */}
                    {(cmd.status === "committed" || cmd.status === "completed") && (
                      <div className="mt-3 space-y-2">
                        {cmd.status === "committed" && cmd.vcsType === "git" && !cmd.pushed && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void handlePush(cmd)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          >
                            <Upload className="h-3.5 w-3.5" />
                            推送到远端
                          </button>
                        )}

                        {cmd.linkedChatId &&
                          !cmd.replySent &&
                          (cmd.replyFilled ? (
                            <p className="text-sm text-amber-700 dark:text-amber-300">
                              已填入「{cmd.linkedChatName || "原会话"}」。请在飞书网页版确认是否已手动发送。
                            </p>
                          ) : (
                            <div className="space-y-2 border-t border-zinc-200 pt-4 dark:border-zinc-800">
                              <label className="block text-sm font-medium" htmlFor={`notify-${cmd.id}`}>
                                同步结果到「{cmd.linkedChatName || "原会话"}」
                              </label>
                              <textarea
                                id={`notify-${cmd.id}`}
                                rows={2}
                                value={replyVal}
                                readOnly={busy !== null}
                                aria-invalid={!replyVal.trim()}
                                onChange={(e) => editTask(cmd, "reply", e.target.value, replyFor(cmd))}
                                className="block w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                              />
                              <div className="flex flex-wrap items-center justify-between gap-3">
                                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                                  {!replyVal.trim()
                                    ? "请输入同步内容后再发送。"
                                    : fillOnly ? "只填入网页输入框，需在飞书手动发送。" : "确认后将使用你的飞书账号直接发送。"}
                                  {replyVal.trim() && config.feishuCopilot.appendAiGeneratedTag &&
                                    ` 将附加 ${config.feishuCopilot.aiGeneratedTagText}`}
                                </span>
                                <button
                                  disabled={busy !== null || !replyVal.trim()}
                                  onClick={() => setNotify({ cmd, text: replyVal.trim(), fillOnly })}
                                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                                >
                                  <MessageSquareShare className="size-4" />
                                  {busy === `notify-${cmd.id}`
                                    ? "处理中…"
                                    : fillOnly
                                      ? "填入飞书网页版"
                                      : "发送到原会话"}
                                </button>
                              </div>
                            </div>
                          ))}
                        {cmd.replySent && cmd.linkedChatName && (
                          <div className="text-sm font-medium text-emerald-600">
                            已用本人账号将结果发到「{cmd.linkedChatName}」
                          </div>
                        )}
                      </div>
                    )}

                    {/* Running / Executing / Failed Controls */}
                    {(cmd.status === "queued" ||
                      cmd.status === "running" ||
                      cmd.status === "executing") && (
                      <div className="mt-3 space-y-2">
                        {cmd.progressLog && (
                          <div className="rounded-lg bg-zinc-950 p-3">
                            <div className="mb-2 text-xs font-medium text-zinc-300">
                              实时执行进度
                            </div>
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs leading-relaxed text-emerald-300">
                              {cmd.progressLog}
                            </pre>
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleCancel(cmd)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                        >
                          <Square className="h-3 w-3" />
                          {cmd.status === "executing" ? "取消执行" : "取消任务"}
                        </button>
                      </div>
                    )}

                    {/* Inline Multi-Turn Follow-up (Resume Session) */}
                    {(cmd.status === "awaiting_confirm" ||
                      cmd.status === "completed" ||
                      cmd.status === "committed" ||
                      cmd.status === "failed" ||
                      cmd.status === "cancelled") && (
                      <div className="mt-4 flex flex-col gap-2 border-t border-zinc-200 pt-4 sm:flex-row sm:items-center dark:border-zinc-800">
                        <input
                          aria-label={`追问任务 #${cmd.id}`}
                          readOnly={busy !== null}
                          value={followup}
                          onChange={(e) => editTask(cmd, "followup", e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey) {
                              e.preventDefault();
                              if (followup.trim() && busy === null) {
                                void handleFollowup(cmd);
                              }
                            }
                          }}
                          placeholder={
                            cmd.taskMode === "action" && cmd.status === "awaiting_confirm"
                              ? "补充要求或询问方案，写入前仍需确认"
                              : cmd.agentSessionId
                                ? "在原会话中继续追问或补充要求"
                                : "继续追问或补充任务要求"
                          }
                          className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-950"
                        />
                        <button
                          type="button"
                          disabled={busy !== null || !followup.trim()}
                          onClick={() => void handleFollowup(cmd)}
                          className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:bg-zinc-100 disabled:text-zinc-600 dark:disabled:bg-zinc-800 dark:disabled:text-zinc-300"
                        >
                          <Send className="h-3.5 w-3.5" />
                          {busy === `followup-${cmd.id}`
                            ? "正在发送…"
                            : cmd.agentSessionId
                              ? "继续原会话"
                              : "继续追问"}
                        </button>
                      </div>
                    )}

                    {(cmd.status === "failed" || cmd.status === "cancelled") && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {cmd.status === "failed" && cmd.taskMode === "action" && cmd.actionPlan && !cmd.actionExecuted && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => setConfirmState({ type: "execute-action", cmd })}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            重新确认写入
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleRetry(cmd)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          {cmd.taskMode === "action" ? "重新拟定方案" : "重新执行"}
                        </button>
                        {cmd.changedFiles.length > 0 && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => setConfirmState({ type: "revert", cmd })}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            清理残留改动
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {loaded && !!counts?.total && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-zinc-500 dark:text-zinc-400">
              <span>{(selectedCount ?? commands.length) > 50 || (!selectedFilter && commands.length >= 50)
                ? `已显示最近 50 条任务${commands.length > 50 ? "及定位的任务" : ""}，可搜索更早的记录。`
                : ""}</span>
              <button
                type="button"
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg p-2 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/10"
                onClick={() => setConfirmState({ type: "clear" })}
              >
                <Trash2 className="size-4" />
                清空全部任务记录
              </button>
            </div>
          )}
        </>
      )}
      <ConfirmDialog
        open={notify !== null}
        title={notify?.fillOnly ? "填入飞书网页版？" : "用本人账号发送到飞书？"}
        description={notify ? [
          `任务 #${notify.cmd.id} · 第 ${notify.cmd.turnCount} 轮`,
          `目标会话「${notify.cmd.linkedChatName || notify.cmd.linkedChatId}」`,
          notify.fillOnly ? "仅填入输入框，需到飞书手动发送。" : "确认后将立即发送以下内容。",
          "",
          notify.text,
          ...(config.feishuCopilot.appendAiGeneratedTag ? [`将附加 ${config.feishuCopilot.aiGeneratedTagText}`] : []),
        ].join("\n") : ""}
        confirmLabel={notify?.fillOnly ? "确认填入" : "确认发送"}
        danger={false}
        busy={busy !== null}
        onCancel={() => setNotify(null)}
        onConfirm={() => void handleNotifyChat()}
      />
      <ConfirmDialog
        open={confirmState !== null}
        danger={confirmState?.type !== "commit-push" && confirmState?.type !== "execute-action"}
        title={
          confirmState?.type === "clear"
            ? "清空全部 AI 任务记录？"
            : confirmState?.type === "execute-action"
              ? `确认写入办公任务 #${confirmState.cmd.id}？`
              : confirmState?.type === "commit-push"
                ? confirmState.cmd.vcsType === "svn"
                  ? `确认将任务 #${confirmState.cmd.id} 提交到 SVN？`
                  : `确认提交并推送任务 #${confirmState.cmd.id}？`
                : confirmState?.type === "revert"
                  ? `确认撤销任务 #${confirmState.cmd.id} 的本地改动？`
                  : ""
        }
        description={
          confirmState?.type === "clear"
            ? `将删除全部${results?.totalAll == null ? "" : ` ${results.totalAll} 条`} AI 任务记录，包括当前筛选外的任务。此操作不可撤销，不影响本地代码仓库。`
            : confirmState?.type === "execute-action"
              ? `方案：${confirmState.cmd.actionPlan?.title || confirmState.cmd.summary}\n目标：${confirmState.cmd.actionPlan?.targetSummary || "目标资源"}\n变更数：${confirmState.cmd.actionPlan?.changes.length ?? 0} 项${(taskEdit(edits, confirmState.cmd)?.action ?? confirmState.cmd.actionUserNote ?? "").trim() ? `\n补充要求：${(taskEdit(edits, confirmState.cmd)?.action ?? confirmState.cmd.actionUserNote ?? "").trim()}` : ""}\n确认后将使用本机工具写入目标，并核验写入结果。`
              : confirmState?.type === "commit-push"
                ? `工程：${confirmState.cmd.projectName || "当前工程"}（${confirmState.cmd.changedFiles.length} 个改动文件）\n提交说明：${(taskEdit(edits, confirmState.cmd)?.commit ?? confirmState.cmd.commitMessage).trim() || "(默认)"}\n${confirmState.cmd.vcsType === "svn" ? "确认后将直接提交到 SVN 服务器。" : "确认后将直接提交并推送到远端仓库。"}`
                : confirmState?.type === "revert"
                  ? `将还原或清理任务 #${confirmState.cmd.id} 涉及的 ${confirmState.cmd.changedFiles.length} 个本地改动文件，未提交修改将被丢弃。`
                  : ""
        }
        confirmLabel={
          confirmState?.type === "clear"
            ? "确认清空"
            : confirmState?.type === "execute-action"
              ? "确认并执行写入"
              : confirmState?.type === "commit-push"
                ? confirmState.cmd.vcsType === "svn"
                  ? "确认提交到 SVN"
                  : "确认提交并推送"
                : "确认撤销改动"
        }
        busy={
          busy === "clear" ||
          (confirmState?.type === "execute-action" && busy === `exec-${confirmState.cmd.id}`) ||
          (confirmState?.type === "commit-push" && busy === `commit-${confirmState.cmd.id}-push`) ||
          (confirmState?.type === "revert" && busy === `revert-${confirmState.cmd.id}`)
        }
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          if (!confirmState) return;
          if ("cmd" in confirmState &&
              !commands.some(cmd => cmd.id === confirmState.cmd.id && cmd.turnCount === confirmState.cmd.turnCount &&
                cmd.status === confirmState.cmd.status)) {
            setConfirmState(null);
            onToast("任务已更新，请核对最新内容后重新确认。", "err");
            return;
          }
          if (confirmState.type === "clear") void handleClear();
          else if (confirmState.type === "execute-action") void handleExecuteAction(confirmState.cmd);
          else if (confirmState.type === "commit-push") void handleCommit(confirmState.cmd, true);
          else if (confirmState.type === "revert") void handleRevert(confirmState.cmd);
        }}
      />
    </div>
  );
}
