import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  Archive,
  BookMarked,
  Brain,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  FolderGit2,
  FolderOpen,
  MessageSquareQuote,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Sun,
  Trash2,
  Users,
} from "lucide-react";
import type {
  ContactProfileRecord,
  CopilotChatType,
  LocalProjectRecord,
  MemoryCategory,
  MemoryRecord,
  MemoryStats,
  ProjectCodeSearchHit,
  ProjectInvestigationEngine,
  ProjectInvestigationResult,
  ProjectMatchHit,
  ReplySampleRecord,
  SafeAppConfig,
  Urgency,
} from "../../shared/schemas.js";
import { api } from "../lib/api";
import { Badge, Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

type SubTab = "memories" | "projects" | "contacts" | "samples";

const CATEGORY_META: Record<MemoryCategory, { label: string; badge: string }> = {
  commitment: { label: "承诺 / 待办", badge: "high" },
  fact: { label: "项目 / 事实", badge: "neutral" },
  preference: { label: "个人偏好", badge: "live" },
  contact_note: { label: "人物备忘", badge: "standby" },
};

export function MemoryPage({
  config,
  refreshSignal,
  onReloadApp,
  onToast,
}: {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onReloadApp: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>("memories");
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [projects, setProjects] = useState<LocalProjectRecord[]>([]);
  const [contacts, setContacts] = useState<ContactProfileRecord[]>([]);
  const [samples, setSamples] = useState<ReplySampleRecord[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    type: "memory" | "contact" | "sample" | "project";
    id: number;
    label: string;
  } | null>(null);

  // Local project registry & code locator state
  const [editingProjectId, setEditingProjectId] = useState<number | null>(null);
  const [projectForm, setProjectForm] = useState({
    rootPath: "",
    name: "",
    aliases: "",
    boundChats: "",
    description: "",
  });
  const [discoverParent, setDiscoverParent] = useState("");
  const [discoveredRepos, setDiscoveredRepos] = useState<
    Array<{
      name: string;
      rootPath: string;
      techStack: string[];
      gitBranch: string;
      alreadyRegistered: boolean;
    }>
  >([]);
  const [locatorMode, setLocatorMode] = useState<"ai" | "grep">("ai");
  const [investigateQuestion, setInvestigateQuestion] = useState("");
  const [investigateProjectId, setInvestigateProjectId] = useState<number>(0);
  const [investigateEngine, setInvestigateEngine] = useState<ProjectInvestigationEngine>("auto");
  const [investigateRes, setInvestigateRes] = useState<ProjectInvestigationResult | null>(null);
  const [codeQuery, setCodeQuery] = useState("");
  const [codeProjectFilter, setCodeProjectFilter] = useState<number>(0);
  const [codeHits, setCodeHits] = useState<ProjectCodeSearchHit[]>([]);
  const [codeSearched, setCodeSearched] = useState(false);

  // Filters
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("open");

  // New memory form
  const [showAddMemory, setShowAddMemory] = useState(false);
  const [newCategory, setNewCategory] = useState<MemoryCategory>("commitment");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newContactName, setNewContactName] = useState("");
  const [newDueText, setNewDueText] = useState("");
  const [newImportance, setNewImportance] = useState<Urgency>("normal");
  const [newTags, setNewTags] = useState("");

  // Contact edit / add
  const [editingContactId, setEditingContactId] = useState<number | null>(null);
  const [contactForm, setContactForm] = useState({
    contactName: "",
    chatType: "p2p" as CopilotChatType,
    relationship: "",
    tonePreference: "",
    notes: "",
  });

  // Recall preview playground
  const [recallSender, setRecallSender] = useState("");
  const [recallText, setRecallText] = useState("");
  const [recallPreview, setRecallPreview] = useState<{
    promptBlock: string;
    usedSamples: number;
    usedMemories: number;
    matchedProjects: ProjectMatchHit[];
  } | null>(null);

  // Memory settings
  const [memEnabled, setMemEnabled] = useState(true);
  const [learnFromReplies, setLearnFromReplies] = useState(true);
  const [autoExtractCommitments, setAutoExtractCommitments] = useState(true);
  const [injectIntoDrafts, setInjectIntoDrafts] = useState(true);
  const [injectProjectsIntoDrafts, setInjectProjectsIntoDrafts] = useState(true);
  const [autoInvestigateOnDraft, setAutoInvestigateOnDraft] = useState(true);
  const [morningBriefingEnabled, setMorningBriefingEnabled] = useState(false);
  const [morningBriefingTime, setMorningBriefingTime] = useState("09:30");
  const [dailyRecapEnabled, setDailyRecapEnabled] = useState(false);
  const [dailyRecapTime, setDailyRecapTime] = useState("18:30");

  const isDeveloperMode = (config?.ui?.mode ?? "developer") === "developer";

  useEffect(() => {
    if (!isDeveloperMode && subTab === "projects") {
      setSubTab("memories");
    }
  }, [isDeveloperMode, subTab]);

  useEffect(() => {
    if (!config?.memory) return;
    const m = config.memory;
    setMemEnabled(m.enabled);
    setLearnFromReplies(m.learnFromReplies);
    setAutoExtractCommitments(m.autoExtractCommitments);
    setInjectIntoDrafts(m.injectIntoDrafts);
    setInjectProjectsIntoDrafts(m.injectProjectsIntoDrafts ?? true);
    setAutoInvestigateOnDraft(m.autoInvestigateOnDraft ?? true);
    setMorningBriefingEnabled(m.morningBriefingEnabled ?? false);
    setMorningBriefingTime(m.morningBriefingTime || "09:30");
    setDailyRecapEnabled(m.dailyRecapEnabled);
    setDailyRecapTime(m.dailyRecapTime || "18:30");
  }, [config]);

  const [debouncedSearch, setDebouncedSearch] = useState(search);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      try {
        if (subTab === "memories") {
          const [memRes, projRes] = await Promise.all([
            api.listMemories(
              {
                category: categoryFilter,
                status: statusFilter,
                search: debouncedSearch,
                limit: 100,
              },
              { signal },
            ),
            api.listLocalProjects({ signal }),
          ]);
          if (signal?.aborted) return;
          setMemories(memRes.items);
          setStats(memRes.stats);
          setProjects(projRes.items);
        } else if (subTab === "projects") {
          const [projRes, memStatsRes] = await Promise.all([
            api.listLocalProjects({ signal }),
            api.listMemories({ limit: 1 }, { signal }),
          ]);
          if (signal?.aborted) return;
          setProjects(projRes.items);
          setStats(memStatsRes.stats);
        } else if (subTab === "contacts") {
          const [contactRes, memStatsRes] = await Promise.all([
            api.listMemoryContacts(debouncedSearch, { signal }),
            api.listMemories({ limit: 1 }, { signal }),
          ]);
          if (signal?.aborted) return;
          setContacts(contactRes.items);
          setStats(memStatsRes.stats);
        } else {
          const [sampleRes, memStatsRes] = await Promise.all([
            api.listMemorySamples(debouncedSearch, { signal }),
            api.listMemories({ limit: 1 }, { signal }),
          ]);
          if (signal?.aborted) return;
          setSamples(sampleRes.items);
          setStats(memStatsRes.stats);
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
        onToast(err instanceof Error ? err.message : String(err), "err");
      }
    },
    [categoryFilter, statusFilter, debouncedSearch, subTab, onToast],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    void loadData(ctrl.signal);
    return () => ctrl.abort();
  }, [loadData, refreshSignal]);

  async function handleCreateMemory(e: FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) {
      onToast("请填写记忆或待办标题", "err");
      return;
    }
    setBusy("add-mem");
    try {
      await api.createMemory({
        category: newCategory,
        title: newTitle.trim(),
        content: newContent.trim(),
        contactName: newContactName.trim(),
        dueText: newDueText.trim(),
        importance: newImportance,
        tags: newTags
          .split(/[,，\s]+/)
          .map((t) => t.trim())
          .filter(Boolean),
      });
      setNewTitle("");
      setNewContent("");
      setNewContactName("");
      setNewDueText("");
      setNewTags("");
      setShowAddMemory(false);
      onToast("已写入个人数字记忆库", "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleUpdateMemoryStatus(id: number, status: "open" | "done" | "archived") {
    setBusy(`mem-${id}`);
    try {
      await api.updateMemory(id, { status });
      onToast(
        status === "done" ? "已标记为闭环完成" : status === "archived" ? "已归档" : "已重新打开",
        "ok",
      );
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteMemory(id: number) {
    setBusy(`del-mem-${id}`);
    try {
      await api.deleteMemory(id);
      onToast("已删除该条记忆", "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setDeleteConfirm(null);
    }
  }

  async function handleSaveContact(e: FormEvent) {
    e.preventDefault();
    if (!contactForm.contactName.trim()) {
      onToast("请填写联系人或群名称", "err");
      return;
    }
    setBusy("save-contact");
    try {
      if (editingContactId) {
        await api.updateMemoryContact(editingContactId, contactForm);
        onToast("联系人风格画像已更新", "ok");
      } else {
        await api.upsertMemoryContact(contactForm);
        onToast("已新增联系人风格画像", "ok");
      }
      setEditingContactId(null);
      setContactForm({
        contactName: "",
        chatType: "p2p",
        relationship: "",
        tonePreference: "",
        notes: "",
      });
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteContact(id: number) {
    setBusy(`del-contact-${id}`);
    try {
      await api.deleteMemoryContact(id);
      onToast("已删除联系人画像", "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setDeleteConfirm(null);
    }
  }

  async function handleDeleteSample(id: number) {
    setBusy(`del-sample-${id}`);
    try {
      await api.deleteMemorySample(id);
      onToast("已移除该风格样本", "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setDeleteConfirm(null);
    }
  }

  async function handleBootstrap() {
    setBusy("bootstrap");
    try {
      const res = await api.bootstrapMemory();
      onToast(
        res.importedSamples > 0
          ? `已从历史已发送草稿学习 ${res.importedSamples} 条风格样本，更新 ${res.updatedContacts} 个联系人画像`
          : "历史已发送草稿均已学习完毕（暂无新增样本）",
        "ok",
      );
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSendRecap(dryRun: boolean) {
    setBusy(dryRun ? "recap-dry" : "recap-send");
    try {
      const res = await api.sendDailyMemoryRecap(dryRun);
      onToast(res.message, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSendMorningBriefing(dryRun: boolean) {
    setBusy(dryRun ? "briefing-dry" : "briefing-send");
    try {
      const res = await api.sendMorningBriefing(dryRun);
      onToast(res.message, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handlePreviewRecall(e: FormEvent) {
    e.preventDefault();
    setBusy("recall");
    try {
      const res = await api.previewMemoryRecall({
        senderName: recallSender.trim(),
        chatName: recallSender.trim(),
        chatType: "p2p",
        messageText: recallText.trim(),
      });
      setRecallPreview({
        promptBlock: res.promptBlock,
        usedSamples: res.usedSamples,
        usedMemories: res.usedMemories,
        matchedProjects: res.matchedProjects ?? [],
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveProject(e: FormEvent) {
    e.preventDefault();
    const aliases = projectForm.aliases
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const boundChats = projectForm.boundChats
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    setBusy("save-project");
    try {
      if (editingProjectId) {
        await api.updateLocalProject(editingProjectId, {
          name: projectForm.name.trim(),
          description: projectForm.description.trim(),
          aliases,
          boundChats,
        });
        onToast("本地工程配置已更新", "ok");
      } else {
        if (!projectForm.rootPath.trim()) {
          onToast("请填写本地工程目录路径", "err");
          return;
        }
        const res = await api.addLocalProject({
          rootPath: projectForm.rootPath.trim(),
          name: projectForm.name.trim() || undefined,
          description: projectForm.description.trim() || undefined,
          aliases,
          boundChats,
        });
        onToast(`已关联工程 ${res.item.name}（索引 ${res.item.fileCount} 个文件）`, "ok");
      }
      setEditingProjectId(null);
      setProjectForm({ rootPath: "", name: "", aliases: "", boundChats: "", description: "" });
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleQuickAddDiscovered(repo: { name: string; rootPath: string }) {
    setBusy(`add-repo-${repo.rootPath}`);
    try {
      const res = await api.addLocalProject({ rootPath: repo.rootPath });
      onToast(`已关联 ${res.item.name}（索引 ${res.item.fileCount} 个文件）`, "ok");
      setDiscoveredRepos((prev) =>
        prev.map((r) => (r.rootPath === repo.rootPath ? { ...r, alreadyRegistered: true } : r)),
      );
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDiscoverRepos() {
    if (!discoverParent.trim()) {
      onToast("请填写要扫描的父目录", "err");
      return;
    }
    setBusy("discover");
    try {
      const res = await api.discoverLocalProjects(discoverParent.trim());
      setDiscoveredRepos(res.items);
      onToast(`在目录中发现 ${res.items.length} 个本地工程`, "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleReindexProject(id: number) {
    setBusy(`reindex-${id}`);
    try {
      const res = await api.reindexLocalProject(id);
      onToast(`工程 ${res.item.name} 已重建索引（${res.item.fileCount} 个文件）`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteProject(id: number) {
    setBusy(`del-proj-${id}`);
    try {
      await api.deleteLocalProject(id);
      onToast("已移除该本地工程关联", "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setDeleteConfirm(null);
    }
  }

  async function handleInvestigate(e: FormEvent) {
    e.preventDefault();
    if (!investigateQuestion.trim()) {
      onToast("请粘贴飞书问题、需求描述或报错日志", "err");
      return;
    }
    setBusy("investigate");
    try {
      const res = await api.investigateLocalProjects({
        question: investigateQuestion.trim(),
        projectIds: investigateProjectId > 0 ? [investigateProjectId] : undefined,
        engine: investigateEngine,
      });
      setInvestigateRes(res);
      if (!res.ok) {
        onToast(res.error || "AI 目录排查失败", "err");
      } else {
        onToast(
          `排查完成（${(res.durationMs / 1000).toFixed(1)}s，命中 ${res.locations.length} 处代码位置）`,
          "ok",
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleNormalizeAliases() {
    setBusy("normalize-aliases");
    try {
      const res = await api.normalizeLocalProjectAliases();
      setProjects(res.items);
      onToast(
        res.changes.length > 0
          ? `已自动拆解优化 ${res.changes.length} 个工程的业务关键词`
          : "当前所有工程关键词已是最简短词",
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSearchCode(e: FormEvent) {
    e.preventDefault();
    if (!codeQuery.trim()) {
      onToast("请输入报错信息、函数名或文件名关键词", "err");
      return;
    }
    setBusy("code-search");
    try {
      const res = await api.searchLocalProjects(
        codeQuery.trim(),
        codeProjectFilter > 0 ? codeProjectFilter : undefined,
      );
      setCodeHits(res.items);
      setCodeSearched(true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleOpenPath(absPath: string, line?: number, editor?: "vscode" | "cursor" | "explorer") {
    const chosen = editor ?? config?.memory.preferredEditor ?? "vscode";
    try {
      await api.openProjectInEditor({ absPath, line, editor: chosen });
      onToast(
        chosen === "explorer"
          ? "已在文件资源管理器中定位"
          : `已在 ${chosen === "cursor" ? "Cursor" : "VS Code"} 中打开${line && line > 1 ? `（第 ${line} 行）` : ""}`,
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function handleCopyPath(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      onToast("已复制路径到剪贴板", "ok");
    } catch {
      onToast(text, "ok");
    }
  }

  async function handleSaveMemorySettings(e: FormEvent) {
    e.preventDefault();
    setBusy("save-settings");
    try {
      await api.updateConfig({
        memory: {
          enabled: memEnabled,
          learnFromReplies,
          autoExtractCommitments,
          injectIntoDrafts,
          injectProjectsIntoDrafts,
          autoInvestigateOnDraft,
          preferredEditor: config?.memory.preferredEditor ?? "vscode",
          morningBriefingEnabled,
          morningBriefingTime: morningBriefingTime.trim() || "09:30",
          dailyRecapEnabled,
          dailyRecapTime: dailyRecapTime.trim() || "18:30",
        },
      });
      onToast("数字记忆配置已保存", "ok");
      await onReloadApp();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Brain className="h-6 w-6 text-indigo-600 dark:text-indigo-400" />
            <h1 className="text-2xl font-bold tracking-tight">数字记忆层（Memory Core）</h1>
          </div>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            沉淀你的真实回复语气、联系人画像与承诺待办；每次起草飞书回复时自动召回相关记忆，让副驾越用越像你本人。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => setShowAddMemory((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            记一条记忆 / 待办
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleSendMorningBriefing(false)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300 dark:hover:bg-amber-500/25"
          >
            <Sun className="h-3.5 w-3.5" />
            {busy === "briefing-send" ? "推送中..." : "推送今日待办晨报"}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleSendRecap(false)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
          >
            <Send className="h-3.5 w-3.5" />
            {busy === "recap-send" ? "推送中..." : "推送今日星图复盘卡"}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void loadData()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
          >
            <RefreshCw className="h-4 w-4" />
            刷新
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">未闭环承诺 / 待办</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-amber-600 dark:text-amber-400">
              {stats?.openCommitments ?? 0}
            </span>
            <span className="text-xs text-zinc-400">已闭环 {stats?.doneCommitments ?? 0}</span>
          </div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">个人记忆总数</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold">{stats?.totalMemories ?? 0}</span>
            <span className="text-xs text-emerald-600 dark:text-emerald-400">
              今日 +{stats?.todayMemories ?? 0}
            </span>
          </div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">已学真实回复样本</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-indigo-600 dark:text-indigo-400">
              {stats?.totalSamples ?? 0}
            </span>
            <span className="text-xs text-zinc-400">今日 +{stats?.todaySamples ?? 0}</span>
          </div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">
            {isDeveloperMode ? "已关联本地工程 / 联系人" : "联系人风格画像"}
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            {isDeveloperMode ? (
              <>
                <span className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">
                  {stats?.totalProjects ?? projects.length}
                </span>
                <span className="text-xs text-zinc-400">
                  工程 · {stats?.totalContacts ?? 0} 联系人画像
                </span>
              </>
            ) : (
              <>
                <span className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">
                  {stats?.totalContacts ?? 0}
                </span>
                <span className="text-xs text-zinc-400">个联系人 / 群风格画像</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Quick Add Memory Drawer */}
      {showAddMemory && (
        <form
          onSubmit={handleCreateMemory}
          className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-5 dark:border-indigo-500/30 dark:bg-indigo-500/10"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-indigo-800 dark:text-indigo-200">
              新增个人记忆 / 待办承诺
            </h2>
            <button
              type="button"
              onClick={() => setShowAddMemory(false)}
              className="text-xs text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              收起
            </button>
          </div>
          <div className="grid gap-3 md:grid-cols-4">
            <div>
              <label className="mb-1 block text-xs font-medium">分类</label>
              <select
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="commitment">承诺 / 待办</option>
                <option value="fact">项目 / 事实记忆</option>
                <option value="preference">个人沟通偏好（全局生效）</option>
                <option value="contact_note">人物备忘</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="mb-1 block text-xs font-medium">标题（必填）</label>
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="例如：明早 10 点前发接口评审意见给小王 / 回复同事保持简短不用感叹号"
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">重要度</label>
              <select
                value={newImportance}
                onChange={(e) => setNewImportance(e.target.value as Urgency)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="high">高优</option>
                <option value="normal">普通</option>
                <option value="low">低优</option>
              </select>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-medium">关联联系人 / 群（可选）</label>
              <input
                value={newContactName}
                onChange={(e) => setNewContactName(e.target.value)}
                placeholder="留空表示全局生效"
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">截止时间（可选）</label>
              <input
                value={newDueText}
                onChange={(e) => setNewDueText(e.target.value)}
                placeholder="如：明早 10 点前 / 本周五"
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">标签（空格或逗号分隔）</label>
              <input
                value={newTags}
                onChange={(e) => setNewTags(e.target.value)}
                placeholder="研发 评审 发布"
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium">补充详情（可选）</label>
            <textarea
              rows={2}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              placeholder="记录背景上下文或具体要点..."
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy !== null}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              保存到数字记忆
            </button>
          </div>
        </form>
      )}

      {/* Sub-navigation + Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-3 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { id: "memories", label: "待办与记忆库", icon: BookMarked },
              ...(isDeveloperMode
                ? [{ id: "projects" as const, label: "关联本地工程", icon: FolderGit2 }]
                : []),
              { id: "contacts", label: "联系人风格画像", icon: Users },
              { id: "samples", label: "回复风格样本与策略", icon: MessageSquareQuote },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === id
                  ? "bg-indigo-600 text-white"
                  : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        <div className="relative min-w-[240px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="多关键词秒搜记忆 / 联系人 / 标签..."
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pr-3 pl-8 text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
          />
        </div>
      </div>

      {/* SubTab 1: Memories & Commitments */}
      {subTab === "memories" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {(["all", "commitment", "fact", "preference", "contact_note"] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`rounded-full px-3 py-1 text-xs font-medium ${
                    categoryFilter === cat
                      ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                  }`}
                >
                  {cat === "all" ? "全部分类" : CATEGORY_META[cat].label}
                </button>
              ))}
            </div>
            <div className="flex gap-1.5">
              {(
                [
                  { id: "open", label: "进行中" },
                  { id: "done", label: "已闭环" },
                  { id: "archived", label: "已归档" },
                  { id: "all", label: "全部状态" },
                ] as const
              ).map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => setStatusFilter(st.id)}
                  className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                    statusFilter === st.id
                      ? "bg-indigo-600 text-white"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                  }`}
                >
                  {st.label}
                </button>
              ))}
            </div>
          </div>

          {memories.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-12 text-center text-xs text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
              当前筛选下暂无记忆条目。发送飞书回复或收到高优消息时会自动沉淀承诺，也可以点右上角「记一条记忆 / 待办」手动记录个人沟通偏好。
            </div>
          ) : (
            <div className="space-y-2.5">
              {memories.map((m) => (
                <div
                  key={m.id}
                  className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={CATEGORY_META[m.category].badge}>
                          {CATEGORY_META[m.category].label}
                        </Badge>
                        {m.importance === "high" && <Badge tone="high">高优</Badge>}
                        {m.contactName && <Badge tone="neutral">{m.contactName}</Badge>}
                        {m.dueText && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                            <Clock className="h-3 w-3" />
                            {m.dueText}
                          </span>
                        )}
                        {m.status === "done" && <Badge tone="forwarded">已闭环</Badge>}
                        {m.status === "archived" && <Badge tone="filtered">已归档</Badge>}
                      </div>
                      <div
                        className={`text-sm font-semibold ${
                          m.status === "done" ? "text-zinc-400 line-through" : ""
                        }`}
                      >
                        {m.title}
                      </div>
                      {m.content && (
                        <p className="whitespace-pre-wrap text-xs text-zinc-600 dark:text-zinc-300">
                          {m.content}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-zinc-400">
                        <span>
                          #{m.id} ·{" "}
                          {m.sourceType === "copilot_sent"
                            ? "自动提取自已发送回复"
                            : m.sourceType === "copilot_incoming"
                              ? "自动提取自高优来信"
                              : "手动记录"}
                        </span>
                        <span>· {new Date(m.createdAt).toLocaleString("zh-CN", { hour12: false })}</span>
                        {m.tags.map((t) => (
                          <span
                            key={t}
                            className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {m.status !== "done" ? (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleUpdateMemoryStatus(m.id, "done")}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          完成
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleUpdateMemoryStatus(m.id, "open")}
                          className="rounded-lg border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          重开
                        </button>
                      )}
                      {m.status !== "archived" && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleUpdateMemoryStatus(m.id, "archived")}
                          title="归档"
                          aria-label="归档记忆"
                          className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
                        >
                          <Archive className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() =>
                          setDeleteConfirm({ type: "memory", id: m.id, label: m.title })
                        }
                        title="删除"
                        aria-label="删除记忆"
                        className="rounded-lg border border-zinc-200 p-1.5 text-zinc-400 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SubTab 2: Local Projects & Code Locator */}
      {subTab === "projects" && (
        <div className="space-y-5">
          {/* Dual-Mode Problem Locator: AI Agent Directory Investigation + Ripgrep Instant Search */}
          <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setLocatorMode("ai")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    locatorMode === "ai"
                      ? "bg-indigo-600 text-white"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  🤖 AI 进目录排查定位（推荐）
                </button>
                <button
                  type="button"
                  onClick={() => setLocatorMode("grep")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    locatorMode === "grep"
                      ? "bg-emerald-600 text-white"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5" />
                  ⚡ ripgrep 全库秒搜
                </button>
              </div>
              <span className="text-[11px] text-zinc-400">
                {locatorMode === "ai"
                  ? "把候选目录交给 AI，只读自主列目录 / ripgrep 搜代码 / 读关键行，无视大仓文件数限制"
                  : "本机 ripgrep 全仓库检索（无 2500 文件上限，100% 不上传源码）"}
              </span>
            </div>

            {locatorMode === "ai" ? (
              <div className="mt-3 space-y-3">
                <form onSubmit={handleInvestigate} className="space-y-2.5">
                  <textarea
                    rows={2}
                    value={investigateQuestion}
                    onChange={(e) => setInvestigateQuestion(e.target.value)}
                    placeholder="粘贴同事在飞书问的问题或报错（例如：支付回调验签失败怎么查？ / 登录态过期后为什么没有自动续期？）"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={investigateProjectId}
                      onChange={(e) => setInvestigateProjectId(Number(e.target.value))}
                      className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <option value={0}>自动按问题匹配候选工程目录</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          限定工程：{p.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={investigateEngine}
                      onChange={(e) =>
                        setInvestigateEngine(e.target.value as ProjectInvestigationEngine)
                      }
                      className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <option value="auto">执行引擎：跟随当前 AI 配置</option>
                      <option value="openai_tools">OpenAI 兼容 API 工具调用（最快）</option>
                      <option value="codex_cli">本地只读 Codex CLI（源码不出本机）</option>
                      <option value="agy_cli">本地只读 Antigravity CLI</option>
                    </select>
                    <button
                      type="submit"
                      disabled={busy !== null}
                      className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {busy === "investigate" ? "AI 正在翻目录查代码..." : "开始 AI 定位排查"}
                    </button>
                  </div>
                </form>

                {investigateRes && (
                  <div className="space-y-3 rounded-xl border border-indigo-200/80 bg-indigo-50/40 p-4 text-xs dark:border-indigo-500/30 dark:bg-indigo-500/10">
                    {!investigateRes.ok ? (
                      <div className="text-rose-600 dark:text-rose-400">
                        排查失败：{investigateRes.error}
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-semibold text-sm text-indigo-900 dark:text-indigo-200">
                            结论：{investigateRes.summary}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                            <Badge tone="neutral">{investigateRes.engineUsed}</Badge>
                            <Badge tone="live">
                              {(investigateRes.durationMs / 1000).toFixed(1)}s
                            </Badge>
                            <span>
                              探查工程：
                              {investigateRes.projectsInspected.map((p) => p.name).join("、")}
                            </span>
                          </div>
                        </div>

                        <div className="whitespace-pre-wrap rounded-lg bg-white p-3 leading-relaxed text-zinc-700 dark:bg-zinc-900 dark:text-zinc-200">
                          {investigateRes.analysis}
                        </div>

                        {investigateRes.locations.length > 0 && (
                          <div className="space-y-1.5">
                            <div className="font-medium text-indigo-800 dark:text-indigo-300">
                              精准代码位置（已校验本地文件存在）：
                            </div>
                            {investigateRes.locations.map((loc, i) => (
                              <div
                                key={`${loc.absPath}-${loc.line}-${i}`}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge tone="live">{loc.project}</Badge>
                                    <code className="font-mono text-[11px] font-semibold">
                                      {loc.relPath}:{loc.line}
                                    </code>
                                  </div>
                                  {loc.reason && (
                                    <div className="mt-0.5 text-[11px] text-zinc-500">
                                      {loc.reason}
                                    </div>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleOpenPath(loc.absPath, loc.line, "vscode")
                                    }
                                    className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                                  >
                                    <Code2 className="h-3 w-3" />
                                    VS Code
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopyPath(`${loc.absPath}:${loc.line}`)
                                    }
                                    title="复制路径与行号"
                                    aria-label="复制路径与行号"
                                    className="rounded-md border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
                                  >
                                    <Copy className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {investigateRes.suggestedReply && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 dark:border-emerald-500/30 dark:bg-emerald-500/10">
                            <div>
                              <span className="font-medium text-emerald-800 dark:text-emerald-300">
                                建议回复同事：
                              </span>
                              <span className="text-zinc-700 dark:text-zinc-200">
                                {investigateRes.suggestedReply}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleCopyPath(investigateRes.suggestedReply)}
                              className="shrink-0 rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-zinc-900 dark:text-emerald-300 dark:hover:bg-emerald-500/20"
                            >
                              复制回复
                            </button>
                          </div>
                        )}

                        {investigateRes.steps.length > 0 && (
                          <details className="text-[11px] text-zinc-500">
                            <summary className="cursor-pointer font-medium hover:text-zinc-700 dark:hover:text-zinc-200">
                              查看 AI 只读目录探索轨迹（共 {investigateRes.steps.length} 步）
                            </summary>
                            <ol className="mt-1.5 space-y-1 pl-4 list-decimal font-mono">
                              {investigateRes.steps.map((st, idx) => (
                                <li key={idx}>
                                  <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                                    {st.tool}
                                  </span>
                                  ({st.argsSummary}) → {st.resultSummary}
                                </li>
                              ))}
                            </ol>
                          </details>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <>
                <form onSubmit={handleSearchCode} className="mt-3 flex flex-wrap gap-2">
                  <select
                    value={codeProjectFilter}
                    onChange={(e) => setCodeProjectFilter(Number(e.target.value))}
                    className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <option value={0}>全部已关联工程（{projects.length}）</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <input
                    value={codeQuery}
                    onChange={(e) => setCodeQuery(e.target.value)}
                    placeholder="输入报错文本、接口名、符号名或文件名（支持大仓库 ripgrep 全库秒搜）"
                    className="min-w-[240px] flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <button
                    type="submit"
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <Search className="h-3.5 w-3.5" />
                    {busy === "code-search" ? "检索中..." : "全库搜代码"}
                  </button>
                </form>

                {codeSearched && (
                  <div className="mt-3 space-y-2">
                    {codeHits.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-zinc-200 py-6 text-center text-xs text-zinc-400 dark:border-zinc-800">
                        未在已关联工程中找到匹配项。
                      </div>
                    ) : (
                      codeHits.map((hit, idx) => (
                        <div
                          key={`${hit.projectId}-${hit.relPath}-${hit.line}-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50/70 px-3 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-950/70"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge tone="live">{hit.projectName}</Badge>
                              <code className="truncate font-mono text-[11px] font-semibold text-zinc-800 dark:text-zinc-100">
                                {hit.relPath}
                                {hit.matchType === "content" ? `:${hit.line}` : ""}
                              </code>
                              <Badge tone="neutral">
                                {hit.matchType === "content" ? "代码行命中" : "文件名"}
                              </Badge>
                            </div>
                            <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                              {hit.preview}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleOpenPath(hit.absPath, hit.line, "vscode")}
                              className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                            >
                              <Code2 className="h-3 w-3" />
                              VS Code
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleOpenPath(hit.absPath, undefined, "explorer")}
                              title="在资源管理器中定位"
                              aria-label="在资源管理器中定位"
                              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
                            >
                              <FolderOpen className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyPath(
                                  hit.matchType === "content"
                                    ? `${hit.absPath}:${hit.line}`
                                    : hit.absPath,
                                )
                              }
                              title="复制绝对路径"
                              aria-label="复制绝对路径"
                              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
                            >
                              <Copy className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            {/* Register / Discover Project Panel */}
            <div className="space-y-4">
              <form
                onSubmit={handleSaveProject}
                className="space-y-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold">
                    {editingProjectId ? "编辑工程关联配置" : "登记本地项目工程"}
                  </h2>
                  {editingProjectId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingProjectId(null);
                        setProjectForm({
                          rootPath: "",
                          name: "",
                          aliases: "",
                          boundChats: "",
                          description: "",
                        });
                      }}
                      className="text-xs text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                    >
                      取消
                    </button>
                  )}
                </div>
                {!editingProjectId && (
                  <div>
                    <label className="mb-1 block text-xs font-medium">本地工程根目录（绝对路径）</label>
                    <input
                      value={projectForm.rootPath}
                      onChange={(e) => setProjectForm((p) => ({ ...p, rootPath: e.target.value }))}
                      placeholder="例如：/Users/you/workspace/my-app 或 D:\workspace\my-app"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                )}
                <div>
                  <label className="mb-1 block text-xs font-medium">工程名称（留空自动识别）</label>
                  <input
                    value={projectForm.name}
                    onChange={(e) => setProjectForm((p) => ({ ...p, name: e.target.value }))}
                    placeholder="自动从 package.json 或目录名读取"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">
                    业务关键词 / 别名（逗号分隔）
                  </label>
                  <input
                    value={projectForm.aliases}
                    onChange={(e) => setProjectForm((p) => ({ ...p, aliases: e.target.value }))}
                    placeholder="如：支付网关, 飞书副驾, 订单回调"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">
                    绑定的飞书群名 / 联系人（逗号分隔）
                  </label>
                  <input
                    value={projectForm.boundChats}
                    onChange={(e) => setProjectForm((p) => ({ ...p, boundChats: e.target.value }))}
                    placeholder="如：核心研发群, 线上值班群"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">工程简介（留空自动读 README）</label>
                  <textarea
                    rows={2}
                    value={projectForm.description}
                    onChange={(e) => setProjectForm((p) => ({ ...p, description: e.target.value }))}
                    placeholder="简述负责模块，方便 AI 理解上下文（不会上传源码）"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy !== null}
                  className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {editingProjectId ? "保存工程配置" : "添加并建立轻量索引"}
                </button>
              </form>

              {/* Quick Parent Folder Discovery */}
              <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
                <div className="text-xs font-semibold">批量扫描本机工作目录</div>
                <div className="flex gap-1.5">
                  <input
                    value={discoverParent}
                    onChange={(e) => setDiscoverParent(e.target.value)}
                    placeholder="如：/Users/you/workspace 或 D:\workspace"
                    className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-[11px] dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleDiscoverRepos()}
                    className="shrink-0 rounded-lg border border-zinc-200 bg-zinc-100 px-3 py-1.5 text-xs font-medium hover:bg-zinc-200 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
                  >
                    {busy === "discover" ? "扫描中..." : "发现工程"}
                  </button>
                </div>
                {discoveredRepos.length > 0 && (
                  <div className="max-h-56 space-y-1.5 overflow-auto pt-1">
                    {discoveredRepos.map((repo) => (
                      <div
                        key={repo.rootPath}
                        className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 text-[11px] dark:bg-zinc-950"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-semibold">{repo.name}</div>
                          <div className="truncate font-mono text-[10px] text-zinc-400">
                            {repo.rootPath}
                          </div>
                        </div>
                        {repo.alreadyRegistered ? (
                          <Badge tone="neutral">已关联</Badge>
                        ) : (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void handleQuickAddDiscovered(repo)}
                            className="shrink-0 rounded bg-indigo-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-indigo-700"
                          >
                            + 关联
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Registered Projects List */}
            <div className="space-y-3 lg:col-span-2">
              {projects.length > 0 && (
                <div className="flex items-center justify-between px-1 text-xs text-zinc-500">
                  <span>已关联 {projects.length} 个本地工程（目录级路由 + AI 只读探查）</span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleNormalizeAliases()}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-indigo-600 hover:bg-indigo-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-indigo-400 dark:hover:bg-indigo-500/15"
                  >
                    <Sparkles className="h-3 w-3" />
                    自动拆词优化关键词
                  </button>
                </div>
              )}
              {(() => {
                const needle = debouncedSearch.trim().toLowerCase();
                const visibleProjects = needle
                  ? projects.filter(
                      (p) =>
                        p.name.toLowerCase().includes(needle) ||
                        p.rootPath.toLowerCase().includes(needle) ||
                        p.description.toLowerCase().includes(needle) ||
                        p.aliases.some((a) => a.toLowerCase().includes(needle)) ||
                        p.boundChats.some((b) => b.toLowerCase().includes(needle)),
                    )
                  : projects;
                if (visibleProjects.length === 0) {
                  return (
                    <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-14 text-center text-xs text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
                      {projects.length === 0
                        ? "尚未关联本地工程。在左侧输入目录路径或点击「发现工程」批量勾选后，飞书消息遇到相关问题时会自动定位工程与疑似文件。"
                        : `未找到匹配「${debouncedSearch.trim()}」的本地工程。`}
                    </div>
                  );
                }
                return visibleProjects.map((p) => (
                  <div
                    key={p.id}
                    className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">{p.name}</span>
                          {p.gitBranch && <Badge tone="standby">git:{p.gitBranch}</Badge>}
                          <Badge tone="live">{p.fileCount} 文件已索引</Badge>
                          {p.techStack.slice(0, 4).map((t) => (
                            <Badge key={t} tone="neutral">
                              {t}
                            </Badge>
                          ))}
                        </div>
                        <div className="font-mono text-[11px] text-zinc-400">{p.rootPath}</div>
                        {p.description && (
                          <p className="text-xs text-zinc-600 dark:text-zinc-300">{p.description}</p>
                        )}
                        <div className="flex flex-wrap gap-2 pt-0.5 text-[11px]">
                          {p.boundChats.length > 0 && (
                            <span className="text-indigo-600 dark:text-indigo-400">
                              绑定飞书会话：{p.boundChats.join("、")}
                            </span>
                          )}
                          {p.aliases.length > 0 && (
                            <span className="text-zinc-500">关键词：{p.aliases.join("、")}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleOpenPath(p.rootPath, undefined, "vscode")}
                          className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-blue-700"
                        >
                          <Code2 className="h-3.5 w-3.5" />
                          VS Code
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleReindexProject(p.id)}
                          className="rounded-lg border border-zinc-200 px-2.5 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          {busy === `reindex-${p.id}` ? "索引中..." : "重建索引"}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingProjectId(p.id);
                            setProjectForm({
                              rootPath: p.rootPath,
                              name: p.name,
                              aliases: p.aliases.join(", "),
                              boundChats: p.boundChats.join(", "),
                              description: p.description,
                            });
                          }}
                          className="rounded-lg border border-zinc-200 px-2.5 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() =>
                            setDeleteConfirm({ type: "project", id: p.id, label: p.name })
                          }
                          title="移除工程关联"
                          aria-label="移除工程关联"
                          className="rounded-lg border border-zinc-200 p-1.5 text-zinc-400 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ));
              })()}
            </div>
          </div>
        </div>
      )}

      {/* SubTab 3: Contact Profiles */}
      {subTab === "contacts" && (
        <div className="grid gap-4 lg:grid-cols-3">
          <form
            onSubmit={handleSaveContact}
            className="space-y-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">
                {editingContactId ? "编辑联系人风格画像" : "新增联系人 / 群风格画像"}
              </h2>
              {editingContactId && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingContactId(null);
                    setContactForm({
                      contactName: "",
                      chatType: "p2p",
                      relationship: "",
                      tonePreference: "",
                      notes: "",
                    });
                  }}
                  className="text-xs text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                >
                  取消编辑
                </button>
              )}
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              在这里设定你对特定领导、同事或大群的专属称呼与语气偏好，副驾起草时会自动遵循。
            </p>
            <div>
              <label className="mb-1 block text-xs font-medium">联系人姓名 / 群名</label>
              <input
                value={contactForm.contactName}
                onChange={(e) => setContactForm((p) => ({ ...p, contactName: e.target.value }))}
                placeholder="例如：产品小王 / 核心研发群"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-xs font-medium">会话类型</label>
                <select
                  value={contactForm.chatType}
                  onChange={(e) =>
                    setContactForm((p) => ({ ...p, chatType: e.target.value as CopilotChatType }))
                  }
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value="p2p">单聊联系人</option>
                  <option value="group">群聊</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">关系 / 角色</label>
                <input
                  value={contactForm.relationship}
                  onChange={(e) => setContactForm((p) => ({ ...p, relationship: e.target.value }))}
                  placeholder="直属主管 / 产品搭档"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">偏好语气与措辞要求</label>
              <input
                value={contactForm.tonePreference}
                onChange={(e) => setContactForm((p) => ({ ...p, tonePreference: e.target.value }))}
                placeholder="如：结论先行、简短克制，不用波浪号和表情"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">补充备忘</label>
              <textarea
                rows={2}
                value={contactForm.notes}
                onChange={(e) => setContactForm((p) => ({ ...p, notes: e.target.value }))}
                placeholder="如：负责支付网关，每次需求先问排期与影响面"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <button
              type="submit"
              disabled={busy !== null}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {editingContactId ? "保存画像修改" : "保存联系人画像"}
            </button>
          </form>

          <div className="space-y-2.5 lg:col-span-2">
            {contacts.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-12 text-center text-xs text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
                暂无联系人画像。发送过真实飞书回复后会自动建立，也可以在左侧提前配置关键人物的回复风格。
              </div>
            ) : (
              contacts.map((c) => (
                <div
                  key={c.id}
                  className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold">{c.contactName}</span>
                      <Badge tone="neutral">{c.chatType === "group" ? "群聊" : "单聊"}</Badge>
                      {c.relationship && <Badge tone="standby">{c.relationship}</Badge>}
                      <Badge tone="live">{c.sampleCount} 条回复样本</Badge>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingContactId(c.id);
                          setContactForm({
                            contactName: c.contactName,
                            chatType: c.chatType,
                            relationship: c.relationship,
                            tonePreference: c.tonePreference,
                            notes: c.notes,
                          });
                        }}
                        className="rounded-lg border border-zinc-200 px-2.5 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() =>
                          setDeleteConfirm({ type: "contact", id: c.id, label: c.contactName })
                        }
                        title="删除联系人画像"
                        aria-label="删除联系人画像"
                        className="rounded-lg border border-zinc-200 p-1.5 text-zinc-400 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  {c.tonePreference && (
                    <div className="mt-2 text-xs">
                      <span className="font-medium text-indigo-600 dark:text-indigo-400">
                        语气偏好：
                      </span>
                      <span>{c.tonePreference}</span>
                    </div>
                  )}
                  {c.notes && (
                    <div className="mt-1 text-xs text-zinc-600 dark:text-zinc-300">
                      备注：{c.notes}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SubTab 3: Reply Samples + Recall Preview + Memory Settings */}
      {subTab === "samples" && (
        <div className="space-y-5">
          <div className="grid gap-4 lg:grid-cols-2">
            {/* Memory Settings */}
            <form
              onSubmit={handleSaveMemorySettings}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">数字记忆引擎配置</h2>
                <Switch checked={memEnabled} onChange={setMemEnabled} />
              </div>
              <div className="space-y-2 text-xs">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={learnFromReplies}
                    onChange={(e) => setLearnFromReplies(e.target.checked)}
                  />
                  发送真实飞书回复后，自动沉淀语气样本与联系人画像
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={injectIntoDrafts}
                    onChange={(e) => setInjectIntoDrafts(e.target.checked)}
                  />
                  起草 / 改写回复时，自动注入我的真实风格样本与相关记忆
                </label>
                {isDeveloperMode && (
                  <>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={injectProjectsIntoDrafts}
                        onChange={(e) => setInjectProjectsIntoDrafts(e.target.checked)}
                      />
                      飞书消息自动关联本地工程与疑似文件
                    </label>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={autoInvestigateOnDraft}
                        onChange={(e) => setAutoInvestigateOnDraft(e.target.checked)}
                      />
                      命中本地工程提问时，自动查提交记录/代码并把真实答案直接填入草稿
                    </label>
                  </>
                )}
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={autoExtractCommitments}
                    onChange={(e) => setAutoExtractCommitments(e.target.checked)}
                  />
                  从高优来信与我的回复中，自动提取承诺和待办事项
                </label>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={morningBriefingEnabled}
                      onChange={(e) => setMorningBriefingEnabled(e.target.checked)}
                    />
                    每日定时向飞书推送「今日待办晨报」（含当日飞书日程 + 卡片内一键闭环待办）
                  </label>
                  <input
                    type="time"
                    value={morningBriefingTime}
                    onChange={(e) => setMorningBriefingTime(e.target.value)}
                    className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={dailyRecapEnabled}
                      onChange={(e) => setDailyRecapEnabled(e.target.checked)}
                    />
                    每日定时向飞书推送「今日星图复盘卡」（同样支持卡片内一键闭环 / 明天再提醒）
                  </label>
                  <input
                    type="time"
                    value={dailyRecapTime}
                    onChange={(e) => setDailyRecapTime(e.target.value)}
                    className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleBootstrap()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {busy === "bootstrap" ? "导入中..." : "从历史已发送草稿冷启动学习"}
                </button>
                <button
                  type="submit"
                  disabled={busy !== null}
                  className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  保存记忆配置
                </button>
              </div>
            </form>

            {/* Recall Preview Tester */}
            <form
              onSubmit={handlePreviewRecall}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
            >
              <h2 className="text-sm font-semibold">记忆召回透视器（验证 AI 能看到什么）</h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                输入模拟发送人与来信内容，实时预览 CyberStar 会向大模型注入哪些风格样本和相关记忆。
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  value={recallSender}
                  onChange={(e) => setRecallSender(e.target.value)}
                  placeholder="发送人或群名（如：产品小王）"
                  className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                />
                <input
                  value={recallText}
                  onChange={(e) => setRecallText(e.target.value)}
                  placeholder="模拟对方来信（如：接口评审意见看了吗？）"
                  className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <button
                type="submit"
                disabled={busy !== null}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
              >
                预览本次起草将注入的记忆上下文
              </button>
              {recallPreview && (
                <div className="space-y-2 rounded-lg bg-zinc-50 p-3 text-xs dark:bg-zinc-950">
                  <div className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                    命中 {recallPreview.usedSamples} 条风格样本 · {recallPreview.usedMemories} 条相关记忆 ·{" "}
                    {recallPreview.matchedProjects.length} 个关联工程
                  </div>
                  {recallPreview.matchedProjects.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {recallPreview.matchedProjects.flatMap((hp) =>
                        hp.matchedFiles.length > 0
                          ? hp.matchedFiles.map((f) => (
                              <button
                                key={`${hp.project.id}-${f.relPath}`}
                                type="button"
                                onClick={() => void handleOpenPath(f.absPath, 1, "vscode")}
                                className="inline-flex items-center gap-1 rounded bg-blue-50 px-2 py-0.5 font-mono text-[11px] text-blue-700 hover:bg-blue-100 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                              >
                                <Code2 className="h-3 w-3" />
                                {hp.project.name}/{f.relPath}
                              </button>
                            ))
                          : [
                              <button
                                key={`proj-${hp.project.id}`}
                                type="button"
                                onClick={() => void handleOpenPath(hp.project.rootPath, undefined, "vscode")}
                                className="inline-flex items-center gap-1 rounded bg-blue-50 px-2 py-0.5 font-mono text-[11px] text-blue-700 hover:bg-blue-100 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                              >
                                <Code2 className="h-3 w-3" />
                                {hp.project.name}
                              </button>,
                            ],
                      )}
                    </div>
                  )}
                  <pre className="max-h-44 overflow-auto whitespace-pre-wrap font-sans text-[11px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                    {recallPreview.promptBlock || "（未命中任何样本、记忆或工程）"}
                  </pre>
                </div>
              )}
            </form>
          </div>

          {/* Learned Reply Samples List */}
          <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
            <h2 className="text-sm font-semibold">
              已学习的真实回复样本（共 {samples.length} 条）
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              所有样本仅存于本地 SQLite；如某条不代表你的习惯语气，可随时删掉。
            </p>
            {samples.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-zinc-200 py-8 text-center text-xs text-zinc-400 dark:border-zinc-800">
                暂无回复样本。通过飞书卡片或管理后台发送真实回复后会自动沉淀，或点击上方「从历史已发送草稿冷启动学习」。
              </div>
            ) : (
              <div className="mt-3 space-y-2.5">
                {samples.map((s) => (
                  <div
                    key={s.id}
                    className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 text-xs dark:border-zinc-800 dark:bg-zinc-950/70"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{s.contactName}</span>
                        <Badge tone="neutral">{s.chatType === "group" ? "群聊" : "单聊"}</Badge>
                        {s.wasEdited && <Badge tone="live">人工改写样本</Badge>}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-zinc-400">
                          {new Date(s.createdAt).toLocaleString("zh-CN", { hour12: false })}
                        </span>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() =>
                            setDeleteConfirm({
                              type: "sample",
                              id: s.id,
                              label: `${s.contactName} 的回复样本`,
                            })
                          }
                          title="移除风格样本"
                          aria-label="移除风格样本"
                          className="rounded p-1 text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-2 grid gap-2 md:grid-cols-2">
                      <div className="rounded bg-white p-2 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300">
                        <span className="text-[10px] text-zinc-400">对方来信：</span>
                        <div>{s.incomingText}</div>
                      </div>
                      <div className="rounded border border-indigo-100 bg-indigo-50/50 p-2 text-zinc-800 dark:border-indigo-500/20 dark:bg-indigo-500/10 dark:text-zinc-100">
                        <span className="text-[10px] text-indigo-600 dark:text-indigo-400">
                          我的真实回复：
                        </span>
                        <div>{s.finalReply}</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={deleteConfirm !== null}
        title={
          deleteConfirm?.type === "memory"
            ? "删除该条记忆？"
            : deleteConfirm?.type === "project"
              ? "移除本地工程关联？"
              : deleteConfirm?.type === "contact"
                ? "删除联系人风格画像？"
                : "移除该风格样本？"
        }
        description={
          deleteConfirm?.type === "project"
            ? `将移除「${deleteConfirm.label}」的关联配置与文件索引（不会删除磁盘上的任何源代码文件）。`
            : `确定删除「${deleteConfirm?.label ?? ""}」？该操作不可撤销。`
        }
        confirmLabel={deleteConfirm?.type === "project" ? "确认移除" : "确认删除"}
        busy={busy !== null && busy.startsWith("del-")}
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={() => {
          if (!deleteConfirm) return;
          if (deleteConfirm.type === "memory") void handleDeleteMemory(deleteConfirm.id);
          else if (deleteConfirm.type === "project") void handleDeleteProject(deleteConfirm.id);
          else if (deleteConfirm.type === "contact") void handleDeleteContact(deleteConfirm.id);
          else if (deleteConfirm.type === "sample") void handleDeleteSample(deleteConfirm.id);
        }}
      />
    </div>
  );
}
