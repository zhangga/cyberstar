import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Archive,
  BookMarked,
  BookOpenText,
  Check,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  FolderGit2,
  FolderOpen,
  MessageSquareQuote,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Fingerprint,
  Trash2,
  Users,
  Wand2,
  X,
} from "lucide-react";
import type {
  ContactProfileRecord,
  CopilotChatType,
  KnowledgeReply,
  LocalProjectRecord,
  MemoryCategory,
  MemoryConfig,
  MemoryRecord,
  MemoryStats,
  ProfileDistillCandidateChat,
  ProfileDistillJobView,
  ProfileDistillMode,
  ProfileDistillTargetInput,
  ProjectCodeSearchHit,
  ProjectInvestigationEngine,
  ProjectInvestigationResult,
  ProjectMatchHit,
  ReplySampleRecord,
  SafeAppConfig,
  Urgency,
} from "../../shared/schemas.js";
import { isEditedReplySample } from "../../shared/replyTag.js";
import { api } from "../lib/api";
import { focusSetting } from "../lib/settingsSearch";
import { Badge, Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ReplyHabits } from "../components/ReplyHabits";
import { CommitmentDate } from "../components/CommitmentDate";
import { MorningPreview } from "../components/MorningPreview";
import { RecapPreview } from "../components/RecapPreview";
import type { DueBucket } from "../../shared/workbench.js";

type SubTab = "memories" | "projects" | "contacts" | "samples" | "habits";
type Direction = NonNullable<MemoryRecord["direction"]>;
const directionTabs = [
  ["all", "双向承诺"], ["mine", "谁在等我"], ["theirs", "我在等谁"],
] as const;
const dueTabs = [
  ["all", "全部日期"], ["overdue", "逾期"], ["today", "今天到期"], ["tomorrow", "明天"],
  ["later", "以后"], ["unscheduled", "未定日期"],
] as const;

// Keep the original values even when a search hides the record being edited.
function useEditor<T extends object>(empty: T) {
  const [original, setOriginal] = useState(empty);
  const [draft, setDraft] = useState(empty);
  const dirty = (Object.keys(original) as Array<keyof T>).some(key => original[key] !== draft[key]);
  function reset(value = empty) {
    setOriginal(value);
    setDraft(value);
  }
  return { draft, setDraft, dirty, reset };
}

const CATEGORY_META: Record<MemoryCategory, { label: string; badge: string }> = {
  commitment: { label: "承诺 / 待办", badge: "high" },
  fact: { label: "项目 / 事实", badge: "neutral" },
  term: { label: "术语库", badge: "live" },
  project_rule: { label: "工程定位规则", badge: "live" },
  preference: { label: "个人偏好", badge: "live" },
  contact_note: { label: "人物备忘", badge: "standby" },
};

function SampleSource({ sample, aiTagText }: { sample: ReplySampleRecord; aiTagText?: string }) {
  if (sample.draftId || sample.aiDraft) {
    return isEditedReplySample(sample, aiTagText) ? <Badge tone="live">人工改写</Badge> : <Badge>副驾建议 · 仅记录</Badge>;
  }
  return <Badge tone="live">{sample.incomingText ? "日常聊天" : "主动发言"}</Badge>;
}

export function MemoryPage({
  config,
  refreshSignal,
  onReloadApp,
  onConfigSaved,
  onNavigate,
  onToast,
}: {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onReloadApp: () => Promise<void>;
  onConfigSaved: (saved: SafeAppConfig) => void;
  onNavigate: (target: string) => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>("memories");
  const [anchor, setAnchor] = useState(location.hash);
  const [pendingField, setPendingField] = useState("");

  const [todayOnly, setTodayOnly] = useState(false);
  const focusedMemory = /^#(?:task|item)-(\d+)$/.exec(anchor)?.[1];
  const lastJump = useRef("");
  useEffect(() => {
    const jump = () => {
      const hash = location.hash.slice(1);
      lastJump.current = "";
      setAnchor(location.hash);
      const [section, field] = hash.split("/");
      setSubTab(section === "contacts" || section === "samples" || section === "projects" || section === "habits" ? section : "memories");
      setPendingField(section === "samples" && field ? "memory-" + field : "");
      // Only an explicit workbench shortcut should override the user's filters.
      const commitment = hash.startsWith("task-") || /^commitments(?:-mine|-theirs)?$/.test(hash);
      const knowledgeCategory = hash === "terms" ? "term" : hash === "project-rules" ? "project_rule" : null;
      if (commitment || knowledgeCategory || hash.startsWith("item-") || hash === "today") {
        setDueBucket("all");
        setDirectionFilter(hash === "commitments-mine" ? "mine" : hash === "commitments-theirs" ? "theirs" : "all");
        setSearch("");
        setDebouncedSearch("");
        setCategoryFilter(commitment ? "commitment" : knowledgeCategory ?? "all");
        setStatusFilter(commitment || knowledgeCategory ? "open" : "all");
        setTodayOnly(hash === "today");
      }
      setShowAddMemory(hash === "add");
    };
    jump();
    window.addEventListener("hashchange", jump);
    return () => window.removeEventListener("hashchange", jump);
  }, []);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [helpedIds, setHelpedIds] = useState<number[]>([]);
  const [inactiveRuleIds, setInactiveRuleIds] = useState<number[]>([]);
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
  const projectEditor = useEditor({
    rootPath: "",
    name: "",
    aliases: "",
    boundChats: "",
    description: "",
  });
  const { draft: projectForm, setDraft: setProjectForm } = projectEditor;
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
  const [directionFilter, setDirectionFilter] = useState<Direction | "all">("all");
  const [dueBucket, setDueBucket] = useState<DueBucket | "all">("all");
  const tracking = categoryFilter === "commitment" && statusFilter === "open" && !todayOnly;
  const glossary = categoryFilter === "term";
  const rules = categoryFilter === "project_rule";
  const [commandText, setCommandText] = useState("");
  const [commandResult, setCommandResult] = useState<KnowledgeReply | null>(null);
  const [editingEntry, setEditingEntry] = useState<MemoryRecord | null>(null);
  const commandInput = useRef<HTMLTextAreaElement>(null);

  // New memory form
  const [showAddMemory, setShowAddMemory] = useState(false);
  const [newCategory, setNewCategory] = useState<MemoryCategory>("commitment");
  const globalEntry = newCategory === "term" || newCategory === "project_rule";
  const [newDirection, setNewDirection] = useState<Direction>("mine");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newContactName, setNewContactName] = useState("");
  const [newDueText, setNewDueText] = useState("");
  const [newImportance, setNewImportance] = useState<Urgency>("normal");
  const [newTags, setNewTags] = useState("");

  // Contact edit / add & distillation filters
  const [editingContactId, setEditingContactId] = useState<number | null>(null);
  const [contactFilter, setContactFilter] = useState<
    "all" | "pinned" | "distilled" | "group" | "p2p"
  >("all");
  const contactEditor = useEditor({
    contactName: "",
    chatType: "p2p" as CopilotChatType,
    relationship: "",
    tonePreference: "",
    notes: "",
  });
  const { draft: contactForm, setDraft: setContactForm } = contactEditor;

  function editContact(c: ContactProfileRecord, adopt = false) {
    if (busy === "save-contact") return;
    if (contactEditor.dirty && !window.confirm("替换尚未保存的联系人画像？")) return;
    const saved = {
      contactName: c.contactName, chatType: c.chatType, relationship: c.relationship,
      tonePreference: c.tonePreference, notes: c.notes,
    };
    setEditingContactId(c.id);
    contactEditor.reset(saved);
    if (adopt) {
      setContactForm({
        ...saved, relationship: c.relationship || c.autoRelationship,
        tonePreference: c.tonePreference || c.autoTonePreference, notes: c.notes || c.autoSummary,
      });
      onToast("已载入 AI 提炼内容，保存后将作为手工规则使用。", "ok");
    }
  }

  // Cold-start & periodic profile distillation state
  const [distillJob, setDistillJob] = useState<ProfileDistillJobView | null>(null);
  const [showColdStartModal, setShowColdStartModal] = useState(false);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [candidatesError, setCandidatesError] = useState("");
  const [candidates, setCandidates] = useState<ProfileDistillCandidateChat[]>([]);
  const [candidateTypeFilter, setCandidateTypeFilter] = useState<"all" | "group" | "p2p">("all");
  const [candidateQuery, setCandidateQuery] = useState("");
  const [candidateIncludeMuted, setCandidateIncludeMuted] = useState(true);
  const [selectedChatIds, setSelectedChatIds] = useState<Set<string>>(new Set());
  const [manualChatIdInput, setManualChatIdInput] = useState("");
  const [manualChatNameInput, setManualChatNameInput] = useState("");
  const [manualChatTypeInput, setManualChatTypeInput] = useState<CopilotChatType>("group");
  const [coldStartMode, setColdStartMode] = useState<ProfileDistillMode>("rebuild");
  const [coldStartLookbackDays, setColdStartLookbackDays] = useState<number>(30);
  const [coldStartPinSelected, setColdStartPinSelected] = useState(true);
  const [coldStartImportSamples, setColdStartImportSamples] = useState(true);
  const [coldStartEnableAuto, setColdStartEnableAuto] = useState(true);

  // Recall preview playground
  const [recallChatType, setRecallChatType] = useState<CopilotChatType>("p2p");
  const [recallChatName, setRecallChatName] = useState("");
  const [recallSender, setRecallSender] = useState("");
  const [recallText, setRecallText] = useState("");
  const [recallPreview, setRecallPreview] = useState<{
    promptBlock: string;
    projectAgentsContext?: string;
    agentsGuideProjects?: string[];
    usedSamples: number;
    usedMemories: number;
    contactProfile: ContactProfileRecord | null;
    speakerProfile: ContactProfileRecord | null;
    matchedProjects: ProjectMatchHit[];
  } | null>(null);

  // Keep only the fields this window edited. Background refreshes can then
  // show changes to other settings without overwriting the user's work.
  const isDeveloperMode = (config?.ui?.mode ?? "developer") === "developer";
  const [settingsDraft, setSettingsDraft] = useState<Partial<MemoryConfig>>({});
  const settingsDirty = Object.keys(settingsDraft).length > 0;
  function editSetting<K extends keyof MemoryConfig>(key: K, value: MemoryConfig[K]) {
    setSettingsDraft(previous => {
      const next = { ...previous, [key]: value };
      if (value === config?.memory[key]) delete next[key];
      return next;
    });
  }
  const {
    enabled: memEnabled = true, learnFromReplies = true, learnFromChat = false,
    autoExtractCommitments = true, injectIntoDrafts = true, injectIntoTasks = true,
    injectProjectsIntoDrafts = true, autoInvestigateOnDraft = true, morningBriefingEnabled = false,
    morningBriefingTime = "09:30", dailyRecapEnabled = false, dailyRecapTime = "18:30", autoDistillProfiles = false,
    profileDistillTime = "23:00", profileDistillIntervalDays = 5, profileDistillMaxChatsPerRun = 6,
    profileDistillMinNewMessages = 15, profileDistillImportReplySamples = true,
  } = { ...config?.memory, ...settingsDraft };

  useEffect(() => {
    if (!isDeveloperMode && subTab === "projects") {
      setSubTab("memories");
    }
  }, [isDeveloperMode, subTab]);

  const [debouncedSearch, setDebouncedSearch] = useState(search);

  useEffect(() => {
    if (!pendingField || !config || subTab !== "samples") return;
    focusSetting(pendingField);
    setPendingField("");
  }, [config, pendingField, subTab]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!anchor || lastJump.current === anchor) return;
    const el = document.getElementById(focusedMemory ? "task-" + focusedMemory : anchor.slice(1));
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    lastJump.current = anchor;
    if (anchor === "#add") el.querySelector("input")?.focus({ preventScroll: true });
  }, [anchor, subTab, memories, showAddMemory, glossary, rules]);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      try {
        if (subTab === "memories") {
          const [memRes, projRes] = await Promise.all([
            api.listMemories(
              {
                category: categoryFilter,
                direction: categoryFilter === "commitment" && directionFilter !== "all" ? directionFilter : undefined,
                dueBucket: tracking && dueBucket !== "all" ? dueBucket : undefined,
                status: statusFilter,
                focusId: focusedMemory ? Number(focusedMemory) : undefined,
                todayOnly,
                search: debouncedSearch,
                limit: 100,
              },
              { signal },
            ),
            api.listLocalProjects({ signal }),
          ]);
          if (signal?.aborted) return;
          setMemories(memRes.items);
          setHelpedIds(memRes.helpedIds ?? []);
          setInactiveRuleIds(memRes.inactiveRuleIds ?? []);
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
          const [contactRes, memStatsRes, jobStatusRes] = await Promise.all([
            api.listMemoryContacts(debouncedSearch, {
              signal,
              chatType:
                contactFilter === "group" || contactFilter === "p2p" ? contactFilter : "all",
              pinnedOnly: contactFilter === "pinned",
              distilledOnly: contactFilter === "distilled",
            }),
            api.listMemories({ limit: 1 }, { signal }),
            api.getProfileDistillStatus({ signal }).catch(() => null),
          ]);
          if (signal?.aborted) return;
          setContacts(contactRes.items);
          setStats(memStatsRes.stats);
          if (jobStatusRes?.job) setDistillJob(jobStatusRes.job);
        } else if (subTab === "samples") {
          const [sampleRes, memStatsRes] = await Promise.all([
            api.listMemorySamples(debouncedSearch, { signal }),
            api.listMemories({ limit: 1 }, { signal }),
          ]);
          if (signal?.aborted) return;
          setSamples(sampleRes.items);
          setStats(memStatsRes.stats);
        } else {
          const result = await api.listMemories({ limit: 1 }, { signal });
          if (!signal?.aborted) setStats(result.stats);
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
        onToast(err instanceof Error ? err.message : String(err), "err");
      }
    },
    [focusedMemory, todayOnly, categoryFilter, directionFilter, statusFilter, dueBucket, tracking, contactFilter, debouncedSearch, subTab, onToast],
  );

  // Poll active distillation job smoothly while running
  useEffect(() => {
    if (distillJob?.status !== "running") return;
    const timer = setInterval(() => {
      void api
        .getProfileDistillStatus()
        .then((res) => {
          if (res.job) {
            setDistillJob(res.job);
            if (res.job.status !== "running") {
              void loadData();
              void onReloadApp().catch(() => onToast("配置更新后读取失败，请重新加载。", "err"));
            }
          }
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [distillJob?.status, loadData, onReloadApp]);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadData(ctrl.signal);
    return () => ctrl.abort();
  }, [loadData, refreshSignal]);

  async function handleMemoryCommand(e: FormEvent) {
    e.preventDefault();
    if (busy || !commandText.trim()) return;
    setBusy("term");
    try {
      let result: KnowledgeReply;
      if (editingEntry) {
        const { item } = await api.updateMemory(editingEntry.id, {
          content: commandText.trim(), expectedUpdatedAt: editingEntry.updatedAt,
        });
        result = { status: "updated", message: "已更新「" + item.title + "」。", item };
      } else {
        result = (await api.runKnowledgeCommand(commandText)).knowledge;
      }
      setCommandResult(result);
      if (result.status === "error") return;
      setEditingEntry(null);
      setCommandText("");
      if (result.status !== "found") {
        if ((rules || glossary) && result.item && (result.item.category !== categoryFilter ||
            result.items?.some(m => m.category !== categoryFilter))) {
          setCategoryFilter("all");
          location.hash = "memories";
        }
        if (debouncedSearch || statusFilter !== "open") {
          setSearch("");
          setDebouncedSearch("");
          setStatusFilter("open");
        } else await loadData();
      }
    } catch (err) {
      setCommandResult({ status: "error", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleCreateMemory(e: FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) {
      onToast("请填写记忆或待办标题", "err");
      return;
    }
    setBusy("add-mem");
    try {
      const { item } = await api.createMemory({
        category: newCategory,
        direction: newCategory === "commitment" ? newDirection : undefined,
        title: newTitle.trim(),
        content: newContent.trim(),
        contactName: globalEntry ? "" : newContactName.trim(),
        dueText: globalEntry ? "" : newDueText.trim(),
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
      setNewDirection("mine");
      if (newCategory === "commitment") {
        onToast(newDirection === "theirs" ? "已记录对方的承诺" : "已记录我的待办", "ok");
        onNavigate("/memory#task-" + item.id);
        return;
      }
      if (globalEntry) {
        location.hash = newCategory === "term" ? "terms" : "project-rules";
        setCommandResult(null);
        setSearch("");
        setDebouncedSearch("");
        setStatusFilter("open");
      } else if (location.hash === "#add") location.hash = "memories";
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
      await api.updateMemory(id, { status, expectedUpdatedAt: memories.find(item => item.id === id)?.updatedAt });
      if (commandResult?.item?.id === id || commandResult?.items?.some(m => m.id === id)) setCommandResult(null);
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
      if (commandResult?.item?.id === id || commandResult?.items?.some(m => m.id === id)) setCommandResult(null);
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
      contactEditor.reset();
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
          ? `已导入 ${res.importedSamples} 条已发送记录，更新 ${res.updatedContacts} 个联系人画像`
          : "暂无可导入的已发送记录",
        "ok",
      );
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function markHelpful(item: MemoryRecord) {
    setBusy("helped-" + item.id);
    try {
      await api.markReminderHelpful(item.id, item.updatedAt);
      setHelpedIds(ids => [...ids, item.id]);
      onToast("已记录「差点忘了」，这项待办仍保留。", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadData();
    } finally {
      setBusy(null);
    }
  }

  async function updateCommitment(item: MemoryRecord, change: { dueText: string } | { direction: Direction } | { delivery: null }) {
    setBusy("mem-" + item.id);
    try {
      await api.updateMemory(item.id, { ...change, expectedUpdatedAt: item.updatedAt });
      const message = "delivery" in change ? "已忽略这条线索，继续等待交付" :
        "direction" in change ? (change.direction === "theirs" ? "已改为等待对方" : "已改为由我处理") :
        change.dueText ? "已更新到期日" : "已移除到期日";
      onToast(message, "ok");
      await loadData();
      return true;
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadData();
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function handlePreviewRecall(e: FormEvent) {
    e.preventDefault();
    setBusy("recall");
    try {
      const chatName =
        recallChatType === "group"
          ? recallChatName.trim() || recallSender.trim()
          : recallSender.trim() || recallChatName.trim();
      const res = await api.previewMemoryRecall({
        senderName: recallSender.trim(),
        chatName,
        chatType: recallChatType,
        messageText: recallText.trim(),
      });
      setRecallPreview({
        promptBlock: res.promptBlock,
        projectAgentsContext: res.projectAgentsContext,
        agentsGuideProjects: res.agentsGuideProjects ?? [],
        usedSamples: res.usedSamples,
        usedMemories: res.usedMemories,
        contactProfile: res.contactProfile,
        speakerProfile: res.speakerProfile,
        matchedProjects: res.matchedProjects ?? [],
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function loadColdStartCandidates(queryOverride?: string, includeMutedOverride?: boolean) {
    setCandidatesLoading(true);
    setCandidatesError("");
    try {
      const res = await api.listProfileDistillCandidates({
        types: ["p2p", "group"],
        query: (queryOverride ?? candidateQuery).trim() || undefined,
        includeMuted: includeMutedOverride ?? candidateIncludeMuted,
      });
      if (!res.ok) {
        setCandidatesError(res.error || "拉取飞书会话失败");
        return;
      }
      setCandidates(res.items);
    } catch (err) {
      setCandidatesError(err instanceof Error ? err.message : String(err));
    } finally {
      setCandidatesLoading(false);
    }
  }

  function handleOpenColdStartModal() {
    setShowColdStartModal(true);
    setSelectedChatIds(new Set());
    setColdStartMode("rebuild");
    setColdStartLookbackDays(30);
    setColdStartPinSelected(true);
    setColdStartImportSamples(config?.memory.profileDistillImportReplySamples ?? true);
    setColdStartEnableAuto(!(config?.memory.autoDistillProfiles ?? false));
    void loadColdStartCandidates("", true);
  }

  function handleToggleCandidate(chatId: string) {
    setSelectedChatIds((prev) => {
      const next = new Set(prev);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  }

  function handleAddManualCandidate() {
    const cid = manualChatIdInput.trim();
    if (!cid) {
      onToast("请填写飞书会话 chat_id（如 oc_xxx）", "err");
      return;
    }
    const name = manualChatNameInput.trim() || cid;
    setCandidates((prev) => {
      if (prev.some((c) => c.chatId === cid)) return prev;
      return [
        {
          chatId: cid,
          name,
          chatType: manualChatTypeInput,
          openId: "",
          external: false,
          isMuted: false,
          isIgnored: false,
          profileId: null,
          hasAutoProfile: false,
          pinnedForDistill: false,
          autoDistillEnabled: true,
          lastDistilledAt: "",
          sampleCount: 0,
        },
        ...prev,
      ];
    });
    setSelectedChatIds((prev) => new Set(prev).add(cid));
    setManualChatIdInput("");
    setManualChatNameInput("");
  }

  async function handleStartColdStartDistill() {
    const selected: ProfileDistillTargetInput[] = candidates
      .filter((c) => selectedChatIds.has(c.chatId))
      .map((c) => ({
        chatId: c.chatId,
        contactName: c.name,
        chatType: c.chatType,
        openId: c.openId,
      }));
    if (selected.length === 0) {
      onToast("请至少勾选一个要总结的群聊或单聊会话", "err");
      return;
    }
    setBusy("start-distill");
    try {
      const res = await api.startProfileDistill({
        targets: selected,
        mode: coldStartMode,
        lookbackDays: coldStartLookbackDays,
        pinSelected: coldStartPinSelected,
        importSamples: coldStartImportSamples,
        enableAutoDistill:
          !(config?.memory.autoDistillProfiles ?? false) &&
          coldStartPinSelected &&
          coldStartEnableAuto,
      });
      setDistillJob(res.job);
      setShowColdStartModal(false);
      onToast(`已启动画像总结任务（共 ${selected.length} 个会话）`, "ok");
      if (
        !(config?.memory.autoDistillProfiles ?? false) &&
        coldStartPinSelected &&
        coldStartEnableAuto
      ) {
        await onReloadApp();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDistillSingleContact(
    c: ContactProfileRecord,
    mode: ProfileDistillMode,
  ) {
    if (!c.chatId) {
      onToast("该画像未绑定飞书 chat_id，请通过「冷启动 / 指定会话总结」从飞书列表选择", "err");
      return;
    }
    setBusy(`distill-${c.id}`);
    try {
      const res = await api.startProfileDistill({
        targets: [
          {
            chatId: c.chatId,
            contactName: c.contactName,
            chatType: c.chatType,
            openId: c.openId,
          },
        ],
        mode,
        lookbackDays: mode === "rebuild" ? 30 : config?.memory.profileDistillLookbackDays ?? 14,
        pinSelected: c.pinnedForDistill,
        importSamples: config?.memory.profileDistillImportReplySamples ?? true,
      });
      setDistillJob(res.job);
      onToast(
        mode === "rebuild"
          ? `正在按近 30 天记录重建「${c.contactName}」画像...`
          : `正在增量更新「${c.contactName}」画像...`,
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRunScheduledDistillNow() {
    setBusy("scheduled-distill");
    try {
      const res = await api.runScheduledProfileDistillNow();
      if (res.job) setDistillJob(res.job);
      onToast(res.message, "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleCancelDistillJob() {
    setBusy("cancel-distill");
    try {
      const res = await api.cancelProfileDistill();
      if (res.job) setDistillJob(res.job);
      onToast(res.cancelled ? "正在中止画像提炼任务..." : "当前无运行中的提炼任务", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleQuickPatchContact(
    c: ContactProfileRecord,
    patch: Parameters<typeof api.updateMemoryContact>[1],
    toastMsg: string,
  ) {
    setBusy(`patch-contact-${c.id}`);
    try {
      await api.updateMemoryContact(c.id, patch);
      onToast(toastMsg, "ok");
      await loadData();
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
      projectEditor.reset();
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

  async function handleCopyPath(text: string, label = "路径") {
    try {
      await navigator.clipboard.writeText(text);
      onToast("已复制" + label + "到剪贴板", "ok");
    } catch {
      onToast(text, "ok");
    }
  }

  async function handleSaveMemorySettings(e: FormEvent) {
    e.preventDefault();
    if (!config || busy || !settingsDirty) return;
    setBusy("save-settings");
    try {
      const memory = { ...settingsDraft };
      if (memory.morningBriefingTime !== undefined) memory.morningBriefingTime = morningBriefingTime.trim() || "09:30";
      if (memory.dailyRecapTime !== undefined) memory.dailyRecapTime = dailyRecapTime.trim() || "18:30";
      if (memory.profileDistillTime !== undefined) memory.profileDistillTime = profileDistillTime.trim() || "23:00";
      if (memory.profileDistillIntervalDays !== undefined) memory.profileDistillIntervalDays = Math.max(1, Math.min(30, profileDistillIntervalDays || 5));
      if (memory.profileDistillMaxChatsPerRun !== undefined) memory.profileDistillMaxChatsPerRun = Math.max(1, Math.min(20, profileDistillMaxChatsPerRun || 6));
      if (memory.profileDistillMinNewMessages !== undefined) memory.profileDistillMinNewMessages = Math.max(3, Math.min(100, profileDistillMinNewMessages || 15));
      const saved = await api.updateConfig({ memory });
      onConfigSaved(saved);
      setSettingsDraft({});
      onToast("数字记忆配置已保存", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4 [overflow-wrap:anywhere]" data-dirty={settingsDirty || contactEditor.dirty || projectEditor.dirty || Boolean(commandText || newTitle || newContent || newContactName || newDueText || newTags)}>
      {/* Header */}
      <div className="desk-head">
        <div>
          <h1>数字记忆</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            管理待办、联系人、术语、项目事实、个人偏好和工程定位规则。
          </p>
        </div>
        <div className="memory-actions flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              if (!showAddMemory && !newTitle && !newContent && !newContactName && !newDueText && !newTags) {
                if (glossary) setNewCategory("term");
                if (rules) setNewCategory("project_rule");
                if (categoryFilter === "commitment") {
                  setNewCategory("commitment");
                  setNewDirection(directionFilter === "theirs" ? "theirs" : "mine");
                }
              }
              if (location.hash === "#add") location.hash = "memories";
              else setShowAddMemory(v => !v);
            }}
            className="desk-action"
            aria-expanded={showAddMemory}
          >
            <Plus className="h-4 w-4" />
            新建记忆或待办
          </button>
          <MorningPreview onToast={onToast} config={config} />
          <RecapPreview onToast={onToast} config={config} />
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void loadData()}
            className="icon-button line"
            aria-label="刷新数字记忆"
            title="刷新数字记忆"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      <dl className="surface memory-summary">
        <div>
          <dt>待办与承诺</dt>
          <dd>{stats?.openCommitments ?? 0}<small>已完成 {stats?.doneCommitments ?? 0}</small></dd>
        </div>
        <div>
          <dt>个人记忆</dt>
          <dd>{stats?.totalMemories ?? 0}<small>今日 +{stats?.todayMemories ?? 0}</small></dd>
        </div>
        <div>
          <dt>已保存的回复样本</dt>
          <dd>{stats?.totalSamples ?? 0}<small>今日 +{stats?.todaySamples ?? 0}</small></dd>
        </div>
        <div>
          <dt>联系人画像</dt>
          <dd>{stats?.totalContacts ?? 0}{isDeveloperMode && <small>本地工程 {stats?.totalProjects ?? projects.length}</small>}</dd>
        </div>
      </dl>

      {/* Quick Add Memory Drawer */}
      {showAddMemory && (
        <form
          id="add"
          onSubmit={handleCreateMemory}
          inert={busy === "add-mem"}
          className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-5 dark:border-indigo-500/30 dark:bg-indigo-500/10"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-indigo-800 dark:text-indigo-200">
              新增个人记忆 / 待办承诺
            </h2>
            <button
              type="button"
              onClick={() => { setShowAddMemory(false); if (location.hash === "#add") location.hash = "memories"; }}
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
                <option value="term">术语库（跨会话）</option>
                <option value="project_rule">工程定位规则</option>
                <option value="preference">个人沟通偏好（全局生效）</option>
                <option value="contact_note">人物备忘</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="mb-1 block text-xs font-medium" htmlFor="memory-add-title">{newCategory === "term" ? "术语名（必填）" : newCategory === "project_rule" ? "关键词（多个用「、」分隔）" : "标题（必填）"}</label>
              <input
                id="memory-add-title"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={newCategory === "term" ? "例如 星桥" : newCategory === "project_rule" ? "例如 客户端、UE" : newCategory === "commitment"
                  ? newDirection === "theirs" ? "例如 等小王发来测试包" : "例如 明早 10 点前发评审意见给小王"
                  : "例如 回复同事时保持简短"}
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
          <div className={`grid gap-3 ${newCategory === "commitment" ? "sm:grid-cols-2 lg:grid-cols-4" : "md:grid-cols-3"}`}>
            {newCategory === "commitment" && <label className="text-xs font-medium">
              承诺方向
              <select value={newDirection} onChange={e => setNewDirection(e.target.value as Direction)}
                className="mt-1 block w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-normal dark:border-zinc-700 dark:bg-zinc-950">
                <option value="mine">我来办</option>
                <option value="theirs">等对方</option>
              </select>
            </label>}
            {!globalEntry && <div>
              <label htmlFor="memory-add-contact" className="mb-1 block text-xs font-medium">关联联系人 / 群（可选）</label>
              <input
                id="memory-add-contact"
                value={newContactName}
                onChange={(e) => setNewContactName(e.target.value)}
                placeholder={newCategory === "commitment" ? "例如 小王" : "留空表示全局生效"}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>}
            {!globalEntry && <div>
              <label htmlFor="memory-add-due" className="mb-1 block text-xs font-medium">截止时间（可选）</label>
              <input
                id="memory-add-due"
                value={newDueText}
                onChange={(e) => setNewDueText(e.target.value)}
                placeholder="如：明早 10 点前 / 本周五"
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>}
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
            <label className="mb-1 block text-xs font-medium" htmlFor="memory-add-details">{newCategory === "term" ? "术语解释（必填）" : newCategory === "project_rule" ? "工程名或工程内目录（必填）" : "补充详情（可选）"}</label>
            <textarea
              id="memory-add-details"
              rows={2}
              required={globalEntry}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              placeholder={newCategory === "term" ? "写下含义和常用入口，请勿保存密钥或密码。" : newCategory === "project_rule" ? "例如 Client 或 Client/DataSrc" : "记录背景上下文或具体要点..."}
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="数字记忆分区" className="grid w-full grid-cols-2 gap-x-3 border-b border-zinc-200 sm:flex sm:w-auto sm:flex-wrap sm:gap-x-5 dark:border-zinc-800">
          {(
            [
              { id: "memories", label: "待办与记忆", icon: BookMarked },
              ...(isDeveloperMode
                ? [{ id: "projects" as const, label: "本地工程", icon: FolderGit2 }]
                : []),
              { id: "contacts", label: "联系人画像", icon: Users },
              { id: "habits", label: "个人习惯", icon: Fingerprint },
              { id: "samples", label: "回复样本与策略", icon: MessageSquareQuote },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={subTab === id}
              onClick={() => { location.hash = id; }}
              className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-0.5 py-2.5 text-sm font-medium ${
                subTab === id
                  ? "border-blue-600 text-blue-600 dark:text-blue-400"
                  : "border-transparent text-zinc-600 hover:text-blue-600 dark:text-zinc-400"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
              {((id === "projects" && projectEditor.dirty) || (id === "contacts" && contactEditor.dirty) || (id === "samples" && settingsDirty)) &&
                <span aria-label="未保存" title="未保存" className="size-2 rounded-full bg-amber-500" />}
            </button>
          ))}
        </nav>

        {subTab !== "habits" && <div className="relative min-w-[min(240px,100%)] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索记忆、联系人或标签"
            type="search"
            aria-label="搜索记忆、联系人或标签"
            className="w-full rounded-lg border border-zinc-200 bg-white py-2 pr-3 pl-8 text-sm outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900"
          />
        </div>}
      </div>

      {subTab === "habits" && <ReplyHabits config={config} refreshSignal={refreshSignal}
        onConfigSaved={onConfigSaved} onToast={onToast} />}

      {/* SubTab 1: Memories & Commitments */}
      {subTab === "memories" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="group" aria-label="分类" className="memory-categories flex flex-wrap items-center gap-1.5">
              <span className="muted">分类</span>
              {(["all", "commitment", "fact", "term", "project_rule", "preference", "contact_note"] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => {
                    if (cat === "term") location.hash = "terms";
                    else if (cat === "project_rule") location.hash = "project-rules";
                    else if (["#terms", "#project-rules"].includes(location.hash)) location.hash = "memories";
                    setCategoryFilter(cat);
                    setDirectionFilter("all");
                    setDueBucket("all");
                  }}
                  aria-label={cat === "all" ? "全部分类" : CATEGORY_META[cat].label}
                  aria-pressed={categoryFilter === cat}
                  className={`rounded-full px-3 py-1 text-xs font-medium ${
                    categoryFilter === cat
                      ? "bg-blue-600 text-white"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                  }`}
                >
                  <span className="hidden sm:inline">{cat === "all" ? "全部分类" : CATEGORY_META[cat].label}</span>
                  <span className="sm:hidden">{{all: "全部", commitment: "待办", fact: "项目", term: "术语库", project_rule: "定位规则", preference: "偏好", contact_note: "人物"}[cat]}</span>
                </button>
              ))}
            </div>
            <div role="group" aria-label="状态" className="flex flex-wrap items-center gap-1.5">
              <span className="muted">状态</span>
              {(
                [
                  { id: "open", label: glossary || rules ? "使用中" : "进行中" },
                  { id: "done", label: "已完成" },
                  { id: "archived", label: "已归档" },
                  { id: "all", label: "全部状态" },
                ] as const
              ).filter(st => !(glossary || rules) || st.id !== "done").map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => { setStatusFilter(st.id); setDueBucket("all"); }}
                  aria-pressed={statusFilter === st.id}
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

          {(glossary || rules || (categoryFilter === "all" && !focusedMemory && !todayOnly)) && (
            <form id={rules ? "project-rules" : glossary ? "terms" : "remember"} onSubmit={handleMemoryCommand} className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <label htmlFor="term-instruction" className="inline-flex items-center gap-2 text-sm font-semibold">
                  <BookOpenText className="size-4 text-indigo-600 dark:text-indigo-300" />
                  {editingEntry ? "编辑「" + editingEntry.title + "」的" + (editingEntry.category === "project_rule" ? "目标" : "解释")
                    : rules ? "添加工程定位规则" : glossary ? "用一句话管理术语" : "用一句话添加记忆"}
                </label>
                {!editingEntry && <span className="text-xs text-zinc-600 dark:text-zinc-400">
                  {rules ? "命中关键词时优先查找已启用的工程或目录。归档可暂停规则。"
                    : glossary ? "提到术语时可跨会话引用。请勿保存密钥或密码。"
                    : "自动区分术语、项目事实、个人偏好和工程定位规则。请勿保存密钥或密码。"}
                </span>}
              </div>
              <div className="flex items-end gap-2 rounded-xl border border-zinc-300 bg-white p-2 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-zinc-700 dark:bg-zinc-900">
                <textarea id="term-instruction" ref={commandInput} value={commandText}
                  rows={editingEntry ? 3 : 2} readOnly={busy === "term"}
                  className="min-w-0 flex-1 resize-y bg-transparent px-1.5 py-1 text-sm leading-relaxed outline-none"
                  placeholder={editingEntry ? editingEntry.category === "project_rule" ? "例如 Client 或 Client/DataSrc" : "输入完整解释和常用链接"
                    : glossary ? "星桥指的是团队发布平台，入口是 https://example.com" : "记住：客户端及 UE 相关问题优先定位 Client 工程。策划配置表问题优先查 Client/DataSrc"}
                  onChange={e => { setCommandText(e.target.value); setCommandResult(null); }}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey)) e.currentTarget.form?.requestSubmit();
                  }} />
                <button type="submit" disabled={busy !== null || !commandText.trim()} className="desk-action shrink-0">
                  {busy === "term" ? "处理中…" : editingEntry ? "保存" : "执行"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                {editingEntry ? <button type="button" disabled={!!busy} className="text-blue-600 dark:text-blue-400"
                  onClick={() => { setEditingEntry(null); setCommandResult(null); setCommandText(""); }}>取消编辑</button>
                  : <>
                    <span className="muted">试试这些写法</span>
                    {(glossary ? ["记住：星桥 是团队发布平台", "查询：星桥 是什么", "更新：星桥 的地址改成 https://example.com", "忘记：星桥"]
                      : rules ? ["记住：客户端及 UE 问题优先定位 Client 工程", "记住：策划配置表问题优先查 Client/DataSrc"]
                      : ["记住：星桥 是团队发布平台", "记住：项目使用 UE5", "记住：我喜欢先说结论", "记住：配置表问题优先查 Client/DataSrc"]).map(text => (
                      <button type="button" key={text} disabled={!!busy || Boolean(commandText.trim())}
                        onClick={() => { setCommandText(text); setCommandResult(null); commandInput.current?.focus(); }}
                        className="text-blue-700 hover:underline disabled:text-zinc-500 dark:text-blue-300 dark:disabled:text-zinc-400">
                        {text}
                      </button>
                    ))}
                  </>}
              </div>
              {commandResult && <p role="status" className={`whitespace-pre-wrap border-l-2 pl-3 text-sm leading-relaxed ${commandResult.status === "error" ? "border-amber-500" : "border-emerald-500"}`}>
                  {commandResult.item && !commandResult.items && ["created", "updated", "unchanged"].includes(commandResult.status)
                    ? commandResult.message.split("\n")[0] : commandResult.message}
              </p>}
            </form>
          )}
          {categoryFilter === "commitment" && <div id="commitments" className="flex flex-wrap items-center justify-between gap-2">
            <div role="group" aria-label="承诺方向" className="flex flex-wrap items-center gap-1 rounded-xl bg-zinc-100 p-1 dark:bg-zinc-800">
              {directionTabs.map(([key, name]) => <button key={key} id={key === "all" ? undefined : "commitments-" + key}
                aria-pressed={directionFilter === key} onClick={() => setDirectionFilter(key)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${directionFilter === key
                  ? "bg-white text-indigo-700 shadow-xs dark:bg-zinc-700 dark:text-indigo-200"
                  : "text-zinc-600 hover:text-indigo-700 dark:text-zinc-300 dark:hover:text-indigo-300"}`}>{name}</button>)}
            </div>
            {tracking && <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="承诺追踪">
              {dueTabs.map(([key, name]) => <button key={key} aria-pressed={dueBucket === key} onClick={() => setDueBucket(key)}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium ${dueBucket === key
                  ? "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300"
                  : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"}`}>{name}</button>)}
            </div>}
          </div>}
          {todayOnly && <div className="flex items-center gap-3 text-sm">
            仅看今日新增
            <button className="text-blue-600 underline" onClick={() => {
              setTodayOnly(false);
              if (location.hash === "#today") location.hash = "memories";
            }}>不限日期</button>
          </div>}
          {memories.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-12 text-center text-xs text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
              {glossary ? (search || statusFilter === "archived" ? "没有符合条件的术语。" : "还没有术语。在上方输入术语和含义，或点「新建记忆或待办」填写。")
                : rules ? "暂无符合条件的工程定位规则。"
                : tracking ? "这个日期范围内没有待跟进的承诺。" : "当前筛选下暂无记忆条目。可以点「新建记忆或待办」记录个人偏好或待办。"}
            </div>
          ) : (
            <div className="surface divide-y divide-zinc-200 overflow-hidden dark:divide-zinc-700">
              {memories.map((m) => (
                <div
                  key={m.id}
                  id={"task-" + m.id}
                  className={`px-4 py-3.5 ${focusedMemory === String(m.id) ? "bg-blue-50 dark:bg-blue-500/10" : ""}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-[1_1_24rem] space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {m.category === "commitment" && m.status === "open" ? (
                          <select aria-label={"更改承诺方向 · " + m.title} title="更改承诺方向"
                            disabled={busy !== null} value={m.direction ?? "mine"}
                            onChange={e => {
                              const direction = e.target.value as Direction;
                              if (m.delivery && !window.confirm("改为由我处理将移除交付线索，确认更改吗？")) return;
                              void updateCommitment(m, { direction });
                            }}
                            className={`cursor-pointer rounded-lg px-2 py-1 text-xs font-medium ${m.direction === "theirs"
                              ? "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                              : "bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200"}`}>
                            <option value="mine">我来办</option>
                            <option value="theirs">等对方</option>
                          </select>
                        ) : <Badge tone={CATEGORY_META[m.category].badge}>
                          {m.category === "commitment" ? m.direction === "theirs" ? "等对方" : "我来办" : CATEGORY_META[m.category].label}
                        </Badge>}
                        {m.importance === "high" && <Badge tone="high">高优</Badge>}
                        {m.contactName && <Badge tone="neutral">{m.contactName}</Badge>}
                        {m.dueText && (m.category !== "commitment" || m.status !== "open") && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                            <Clock className="h-3 w-3" />
                            {m.dueText}
                          </span>
                        )}
                        {m.status === "done" && <Badge tone="forwarded">已完成</Badge>}
                        {m.status === "archived" && <Badge tone="filtered">已归档</Badge>}
                        {inactiveRuleIds.includes(m.id) && <Badge tone="high">待生效 · 请检查数字记忆开关、工程名称和目录</Badge>}
                      </div>
                      <div
                        className={`text-[15px] font-semibold ${
                          m.status === "done" ? "text-zinc-400 line-through" : ""
                        }`}
                      >
                        {m.category === "project_rule" ? m.title + " → " + m.content : m.title}
                      </div>
                      {m.content && m.category !== "project_rule" && m.content !== m.title && !(m.sourceType === "copilot_incoming" && m.content.startsWith("原消息：")
                        && m.title.endsWith(m.content.slice("原消息：".length))) && (
                        <p className="whitespace-pre-wrap text-sm text-zinc-600 dark:text-zinc-300">
                          {m.content}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-zinc-400">
                        <span>
                          #{m.id} ·{" "}
                          {m.sourceType === "copilot_sent"
                            ? "自动提取自已发送回复"
                            : m.sourceType === "copilot_incoming"
                              ? "自动提取自来信"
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
                      {m.category === "commitment" && m.status === "open" && (
                        <CommitmentDate key={m.direction} item={m} domain={config?.feishu.domain}
                          helped={helpedIds.includes(m.id)} onHelped={() => void markHelpful(m)}
                          disabled={busy !== null} onChange={value => updateCommitment(m, { dueText: value })}
                          onDismissDelivery={() => void updateCommitment(m, { delivery: null })}
                          onManage={() => onNavigate("/matters#commitment-" + m.id)}
                          onToast={onToast} />
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {m.category === "term" && (
                        <button type="button" aria-label="复制术语解释" title="复制术语解释"
                          onClick={() => void handleCopyPath(m.content, "解释")}
                          className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800">
                          <Copy className="size-3.5" />
                        </button>
                      )}
                      {(m.category === "term" || m.category === "project_rule") && m.status === "open" ? (
                        <button type="button" disabled={!!busy || !!commandText}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                          onClick={() => {
                            setCommandResult(null);
                            setEditingEntry(m);
                            setCommandText(m.content);
                            location.hash = m.category === "project_rule" ? "project-rules" : "terms";
                            requestAnimationFrame(() => commandInput.current?.focus());
                          }}>
                          <Pencil className="size-3.5" />编辑
                        </button>
                      ) : m.category !== "term" && m.category !== "project_rule" && m.status !== "done" ? (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleUpdateMemoryStatus(m.id, "done")}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          {m.direction === "theirs" && m.delivery && m.status === "open" ? "验收完成" : "完成"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleUpdateMemoryStatus(m.id, "open")}
                          className="rounded-lg border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          {m.category === "term" || m.category === "project_rule" ? "恢复" : "重开"}
                        </button>
                      )}
                      {m.status !== "archived" && (
                        <button
                          type="button"
                          disabled={busy !== null || editingEntry?.id === m.id}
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
                        disabled={busy !== null || editingEntry?.id === m.id}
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
                id="projects"
                onSubmit={handleSaveProject}
                inert={busy === "save-project"}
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
                        projectEditor.reset();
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
                            if (busy === "save-project") return;
                            if (projectEditor.dirty && !window.confirm("替换尚未保存的工程信息？")) return;
                            setEditingProjectId(p.id);
                            projectEditor.reset({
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
        <div className="space-y-4">
          {/* Cold-start & Periodic Distillation Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-4 dark:border-indigo-500/30 dark:bg-indigo-500/10">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-indigo-950 dark:text-indigo-100">
                <Wand2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <span>联系人与常用群画像智能提炼</span>
                {config?.memory.autoDistillProfiles ? (
                  <Badge tone="live">
                    已开启定期保鲜（每 {config.memory.profileDistillIntervalDays} 天 ·{" "}
                    {config.memory.profileDistillTime}）
                  </Badge>
                ) : (
                  <Badge tone="neutral">定期保鲜未开启</Badge>
                )}
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-300">
                可主动指定已有的飞书群聊与私聊回溯历史记录冷启动建档；手工设定永不被 AI 覆盖，群聊起草自动注入「群画像 + 发言人画像」。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy !== null || distillJob?.status === "running"}
                onClick={handleOpenColdStartModal}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                冷启动 / 指定会话总结画像
              </button>
              <button
                type="button"
                disabled={busy !== null || distillJob?.status === "running"}
                onClick={() => void handleRunScheduledDistillNow()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-3 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-zinc-900 dark:text-indigo-300 dark:hover:bg-indigo-500/20"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {busy === "scheduled-distill" ? "检查中..." : "立即增量更新常用画像"}
              </button>
            </div>
          </div>

          {/* Live / Recent Distillation Job Progress Banner */}
          {distillJob && (
            <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge
                    tone={
                      distillJob.status === "running"
                        ? "standby"
                        : distillJob.status === "completed"
                          ? "live"
                          : distillJob.status === "failed"
                            ? "high"
                            : "neutral"
                    }
                  >
                    {distillJob.status === "running"
                      ? "提炼进行中"
                      : distillJob.status === "completed"
                        ? "提炼已完成"
                        : distillJob.status === "cancelled"
                          ? "已中止"
                          : "提炼失败"}
                  </Badge>
                  <span className="font-medium text-zinc-800 dark:text-zinc-100">
                    {distillJob.message}
                  </span>
                  <span className="text-zinc-400">
                    （{distillJob.completed}/{distillJob.total} · 近 {distillJob.lookbackDays} 天 ·{" "}
                    {distillJob.mode === "rebuild" ? "重建模式" : "增量模式"}）
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {distillJob.status === "running" ? (
                    <button
                      type="button"
                      disabled={busy === "cancel-distill"}
                      onClick={() => void handleCancelDistillJob()}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300"
                    >
                      <Square className="h-3 w-3" />
                      停止任务
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setDistillJob(null)}
                      className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                      title="收起进度面板"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                <div
                  className={`h-full transition-all duration-300 ${
                    distillJob.status === "failed"
                      ? "bg-rose-500"
                      : distillJob.status === "running"
                        ? "bg-indigo-500"
                        : "bg-emerald-500"
                  }`}
                  style={{
                    width: `${
                      distillJob.total > 0
                        ? Math.max(4, Math.round((distillJob.completed / distillJob.total) * 100))
                        : 100
                    }%`,
                  }}
                />
              </div>
              {distillJob.items.length > 0 && (
                <div className="max-h-40 space-y-1 overflow-auto pt-1 text-[11px]">
                  {distillJob.items.map((it) => (
                    <div
                      key={it.chatId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-zinc-50 px-2.5 py-1.5 dark:bg-zinc-950"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium">{it.contactName}</span>
                        <span className="text-zinc-400">
                          [{it.chatType === "group" ? "群聊" : "单聊"}]
                        </span>
                        {it.validMessages > 0 && (
                          <span className="text-zinc-400">{it.validMessages} 条有效消息</span>
                        )}
                        {it.importedSamples > 0 && (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            +{it.importedSamples} 样本
                          </span>
                        )}
                      </div>
                      <div className="text-right">
                        {it.status === "done" && (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            ✓ {it.summaryPreview || "已完成"}
                          </span>
                        )}
                        {it.status === "skipped" && (
                          <span className="text-zinc-500">跳过：{it.reason || "信息不足"}</span>
                        )}
                        {it.status === "failed" && (
                          <span className="text-rose-600 dark:text-rose-400">
                            失败：{it.error || "未知错误"}
                          </span>
                        )}
                        {(it.status === "fetching" || it.status === "distilling") && (
                          <span className="text-indigo-600 dark:text-indigo-400">
                            {it.status === "fetching" ? "拉取历史记录..." : "AI 提炼画像中..."}
                          </span>
                        )}
                        {it.status === "pending" && <span className="text-zinc-400">排队中</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Filter Pills */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {(
              [
                ["all", "全部画像"],
                ["pinned", "常用钉选"],
                ["distilled", "已提炼 AI 画像"],
                ["group", "群聊"],
                ["p2p", "单聊联系人"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setContactFilter(key)}
                className={`rounded-full px-3 py-1 font-medium transition ${
                  contactFilter === key
                    ? "bg-indigo-600 text-white"
                    : "border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                }`}
              >
                {label}
              </button>
            ))}
            <span className="ml-auto text-[11px] text-zinc-400">
              已提炼 {stats?.distilledContacts ?? 0} 个 · 常用钉选 {stats?.pinnedContacts ?? 0} 个
            </span>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <form
              onSubmit={handleSaveContact}
              inert={busy === "save-contact"}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">
                  {editingContactId ? "编辑手工画像（优先于 AI）" : "新增联系人 / 群手工画像"}
                </h2>
                {editingContactId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingContactId(null);
                      contactEditor.reset();
                    }}
                    className="text-xs text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                  >
                    取消编辑
                  </button>
                )}
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                手工填写的称呼、语气与备注永远具有最高优先级，不会被定期 AI 提炼覆盖。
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
                  <label className="mb-1 block text-xs font-medium">关系 / 群定位</label>
                  <input
                    value={contactForm.relationship}
                    onChange={(e) =>
                      setContactForm((p) => ({ ...p, relationship: e.target.value }))
                    }
                    placeholder="直属主管 / 核心研发群"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">偏好语气与措辞要求</label>
                <input
                  value={contactForm.tonePreference}
                  onChange={(e) =>
                    setContactForm((p) => ({ ...p, tonePreference: e.target.value }))
                  }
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
                {editingContactId ? "保存手工画像修改" : "保存手工联系人画像"}
              </button>
            </form>

            <div className="space-y-3 lg:col-span-2">
              {contacts.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-12 text-center text-xs text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900">
                  暂无符合条件的联系人/群画像。点击上方「冷启动 / 指定会话总结画像」直接从现有飞书记录建档，或在左侧手工添加。
                </div>
              ) : (
                contacts.map((c) => {
                  const hasAuto = Boolean(
                    c.autoRelationship ||
                      c.autoTonePreference ||
                      c.autoSummary ||
                      c.profileMeta.topics.length > 0 ||
                      (c.profileMeta.keyMembers?.length ?? 0) > 0 ||
                      c.profileMeta.replyPolicyHint,
                  );
                  const hasManual = Boolean(c.relationship || c.tonePreference || c.notes);
                  return (
                    <div
                      key={c.id}
                      className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold">{c.contactName}</span>
                          <Badge tone="neutral">{c.chatType === "group" ? "群聊" : "单聊"}</Badge>
                          {c.pinnedForDistill && <Badge tone="standby">常用钉选</Badge>}
                          {hasAuto && (
                            <Badge tone="live">
                              AI 画像{c.distillVersion > 0 ? ` v${c.distillVersion}` : ""}
                            </Badge>
                          )}
                          {c.relationship && <Badge tone="standby">手工:{c.relationship}</Badge>}
                          <Badge tone="neutral">{c.sampleCount} 条样本</Badge>
                          {!c.autoDistillEnabled && <Badge tone="neutral">已暂停自动更新</Badge>}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() =>
                              void handleQuickPatchContact(
                                c,
                                { pinnedForDistill: !c.pinnedForDistill },
                                c.pinnedForDistill
                                  ? `已取消「${c.contactName}」常用钉选`
                                  : `已将「${c.contactName}」钉选为常用会话`,
                              )
                            }
                            title={c.pinnedForDistill ? "取消常用钉选" : "钉选为常用（优先定期保鲜）"}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] ${
                              c.pinnedForDistill
                                ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300"
                                : "border-zinc-200 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                            }`}
                          >
                            <Pin className="h-3 w-3" />
                            {c.pinnedForDistill ? "已钉选" : "钉选"}
                          </button>
                          {c.chatId && (
                            <>
                              <button
                                type="button"
                                disabled={busy !== null || distillJob?.status === "running"}
                                onClick={() =>
                                  void handleDistillSingleContact(
                                    c,
                                    hasAuto ? "incremental" : "rebuild",
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300"
                              >
                                <Sparkles className="h-3 w-3" />
                                {hasAuto ? "增量刷新" : "30天总结"}
                              </button>
                              {hasAuto && (
                                <button
                                  type="button"
                                  disabled={busy !== null || distillJob?.status === "running"}
                                  onClick={() => void handleDistillSingleContact(c, "rebuild")}
                                  className="rounded-lg border border-zinc-200 px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                                >
                                  重建
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busy !== null}
                                title="同时控制此会话的定期画像提炼和日常聊天采样"
                                onClick={() =>
                                  void handleQuickPatchContact(
                                    c,
                                    { autoDistillEnabled: !c.autoDistillEnabled },
                                    c.autoDistillEnabled
                                      ? `已暂停「${c.contactName}」的定期提炼和日常聊天采样`
                                      : `「${c.contactName}」已恢复使用定期提炼和日常聊天采样设置`,
                                  )
                                }
                                className="rounded-lg border border-zinc-200 px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                              >
                                {c.autoDistillEnabled ? "暂停自动更新" : "恢复自动更新"}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => editContact(c)}
                            className="rounded-lg border border-zinc-200 px-2 py-1 text-[11px] hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                          >
                            编辑手工
                          </button>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() =>
                              setDeleteConfirm({ type: "contact", id: c.id, label: c.contactName })
                            }
                            title="删除联系人画像"
                            aria-label="删除联系人画像"
                            className="rounded-lg border border-zinc-200 p-1 text-zinc-400 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Manual Layer */}
                      {hasManual && (
                        <div className="space-y-1 rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-950/60">
                          <div className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
                            手工设定（最高优先级）
                          </div>
                          {c.tonePreference && (
                            <div>
                              <span className="font-medium text-indigo-600 dark:text-indigo-400">
                                语气偏好：
                              </span>
                              <span>{c.tonePreference}</span>
                            </div>
                          )}
                          {c.notes && (
                            <div className="text-zinc-600 dark:text-zinc-300">备注：{c.notes}</div>
                          )}
                        </div>
                      )}

                      {/* AI Distilled Layer */}
                      {hasAuto ? (
                        <div className="space-y-1.5 rounded-lg border border-indigo-100 bg-indigo-50/40 p-3 text-xs dark:border-indigo-500/20 dark:bg-indigo-500/10">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                              AI 自动提炼画像
                              {c.lastDistilledAt
                                ? ` · 更新于 ${new Date(c.lastDistilledAt).toLocaleString("zh-CN", { hour12: false })}`
                                : ""}
                              {c.distillMessageCount > 0 ? ` · ${c.distillMessageCount} 条有效消息` : ""}
                            </span>
                            <div className="flex items-center gap-2 text-[11px]">
                              <button
                                type="button"
                                onClick={() => editContact(c, true)}
                                className="text-indigo-600 hover:underline dark:text-indigo-400"
                              >
                                采纳到手工
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() =>
                                  void handleQuickPatchContact(
                                    c,
                                    { clearAutoProfile: true },
                                    `已清空「${c.contactName}」的 AI 提炼画像`,
                                  )
                                }
                                className="text-rose-500 hover:underline dark:text-rose-400"
                              >
                                清空 AI 画像
                              </button>
                            </div>
                          </div>

                          {(c.autoRelationship || c.profileMeta.myRoleInGroup) && (
                            <div>
                              <span className="font-medium text-zinc-700 dark:text-zinc-200">
                                {c.chatType === "group" ? "群定位：" : "角色关系："}
                              </span>
                              <span>{c.autoRelationship || c.profileMeta.groupRole}</span>
                              {c.profileMeta.myRoleInGroup && (
                                <span className="ml-2 text-zinc-500 dark:text-zinc-400">
                                  · 我的职责：{c.profileMeta.myRoleInGroup}
                                </span>
                              )}
                            </div>
                          )}
                          {c.autoTonePreference && (
                            <div>
                              <span className="font-medium text-zinc-700 dark:text-zinc-200">
                                提炼语气：
                              </span>
                              <span>{c.autoTonePreference}</span>
                              {c.profileMeta.addressingStyle && (
                                <span className="ml-2 text-zinc-500 dark:text-zinc-400">
                                  （称呼：{c.profileMeta.addressingStyle}）
                                </span>
                              )}
                            </div>
                          )}
                          {c.profileMeta.replyPolicyHint && (
                            <div>
                              <span className="font-medium text-zinc-700 dark:text-zinc-200">
                                群内参与策略：
                              </span>
                              <span>{c.profileMeta.replyPolicyHint}</span>
                            </div>
                          )}
                          {c.autoSummary && (
                            <div className="text-zinc-600 dark:text-zinc-300">
                              <span className="font-medium text-zinc-700 dark:text-zinc-200">
                                长期背景：
                              </span>
                              {c.autoSummary}
                            </div>
                          )}
                          {c.profileMeta.keyMembers && c.profileMeta.keyMembers.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              <span className="text-[11px] font-medium text-zinc-500">核心成员：</span>
                              {c.profileMeta.keyMembers.map((m) => (
                                <span
                                  key={`${m.name}-${m.role}`}
                                  className="rounded bg-white px-2 py-0.5 text-[11px] text-zinc-700 shadow-2xs dark:bg-zinc-900 dark:text-zinc-200"
                                >
                                  {m.name} · {m.role}
                                </span>
                              ))}
                            </div>
                          )}
                          {(c.profileMeta.topics.length > 0 ||
                            c.profileMeta.jargon.length > 0 ||
                            c.profileMeta.suggestedProjects.length > 0) && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {c.profileMeta.suggestedProjects.map((proj) => (
                                <span
                                  key={`proj-${proj}`}
                                  className="rounded-full bg-emerald-100/80 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300"
                                >
                                  工程:{proj}
                                </span>
                              ))}
                              {c.profileMeta.topics.map((t) => (
                                <span
                                  key={`topic-${t}`}
                                  className="rounded-full bg-indigo-100/80 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300"
                                >
                                  #{t}
                                </span>
                              ))}
                              {c.profileMeta.jargon.map((j) => (
                                <span
                                  key={`jargon-${j}`}
                                  className="rounded-full bg-zinc-200/80 px-2 py-0.5 text-[10px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                                >
                                  {j}
                                </span>
                              ))}
                            </div>
                          )}
                          {c.profileMeta.communicationTips &&
                            c.profileMeta.communicationTips.length > 0 && (
                              <div className="text-[11px] text-zinc-600 dark:text-zinc-300">
                                <span className="font-medium">沟通要点：</span>
                                {c.profileMeta.communicationTips.join("；")}
                              </div>
                            )}
                          {c.profileMeta.recentFocus && (
                            <div className="text-[11px] text-amber-700 dark:text-amber-300">
                              近期关注：{c.profileMeta.recentFocus}
                              {c.profileMeta.recentFocusUpdatedAt
                                ? `（${c.profileMeta.recentFocusUpdatedAt}）`
                                : ""}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="text-[11px] text-zinc-400">
                          尚未生成 AI 提炼画像
                          {c.chatId
                            ? "，可点击右上角「30天总结」或顶部「冷启动」自动总结。"
                            : "（未绑定飞书 chat_id）。"}
                        </div>
                      )}

                      {c.distillError && (
                        <div className="flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                          <span>最近一次提炼失败：{c.distillError}</span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Cold-Start Picker Modal */}
          {showColdStartModal && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
              <div className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-4 dark:border-zinc-800">
                  <div>
                    <h3 className="text-base font-semibold">冷启动：指定已有群聊与私聊总结画像</h3>
                    <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                      勾选你常沟通的飞书单聊和工作群，系统将分页回溯所选时间范围内的聊天记录并提炼稳定画像（绝不覆盖已有手工规则）。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowColdStartModal(false)}
                    className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex-1 space-y-4 overflow-y-auto p-5">
                  {/* Search & Filter Row */}
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative min-w-[200px] flex-1">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-400" />
                      <input
                        value={candidateQuery}
                        onChange={(e) => setCandidateQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void loadColdStartCandidates(candidateQuery, candidateIncludeMuted);
                          }
                        }}
                        placeholder="按群名、联系人名或 chat_id 搜索（回车可查远端飞书老群）"
                        className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pl-8 pr-3 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={candidatesLoading}
                      onClick={() =>
                        void loadColdStartCandidates(candidateQuery, candidateIncludeMuted)
                      }
                      className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
                    >
                      {candidatesLoading ? "加载中..." : "搜索 / 刷新"}
                    </button>
                    <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-300">
                      <input
                        type="checkbox"
                        checked={candidateIncludeMuted}
                        onChange={(e) => {
                          setCandidateIncludeMuted(e.target.checked);
                          void loadColdStartCandidates(candidateQuery, e.target.checked);
                        }}
                      />
                      显示免打扰群
                    </label>
                  </div>

                  {/* Type Filter + Quick Pickers */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5">
                      {(
                        [
                          ["all", "全部"],
                          ["group", "群聊"],
                          ["p2p", "私聊"],
                        ] as const
                      ).map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setCandidateTypeFilter(k)}
                          className={`rounded-md px-2.5 py-1 font-medium ${
                            candidateTypeFilter === k
                              ? "bg-indigo-600 text-white"
                              : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          const visible = candidates.filter(
                            (c) => candidateTypeFilter === "all" || c.chatType === candidateTypeFilter,
                          );
                          setSelectedChatIds(new Set(visible.slice(0, 10).map((c) => c.chatId)));
                        }}
                        className="text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        选前 10 个活跃会话
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const visible = candidates.filter(
                            (c) =>
                              (candidateTypeFilter === "all" || c.chatType === candidateTypeFilter) &&
                              !c.hasAutoProfile,
                          );
                          setSelectedChatIds(new Set(visible.slice(0, 15).map((c) => c.chatId)));
                        }}
                        className="text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        选尚未提炼的
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedChatIds(new Set())}
                        className="text-zinc-500 hover:underline"
                      >
                        清空（已选 {selectedChatIds.size}）
                      </button>
                    </div>
                  </div>

                  {/* Candidates List */}
                  {candidatesError && (
                    <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                      {candidatesError}
                    </div>
                  )}

                  <div className="max-h-60 divide-y divide-zinc-100 overflow-y-auto rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
                    {candidatesLoading && candidates.length === 0 ? (
                      <div className="py-10 text-center text-xs text-zinc-400">
                        正在从飞书拉取近期群聊与私聊列表...
                      </div>
                    ) : (
                      (() => {
                        const visible = candidates.filter(
                          (c) => candidateTypeFilter === "all" || c.chatType === candidateTypeFilter,
                        );
                        if (visible.length === 0) {
                          return (
                            <div className="py-10 text-center text-xs text-zinc-400">
                              暂无匹配的飞书会话。你可以输入关键词按回车搜索，或在下方手动粘贴 chat_id。
                            </div>
                          );
                        }
                        return visible.map((c) => {
                          const checked = selectedChatIds.has(c.chatId);
                          return (
                            <label
                              key={c.chatId}
                              className={`flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition ${
                                checked
                                  ? "bg-indigo-50/70 dark:bg-indigo-500/15"
                                  : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => handleToggleCandidate(c.chatId)}
                                />
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate font-medium">{c.name}</span>
                                    <Badge tone="neutral">
                                      {c.chatType === "group" ? "群聊" : "私聊"}
                                    </Badge>
                                    {c.isMuted && <Badge tone="neutral">免打扰</Badge>}
                                    {c.pinnedForDistill && <Badge tone="standby">已钉选</Badge>}
                                    {c.hasAutoProfile && <Badge tone="live">已有 AI 画像</Badge>}
                                    {c.isIgnored && <Badge tone="high">已忽略</Badge>}
                                  </div>
                                  <div className="truncate font-mono text-[10px] text-zinc-400">
                                    {c.chatId}
                                    {c.lastDistilledAt
                                      ? ` · 上次提炼：${c.lastDistilledAt.slice(0, 10)}`
                                      : ""}
                                  </div>
                                </div>
                              </div>
                              {checked && <Check className="h-4 w-4 shrink-0 text-indigo-600" />}
                            </label>
                          );
                        });
                      })()
                    )}
                  </div>

                  {/* Manual chat_id fallback */}
                  <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                    <div className="mb-1.5 text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
                      列表中没找到？手动补充指定飞书会话 chat_id
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        value={manualChatIdInput}
                        onChange={(e) => setManualChatIdInput(e.target.value)}
                        placeholder="飞书 chat_id（如 oc_xxxx）"
                        className="min-w-[160px] flex-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                      <input
                        value={manualChatNameInput}
                        onChange={(e) => setManualChatNameInput(e.target.value)}
                        placeholder="显示名称（选填）"
                        className="w-36 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                      <select
                        value={manualChatTypeInput}
                        onChange={(e) => setManualChatTypeInput(e.target.value as CopilotChatType)}
                        className="rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      >
                        <option value="group">群聊</option>
                        <option value="p2p">私聊</option>
                      </select>
                      <button
                        type="button"
                        onClick={handleAddManualCandidate}
                        className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800"
                      >
                        + 添加并勾选
                      </button>
                    </div>
                  </div>

                  {/* Distillation Parameters */}
                  <div className="grid gap-3 rounded-xl border border-zinc-200 p-3.5 text-xs dark:border-zinc-800 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block font-medium">历史回溯范围（最多 200 条/会话）</label>
                      <select
                        value={coldStartLookbackDays}
                        onChange={(e) => setColdStartLookbackDays(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                      >
                        <option value={7}>近 7 天</option>
                        <option value={30}>近 30 天（推荐）</option>
                        <option value={90}>近 90 天</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block font-medium">总结方式</label>
                      <select
                        value={coldStartMode}
                        onChange={(e) => setColdStartMode(e.target.value as ProfileDistillMode)}
                        className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                      >
                        <option value="rebuild">冷启动重建 AI 画像（推荐）</option>
                        <option value="incremental">仅基于新增消息增量滚动更新</option>
                      </select>
                    </div>
                    <div className="space-y-1.5 sm:col-span-2">
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={coldStartPinSelected}
                          onChange={(e) => setColdStartPinSelected(e.target.checked)}
                        />
                        将所选会话钉选为常用，纳入后续定期增量保鲜（含免打扰常用群）
                      </label>
                      {!(config?.memory.autoDistillProfiles ?? false) && coldStartPinSelected && (
                        <label className="flex items-center gap-2 text-indigo-700 dark:text-indigo-300">
                          <input
                            type="checkbox"
                            checked={coldStartEnableAuto}
                            onChange={(e) => setColdStartEnableAuto(e.target.checked)}
                          />
                          同时开启每日定期增量保鲜（默认每 {config?.memory.profileDistillIntervalDays ?? 5} 天 ·{" "}
                          {config?.memory.profileDistillTime ?? "23:00"} 自动检查更新）
                        </label>
                      )}
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={coldStartImportSamples}
                          onChange={(e) => setColdStartImportSamples(e.target.checked)}
                        />
                        顺带从真实历史聊天中抽取少量本人代表性回复样本（去重入库）
                      </label>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between border-t border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
                  <span className="text-xs text-zinc-500">
                    已选 <strong className="text-indigo-600 dark:text-indigo-400">{selectedChatIds.size}</strong>{" "}
                    个会话（历史图片仅复用缓存，不额外调用识图）
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowColdStartModal(false)}
                      className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={selectedChatIds.size === 0 || busy === "start-distill"}
                      onClick={() => void handleStartColdStartDistill()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {busy === "start-distill"
                        ? "启动中..."
                        : `开始总结所选 ${selectedChatIds.size} 个会话画像`}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SubTab 3: Reply Samples + Recall Preview + Memory Settings */}
      {subTab === "samples" && (
        <div className="space-y-5">
          <div className="grid gap-4 lg:grid-cols-2">
            {/* Memory Settings */}
            <form
              inert={!config || busy === "save-settings"}
              onSubmit={handleSaveMemorySettings}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">数字记忆引擎配置</h2>
                <Switch id="memory-enabled" label="启用数字记忆" checked={memEnabled} onChange={v => editSetting("enabled", v)} />
              </div>
              <div className="space-y-3 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="memory-learnFromReplies"
                    checked={learnFromReplies}
                    onChange={(e) => editSetting("learnFromReplies", e.target.checked)}
                  />
                  启用回复学习，保存通过副驾发送的飞书回复
                </label>
                <div data-setting-row className="ml-5 space-y-1.5 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950/60">
                  <label className="flex items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      id="memory-learnFromChat"
                      aria-describedby="memory-learnFromChat-help"
                      checked={learnFromChat}
                      disabled={!learnFromChat && (!memEnabled || !learnFromReplies)}
                      onChange={(e) => editSetting("learnFromChat", e.target.checked)}
                    />
                    从日常飞书聊天学习我的表达
                  </label>
                  <div id="memory-learnFromChat-help" className="space-y-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    {(!memEnabled || !learnFromReplies) && (
                      <p className="font-medium">需同时开启数字记忆和回复学习才会采集。</p>
                    )}
                    <p>
                      副驾只在原有巡检范围内选取你新发的文字，每个会话每天最多 5 条。跳过已忽略、已排除或暂停自动更新的会话。
                      回复会保留对应的来信片段，主动发言只保存你的文字。
                    </p>
                    <p>样本保存在本机，随备份导出。起草回复或提炼画像时，相关样本可能会发送给你配置的 AI。</p>
                    <p>关闭后停止采集，已保存的样本可在下方删除。历史聊天抽样单独设置。</p>
                  </div>
                </div>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="memory-injectIntoDrafts"
                    checked={injectIntoDrafts}
                    onChange={(e) => editSetting("injectIntoDrafts", e.target.checked)}
                  />
                  起草 / 改写回复时，自动注入我的真实风格样本与相关记忆
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" id="memory-injectIntoTasks" checked={injectIntoTasks}
                    onChange={e => editSetting("injectIntoTasks", e.target.checked)} />
                  在 AI 任务中引用相关术语、项目事实与工程定位规则（会提供给所选模型）
                </label>
                {isDeveloperMode && (
                  <>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        id="memory-injectProjectsIntoDrafts"
                        checked={injectProjectsIntoDrafts}
                        onChange={(e) => editSetting("injectProjectsIntoDrafts", e.target.checked)}
                      />
                      飞书消息自动关联本地工程、疑似文件与根目录 AGENTS.md 指南
                    </label>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        id="memory-autoInvestigateOnDraft"
                        checked={autoInvestigateOnDraft}
                        onChange={(e) => editSetting("autoInvestigateOnDraft", e.target.checked)}
                      />
                      命中本地工程提问时，自动查提交记录/代码并把真实答案直接填入草稿
                    </label>
                  </>
                )}
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="memory-autoExtractCommitments"
                    checked={autoExtractCommitments}
                    onChange={(e) => editSetting("autoExtractCommitments", e.target.checked)}
                  />
                  从高优来信与我的回复中提取待办。在巡检范围内识别对方的承诺和后续交付线索，包含普通单聊、群里直接 @我 或引用我的消息。开启自动识别回复后，也会跟进我在原会话里答应的事。
                </label>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="memory-morningBriefingEnabled"
                      checked={morningBriefingEnabled}
                      onChange={(e) => editSetting("morningBriefingEnabled", e.target.checked)}
                    />
                    每日向飞书推送早间简报，含今日优先、承诺到期提醒和已授权的飞书日程
                  </label>
                  <input
                    type="time"
                    id="memory-morningBriefingTime" aria-label="晨报推送时间"
                    value={morningBriefingTime}
                    onChange={(e) => editSetting("morningBriefingTime", e.target.value)}
                    className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                  需要开启数字记忆并保持应用运行。专注和免打扰期间延后推送，错过设定时间 3 小时后当天不再补发。
                  {config?.feishu.receiveIdType === "chat_id" && " 当前接收目标为群聊，群成员可以看到日程和承诺。"}
                </p>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="memory-dailyRecapEnabled"
                      checked={dailyRecapEnabled}
                      onChange={(e) => editSetting("dailyRecapEnabled", e.target.checked)}
                    />
                    每日推送星图复盘卡，显示今日价值、近 7 天和 30 天趋势及未完成的承诺
                  </label>
                  <input
                    type="time"
                    id="memory-dailyRecapTime" aria-label="复盘推送时间"
                    value={dailyRecapTime}
                    onChange={(e) => editSetting("dailyRecapTime", e.target.value)}
                    className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                  需要开启数字记忆并保持应用运行。专注和免打扰时段会推迟到当天稍后发送。
                  {config?.feishu.receiveIdType === "chat_id" && " 当前接收目标为群聊，成员可以查看统计、承诺和近期联系人。"}
                </p>
                <div className="space-y-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 font-medium">
                      <input
                        type="checkbox"
                        id="memory-autoDistillProfiles"
                        checked={autoDistillProfiles}
                        onChange={(e) => editSetting("autoDistillProfiles", e.target.checked)}
                      />
                      定期自动增量提炼联系人与常用群画像（不覆盖手工设定）
                    </label>
                    <input
                      type="time"
                      id="memory-profileDistillTime" aria-label="画像提炼时间"
                      value={profileDistillTime}
                      onChange={(e) => editSetting("profileDistillTime", e.target.value)}
                      className="rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[11px]">
                    <label className="space-y-0.5">
                      <span className="text-zinc-500">冷却间隔（天）</span>
                      <input
                        type="number"
                        min={1}
                        max={30}
                        id="memory-profileDistillIntervalDays"
                        value={profileDistillIntervalDays}
                        onChange={(e) => editSetting("profileDistillIntervalDays", Number(e.target.value))}
                        className="w-full rounded border border-zinc-200 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </label>
                    <label className="space-y-0.5">
                      <span className="text-zinc-500">单轮上限（会话）</span>
                      <input
                        type="number"
                        min={1}
                        max={20}
                        id="memory-profileDistillMaxChatsPerRun"
                        value={profileDistillMaxChatsPerRun}
                        onChange={(e) => editSetting("profileDistillMaxChatsPerRun", Number(e.target.value))}
                        className="w-full rounded border border-zinc-200 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </label>
                    <label className="space-y-0.5">
                      <span className="text-zinc-500">新增消息门槛</span>
                      <input
                        type="number"
                        min={3}
                        max={100}
                        id="memory-profileDistillMinNewMessages"
                        value={profileDistillMinNewMessages}
                        onChange={(e) => editSetting("profileDistillMinNewMessages", Number(e.target.value))}
                        className="w-full rounded border border-zinc-200 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </label>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] text-zinc-600 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      id="memory-profileDistillImportReplySamples"
                      checked={profileDistillImportReplySamples}
                      onChange={(e) => editSetting("profileDistillImportReplySamples", e.target.checked)}
                    />
                    提炼画像时顺带从真实聊天抽样导入本人回复样本
                  </label>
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
                  {busy === "bootstrap" ? "导入中..." : "导入已发送的历史草稿"}
                </button>
                <button
                  type="submit"
                  disabled={!config || busy !== null || !settingsDirty}
                  className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {busy === "save-settings" ? "保存中…" : "保存记忆配置"}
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
              <div className="grid gap-2 sm:grid-cols-3">
                <select
                  value={recallChatType}
                  onChange={(e) => setRecallChatType(e.target.value as CopilotChatType)}
                  className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value="p2p">模拟单聊</option>
                  <option value="group">模拟群聊（双画像）</option>
                </select>
                {recallChatType === "group" && (
                  <input
                    value={recallChatName}
                    onChange={(e) => setRecallChatName(e.target.value)}
                    placeholder="群名称（如：核心支付研发群）"
                    className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  />
                )}
                <input
                  value={recallSender}
                  onChange={(e) => setRecallSender(e.target.value)}
                  placeholder={recallChatType === "group" ? "群内发言人（如：产品小王）" : "发送人（如：产品小王）"}
                  className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                />
                <input
                  value={recallText}
                  onChange={(e) => setRecallText(e.target.value)}
                  placeholder="模拟对方来信（如：接口评审意见看了吗？）"
                  className={`rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950 ${
                    recallChatType === "group" ? "sm:col-span-3" : ""
                  }`}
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
                    {recallPreview.contactProfile
                      ? `命中${recallPreview.contactProfile.chatType === "group" ? "群" : "联系人"}画像「${recallPreview.contactProfile.contactName}」`
                      : "未命中会话画像"}
                    {recallPreview.speakerProfile
                      ? ` + 发言人画像「${recallPreview.speakerProfile.contactName}」`
                      : ""}
                    {" · "}命中 {recallPreview.usedSamples} 条风格样本 · {recallPreview.usedMemories} 条相关记忆 ·{" "}
                    {recallPreview.matchedProjects.length} 个关联工程
                    {(recallPreview.agentsGuideProjects?.length ?? 0) > 0
                      ? ` · 已加载 ${recallPreview.agentsGuideProjects!.join("、")}/AGENTS.md`
                      : ""}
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
                    {[recallPreview.promptBlock, recallPreview.projectAgentsContext]
                      .filter(Boolean)
                      .join("\n\n") || "（未命中任何样本、记忆或工程）"}
                  </pre>
                </div>
              )}
            </form>
          </div>

          {/* Learned Reply Samples List */}
          <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
            <h2 className="text-sm font-semibold">
              回复样本与发送记录（当前显示 {samples.length} 条）
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              起草时只参考同一会话的表达样本。原样发送或仅调整标点、空格的副驾建议会保留记录，不用于模仿。你可以逐条删除。
            </p>
            {samples.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-zinc-200 py-8 text-center text-xs text-zinc-400 dark:border-zinc-800">
                {debouncedSearch ? "没有匹配的回复样本。" : "暂无回复样本。可开启日常聊天学习，或在「联系人画像」中从指定会话导入历史回复。"}
              </div>
            ) : (
              <div className="mt-3 space-y-2.5">
                {samples.map((s) => (
                  <div
                    key={s.id}
                    className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 text-xs dark:border-zinc-800 dark:bg-zinc-950/70"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">{s.contactName}</span>
                        <Badge tone="neutral">{s.chatType === "group" ? "群聊" : "单聊"}</Badge>
                        <SampleSource sample={s} aiTagText={config?.feishuCopilot.aiGeneratedTagText} />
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
                    <div className={`mt-2 grid gap-2 ${s.incomingText ? "md:grid-cols-2" : ""}`}>
                      {s.incomingText && (
                        <div className="rounded bg-white p-2 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300">
                          <span className="text-[10px] text-zinc-400">对方来信</span>
                          <div className="whitespace-pre-wrap">{s.incomingText}</div>
                        </div>
                      )}
                      <div className="rounded border border-indigo-100 bg-indigo-50/50 p-2 text-zinc-800 dark:border-indigo-500/20 dark:bg-indigo-500/10 dark:text-zinc-100">
                        <span className="text-[10px] text-indigo-600 dark:text-indigo-400">
                          {s.incomingText ? "我的回复" : "我的发言"}
                        </span>
                        <div className="whitespace-pre-wrap">{s.finalReply}</div>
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
