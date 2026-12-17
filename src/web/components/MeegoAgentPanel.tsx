import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Moon,
  Play,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Trash2,
  XCircle,
} from "lucide-react";
import type {
  MeegoNotifyMode,
  MeegoProposalCounts,
  MeegoProposalRecord,
  MeegoScheduleMode,
  MeegoStatusResponse,
  MeegoTodoScope,
  SafeAppConfig,
} from "../../shared/schemas.js";
import { api } from "../lib/api";
import { focusSetting } from "../lib/settingsSearch";
import { Badge, Switch } from "./Badge";
import { ConfirmDialog } from "./ConfirmDialog";

const STATUS_BADGE_MAP: Record<string, { label: string; tone: string }> = {
  pending: { label: "待确认", tone: "high" },
  publishing: { label: "发布中", tone: "standby" },
  published: { label: "已发布评论", tone: "running" },
  dismissed: { label: "已忽略", tone: "neutral" },
  skipped: { label: "无明确结论/跳过", tone: "filtered" },
  failed: { label: "发布失败", tone: "failed" },
};

const RELATION_LABELS: Record<string, string> = {
  assigned: "指派给我",
  watched: "我在关注人",
  both: "指派 + 关注",
};

const CONFIDENCE_LABELS: Record<string, { label: string; tone: string }> = {
  high: { label: "高置信", tone: "running" },
  medium: { label: "中置信", tone: "standby" },
  low: { label: "低置信", tone: "neutral" },
};

interface IntensityPreset {
  id: "lite" | "balanced" | "deep";
  label: string;
  tag?: string;
  desc: string;
  values: {
    maxItemsPerRun: number;
    maxDailyAnalyses: number;
    maxDeepInvestigationsPerRun: number;
    maxCandidatesPerRun: number;
    maxPendingProposals: number;
    maxCardsPerDeliver: number;
  };
}

const INTENSITY_PRESETS: IntensityPreset[] = [
  {
    id: "lite",
    label: "省流",
    desc: "每次 3 单 · 每日 10 单",
    values: {
      maxItemsPerRun: 3,
      maxDailyAnalyses: 10,
      maxDeepInvestigationsPerRun: 2,
      maxCandidatesPerRun: 15,
      maxPendingProposals: 15,
      maxCardsPerDeliver: 3,
    },
  },
  {
    id: "balanced",
    label: "均衡",
    tag: "推荐",
    desc: "每次 5 单 · 每日 15 单",
    values: {
      maxItemsPerRun: 5,
      maxDailyAnalyses: 15,
      maxDeepInvestigationsPerRun: 3,
      maxCandidatesPerRun: 25,
      maxPendingProposals: 20,
      maxCardsPerDeliver: 5,
    },
  },
  {
    id: "deep",
    label: "深度",
    desc: "每次 10 单 · 每日 30 单",
    values: {
      maxItemsPerRun: 10,
      maxDailyAnalyses: 30,
      maxDeepInvestigationsPerRun: 6,
      maxCandidatesPerRun: 40,
      maxPendingProposals: 30,
      maxCardsPerDeliver: 8,
    },
  },
];

function linkedProposal() {
  const match = /^#proposal-([1-9]\d*)$/.exec(window.location.hash);
  return match ? Number(match[1]) : undefined;
}

function commentFor(p: MeegoProposalRecord) {
  return p.editedComment || p.suggestedComment || "";
}

export function MeegoAgentPanel({
  config,
  refreshSignal,
  onReload,
  onToast,
}: {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onReload: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [status, setStatus] = useState<MeegoStatusResponse | null>(null);
  const [proposals, setProposals] = useState<MeegoProposalRecord[]>([]);
  const [counts, setCounts] = useState<MeegoProposalCounts>({
    total: 0,
    pending: 0,
    published: 0,
    dismissed: 0,
    skipped: 0,
    failed: 0,
  });
  const [filterStatus, setFilterStatus] = useState<string>("pending");
  const [filterRelation, setFilterRelation] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [editedComments, setEditedComments] = useState<Record<number, string>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pendingField, setPendingField] = useState("");

  // Core config state
  const [includeAssigned, setIncludeAssigned] = useState(true);
  const [includeWatched, setIncludeWatched] = useState(true);
  const [windowStart, setWindowStart] = useState("23:00");
  const [windowEnd, setWindowEnd] = useState("07:30");
  const [morningDeliverTime, setMorningDeliverTime] = useState("09:00");
  const [maxItemsPerRun, setMaxItemsPerRun] = useState(5);
  const [appendAiGeneratedTag, setAppendAiGeneratedTag] = useState(true);

  // Advanced config state
  const [todoScope, setTodoScope] = useState<MeegoTodoScope>("in_progress");
  const [projectKeysText, setProjectKeysText] = useState("");
  const [workItemTypesText, setWorkItemTypesText] = useState("issue, story");
  const [watchedLookbackDays, setWatchedLookbackDays] = useState(14);
  const [scheduleMode, setScheduleMode] = useState<MeegoScheduleMode>("idle_window");
  const [checkIntervalMinutes, setCheckIntervalMinutes] = useState(60);
  const [requireSystemIdle, setRequireSystemIdle] = useState(true);
  const [minIdleMinutes, setMinIdleMinutes] = useState(20);
  const [maxDailyAnalyses, setMaxDailyAnalyses] = useState(15);
  const [maxCandidatesPerRun, setMaxCandidatesPerRun] = useState(25);
  const [maxDeepInvestigationsPerRun, setMaxDeepInvestigationsPerRun] = useState(3);
  const [maxPendingProposals, setMaxPendingProposals] = useState(20);
  const [maxCardsPerDeliver, setMaxCardsPerDeliver] = useState(5);
  const [cooldownHoursPerItem, setCooldownHoursPerItem] = useState(24);
  const [enableProjectInvestigation, setEnableProjectInvestigation] = useState(true);
  const [enableLinkResolution, setEnableLinkResolution] = useState(true);
  const [notifyMode, setNotifyMode] = useState<MeegoNotifyMode>("morning_digest");
  const [aiGeneratedTagText, setAiGeneratedTagText] = useState("[AI 辅助初判 · CyberStar]");
  const [extraGuidance, setExtraGuidance] = useState("");
  const [cliBin, setCliBin] = useState("bytedcli");

  const [saving, setSaving] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [refreshingAuth, setRefreshingAuth] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [confirmPublish, setConfirmPublish] = useState<MeegoProposalRecord | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [linkedId, setLinkedId] = useState(linkedProposal);
  const [loadedKey, setLoadedKey] = useState("");
  const filterKey = linkedId ? "proposal-" + linkedId : filterStatus + "-" + filterRelation;
  const scrollToQueue = useRef(false);
  const [loadingError, setLoadingError] = useState("");
  const loadId = useRef(0);
  const cfg = config?.meegoAgent;
  const dirty = cfg && (
    includeAssigned !== cfg.includeAssigned ||
    includeWatched !== cfg.includeWatched ||
    todoScope !== cfg.todoScope ||
    projectKeysText !== cfg.projectKeys.join("\n") ||
    workItemTypesText !== cfg.workItemTypes.join(", ") ||
    watchedLookbackDays !== cfg.watchedLookbackDays ||
    scheduleMode !== cfg.scheduleMode ||
    windowStart !== cfg.windowStart ||
    windowEnd !== cfg.windowEnd ||
    checkIntervalMinutes !== cfg.checkIntervalMinutes ||
    requireSystemIdle !== cfg.requireSystemIdle ||
    minIdleMinutes !== cfg.minIdleMinutes ||
    maxItemsPerRun !== cfg.maxItemsPerRun ||
    maxDailyAnalyses !== cfg.maxDailyAnalyses ||
    maxCandidatesPerRun !== cfg.maxCandidatesPerRun ||
    maxDeepInvestigationsPerRun !== cfg.maxDeepInvestigationsPerRun ||
    maxPendingProposals !== cfg.maxPendingProposals ||
    maxCardsPerDeliver !== cfg.maxCardsPerDeliver ||
    cooldownHoursPerItem !== cfg.cooldownHoursPerItem ||
    enableProjectInvestigation !== cfg.enableProjectInvestigation ||
    enableLinkResolution !== cfg.enableLinkResolution ||
    notifyMode !== cfg.notifyMode ||
    morningDeliverTime !== cfg.morningDeliverTime ||
    appendAiGeneratedTag !== cfg.appendAiGeneratedTag ||
    aiGeneratedTagText !== cfg.aiGeneratedTagText ||
    extraGuidance !== cfg.extraGuidance ||
    cliBin !== cfg.cliBin
  );
  const hasComments = Object.keys(editedComments).length > 0;

  function forgetEdit(id: number) {
    setEditedComments((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  useEffect(() => {
    function sync() {
      const field = /^#meego\/(\w+)$/.exec(location.hash)?.[1];
      setPendingField(field ? "meego-" + field : "");
      const id = linkedProposal();
      setLinkedId(id);
      if (!id && window.location.hash !== "#proposals") return;
      scrollToQueue.current = true;
      setExpandedId(id ?? null);
      setFilterStatus("pending");
      setFilterRelation("all");
      document.getElementById("proposals")?.scrollIntoView({ block: "start" });
    }
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    if (!pendingField || !cfg) return;
    if (!showAdvanced && !document.getElementById(pendingField)) {
      setShowAdvanced(true);
      return;
    }
    focusSetting(pendingField);
    setPendingField("");
  }, [cfg, pendingField, showAdvanced]);

  useEffect(() => {
    if (!scrollToQueue.current || loadedKey !== filterKey) return;
    scrollToQueue.current = false;
    document.getElementById("proposals")?.scrollIntoView({ block: "start" });
  }, [filterKey, loadedKey]);

  // Reloading another plugin or toggling the service must not discard this form.
  const [savedRevision, setSavedRevision] = useState(0);
  useEffect(() => {
    if (!cfg) return;
    setIncludeAssigned(cfg.includeAssigned);
    setIncludeWatched(cfg.includeWatched);
    setTodoScope(cfg.todoScope);
    setProjectKeysText(cfg.projectKeys.join("\n"));
    setWorkItemTypesText(cfg.workItemTypes.join(", "));
    setWatchedLookbackDays(cfg.watchedLookbackDays);
    setScheduleMode(cfg.scheduleMode);
    setWindowStart(cfg.windowStart);
    setWindowEnd(cfg.windowEnd);
    setCheckIntervalMinutes(cfg.checkIntervalMinutes);
    setRequireSystemIdle(cfg.requireSystemIdle);
    setMinIdleMinutes(cfg.minIdleMinutes);
    setMaxItemsPerRun(cfg.maxItemsPerRun);
    setMaxDailyAnalyses(cfg.maxDailyAnalyses);
    setMaxCandidatesPerRun(cfg.maxCandidatesPerRun);
    setMaxDeepInvestigationsPerRun(cfg.maxDeepInvestigationsPerRun);
    setMaxPendingProposals(cfg.maxPendingProposals);
    setMaxCardsPerDeliver(cfg.maxCardsPerDeliver);
    setCooldownHoursPerItem(cfg.cooldownHoursPerItem);
    setEnableProjectInvestigation(cfg.enableProjectInvestigation);
    setEnableLinkResolution(cfg.enableLinkResolution);
    setNotifyMode(cfg.notifyMode);
    setMorningDeliverTime(cfg.morningDeliverTime);
    setAppendAiGeneratedTag(cfg.appendAiGeneratedTag);
    setAiGeneratedTagText(cfg.aiGeneratedTagText);
    setExtraGuidance(cfg.extraGuidance);
    setCliBin(cfg.cliBin);
  }, [JSON.stringify({ ...cfg, enabled: undefined }), savedRevision]);

  const activePresetId =
    INTENSITY_PRESETS.find(
      (p) =>
        p.values.maxItemsPerRun === maxItemsPerRun &&
        p.values.maxDailyAnalyses === maxDailyAnalyses &&
        p.values.maxDeepInvestigationsPerRun === maxDeepInvestigationsPerRun,
    )?.id ?? null;

  function applyIntensityPreset(preset: IntensityPreset) {
    setMaxItemsPerRun(preset.values.maxItemsPerRun);
    setMaxDailyAnalyses(preset.values.maxDailyAnalyses);
    setMaxDeepInvestigationsPerRun(preset.values.maxDeepInvestigationsPerRun);
    setMaxCandidatesPerRun(preset.values.maxCandidatesPerRun);
    setMaxPendingProposals(preset.values.maxPendingProposals);
    setMaxCardsPerDeliver(preset.values.maxCardsPerDeliver);
  }

  function handleQuickMaxItemsChange(nextRaw: number) {
    const next = Math.min(20, Math.max(1, Math.floor(nextRaw) || 1));
    setMaxItemsPerRun(next);
    if (maxDailyAnalyses < next) {
      setMaxDailyAnalyses(next);
    }
    if (maxCandidatesPerRun < next) {
      setMaxCandidatesPerRun(Math.min(100, next * 3));
    }
  }

  const loadMeegoData = useCallback(
    async (refreshAuth = false) => {
      const requestId = ++loadId.current;
      try {
        const [st, list] = await Promise.all([
          api.getMeegoStatus(refreshAuth),
          api.listMeegoProposals(linkedId ? { id: linkedId } : {
            status: filterStatus,
            relation: filterRelation,
            limit: 40,
          }),
        ]);
        if (requestId !== loadId.current) return;
        setLoadedKey(filterKey);
        setLoadingError("");
        setStatus(st);
        setProposals(list.items);
        setCounts(list.counts);
        if (refreshAuth) onToast("已刷新 Meego 登录状态", "ok");
      } catch (error) {
        if (requestId !== loadId.current) return;
        setLoadingError(error instanceof Error ? error.message : "加载提案失败，请重试。");
      }
    },
    [filterStatus, filterRelation, linkedId, filterKey, onToast],
  );

  useEffect(() => {
    void loadMeegoData(false);
  }, [loadMeegoData, refreshSignal, cfg?.enabled]);

  async function handleRefreshAuth() {
    setRefreshingAuth(true);
    try {
      await loadMeegoData(true);
    } finally {
      setRefreshingAuth(false);
    }
  }

  async function handleSaveConfig(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const projectKeys = projectKeysText
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const workItemTypes = workItemTypesText
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const safeMaxItems = Math.min(20, Math.max(1, Math.floor(Number(maxItemsPerRun) || 5)));
      const safeMaxDaily = Math.min(
        100,
        Math.max(safeMaxItems, Math.floor(Number(maxDailyAnalyses) || 15)),
      );

      await api.updateConfig({
        meegoAgent: {
          includeAssigned,
          includeWatched,
          todoScope,
          projectKeys,
          workItemTypes: workItemTypes.length > 0 ? workItemTypes : ["issue", "story"],
          watchedLookbackDays: Number(watchedLookbackDays) || 14,
          scheduleMode,
          windowStart: windowStart.trim() || "23:00",
          windowEnd: windowEnd.trim() || "07:30",
          checkIntervalMinutes: Number(checkIntervalMinutes) || 60,
          requireSystemIdle,
          minIdleMinutes: Number(minIdleMinutes) || 20,
          maxItemsPerRun: safeMaxItems,
          maxDailyAnalyses: safeMaxDaily,
          maxCandidatesPerRun: Number(maxCandidatesPerRun) || 25,
          maxDeepInvestigationsPerRun: Math.max(0, Number(maxDeepInvestigationsPerRun) || 0),
          maxPendingProposals: Number(maxPendingProposals) || 20,
          maxCardsPerDeliver: Number(maxCardsPerDeliver) || 5,
          cooldownHoursPerItem: Number(cooldownHoursPerItem) || 24,
          enableProjectInvestigation,
          enableLinkResolution,
          notifyMode,
          morningDeliverTime: morningDeliverTime.trim() || "09:00",
          appendAiGeneratedTag,
          aiGeneratedTagText: aiGeneratedTagText.trim() || "[AI 辅助初判 · CyberStar]",
          extraGuidance: extraGuidance.trim(),
          cliBin: cliBin.trim() || "bytedcli",
        },
      });
      onToast("Meego 主动式 Agent 设置已保存", "ok");
      await onReload();
      setSavedRevision(n => n + 1);
      await loadMeegoData(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSaving(false);
    }
  }

  async function handleRunScan(opts: { dryRun?: boolean; notifyNow?: boolean }) {
    setScanning(true);
    try {
      const res = await api.runMeegoScan(opts);
      onToast(res.message, res.ok ? "ok" : "err");
      await loadMeegoData(false);
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setScanning(false);
    }
  }

  async function handleDeliverDigest() {
    setDelivering(true);
    try {
      const res = await api.deliverMeegoDigest();
      onToast(res.message, res.ok ? "ok" : "err");
      await loadMeegoData(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setDelivering(false);
    }
  }

  async function handleConfirmPublish() {
    if (!confirmPublish) return;
    const target = confirmPublish;
    const commentText =
      editedComments[target.id] ?? commentFor(target);
    if (!commentText.trim()) return;
    setBusyId(target.id);
    try {
      const res = await api.publishMeegoProposal(target.id, { comment: commentText });
      if (!res.ok) {
        onToast(`发布失败：${res.error || "未知错误"}`, "err");
      } else {
        forgetEdit(target.id);
        onToast(`已追加评论到 Meego #${target.workItemId}`, "ok");
      }
      setConfirmPublish(null);
      await loadMeegoData(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismiss(id: number) {
    if (id in editedComments && !window.confirm("忽略这条提案会放弃未发布的修改，确定忽略？")) return;
    setBusyId(id);
    try {
      await api.dismissMeegoProposal(id);
      forgetEdit(id);
      onToast("已忽略该 Meego 评论草稿", "ok");
      await loadMeegoData(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusyId(null);
    }
  }

  async function handleNotifyOne(id: number) {
    setBusyId(id);
    try {
      const res = await api.notifyMeegoProposal(id);
      if (res.ok) {
        onToast("已推送飞书确认卡片", "ok");
        await loadMeegoData(false);
      } else {
        onToast(res.error || "推送失败", "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteOne(id: number) {
    if (!window.confirm("确定删除这条本地提案记录？已发布的评论会保留。")) return;
    setBusyId(id);
    try {
      await api.deleteMeegoProposal(id);
      forgetEdit(id);
      onToast("已删除记录", "ok");
      await loadMeegoData(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusyId(null);
    }
  }

  async function handleClearProposals() {
    setConfirmClear(false);
    try {
      const res = await api.clearMeegoProposals(filterStatus === "all" ? undefined : filterStatus);
      onToast(`已清理 ${res.deleted} 条记录`, "ok");
      await loadMeegoData(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  return (
    <div className="min-w-0 space-y-5 [overflow-wrap:anywhere]" data-dirty={!!dirty || hasComments}>
      {/* Main Configuration Card (Progressive Disclosure: Simple by default, Advanced collapsed) */}
      <div className="surface p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Moon className="h-4 w-4 text-indigo-500" />
              <h2 className="text-base font-semibold">Meego 巡检与评论</h2>
            </div>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              自动检查 Meego 工单并起草评论，确认后才会发布。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={scanning}
              onClick={() => void handleRunScan({ dryRun: false, notifyNow: true })}
              className="desk-action"
            >
              <Play className="h-3.5 w-3.5" />
              {scanning ? "巡检分析中…" : "立即巡检并推送飞书"}
            </button>
            <button
              type="button"
              disabled={delivering || counts.pending === 0}
              onClick={() => void handleDeliverDigest()}
              className="secondary-action"
            >
              <Send className="h-3.5 w-3.5" />
              {delivering ? "推送中..." : `推送待确认卡 (${counts.pending})`}
            </button>
          </div>
        </div>

        {/* Concise Status Strip */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-50 px-3.5 py-2.5 text-xs dark:bg-zinc-950">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={status?.authenticated ? "running" : cfg?.enabled ? "standby" : "neutral"}>
              {!status ? "加载中" : !status.authChecked ? "后台巡检已关闭" : status.authenticated ? "Meego 已登录" : "Meego 未登录"}
            </Badge>
            {cfg?.enabled && status?.inScheduleWindow && <Badge tone="high">夜间窗口中</Badge>}
            {status?.running && <Badge tone="standby">巡检中...</Badge>}
            <span className="text-zinc-600 dark:text-zinc-300">
              {status?.authenticated
                ? `${status.userName || "已认证"} · 今日 ${status.todayAnalyzed}/${cfg?.maxDailyAnalyses ?? 15} 单 · 待确认 ${counts.pending} 条`
                : status?.authMessage || "正在检查登录态..."}
            </span>
          </div>
          <button
            type="button"
            disabled={refreshingAuth}
            onClick={() => void handleRefreshAuth()}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-zinc-500 hover:text-zinc-800 disabled:opacity-50 dark:text-zinc-400 dark:hover:text-zinc-200"
          >
            <RefreshCw className={`h-3 w-3 ${refreshingAuth ? "animate-spin" : ""}`} />
            刷新状态
          </button>
          {status?.lastRunSummary && (
            <div className="w-full text-[11px] text-zinc-500 dark:text-zinc-400">
              最近巡检：{status.lastRunSummary}
            </div>
          )}
        </div>

        <form onSubmit={handleSaveConfig} className="mt-4">
          <fieldset className="min-w-0 space-y-4" disabled={saving || !cfg}>
          {/* 1. Scan Scope & Schedule (compact 2-column core layout) */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-2">
              <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">扫描范围</div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800">
                  <span>指派给我的</span>
                  <Switch id="meego-includeAssigned" label="指派给我的" checked={includeAssigned} onChange={setIncludeAssigned} />
                </label>
                <label className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800">
                  <span>关注人包含我</span>
                  <Switch id="meego-includeWatched" label="关注人包含我" checked={includeWatched} onChange={setIncludeWatched} />
                </label>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                夜间巡检与晨间推卡
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">开始时间</label>
                  <input
                    type="text"
                    aria-label="开始时间"
                    id="meego-windowStart"
                    value={windowStart}
                    onChange={(e) => setWindowStart(e.target.value)}
                    placeholder="23:00"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">结束时间</label>
                  <input
                    type="text"
                    aria-label="结束时间"
                    id="meego-windowEnd"
                    value={windowEnd}
                    onChange={(e) => setWindowEnd(e.target.value)}
                    placeholder="07:30"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">晨间推卡</label>
                  <input
                    type="text"
                    aria-label="晨间推卡"
                    id="meego-morningDeliverTime"
                    value={morningDeliverTime}
                    onChange={(e) => setMorningDeliverTime(e.target.value)}
                    placeholder="09:00"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* 2. Intensity Presets + Quick Per-Run Cap */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                分析强度与单次上限
              </span>
              <span className="text-[11px] text-zinc-400">
                {activePresetId ? "已按档位自动联动每日与代码深查额度" : "当前为自定义额度"}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
              {INTENSITY_PRESETS.map((preset) => {
                const selected = activePresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyIntensityPreset(preset)}
                    className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                      selected
                        ? "border-indigo-500 bg-indigo-50/70 dark:border-indigo-400 dark:bg-indigo-500/15"
                        : "border-zinc-200 bg-zinc-50/60 hover:bg-zinc-100/70 dark:border-zinc-800 dark:bg-zinc-950/60 dark:hover:bg-zinc-800/70"
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                        {preset.label}
                      </span>
                      {preset.tag && (
                        <span className="rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-medium text-white">
                          {preset.tag}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                      {preset.desc}
                    </div>
                  </button>
                );
              })}

              <div className="flex flex-col justify-center rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800">
                <label className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  每次最多分析（单）
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  aria-label="每次最多分析的工单数"
                  id="meego-maxItemsPerRun"
                  value={maxItemsPerRun}
                  onChange={(e) => handleQuickMaxItemsChange(Number(e.target.value))}
                  className="mt-1 w-full rounded border border-zinc-200 bg-zinc-50 px-2 py-1 font-mono text-xs font-semibold outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </div>
          </div>

          {/* 3. Collapsible Advanced Settings */}
          <div className="border-t border-zinc-100 pt-3 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              aria-expanded={showAdvanced}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              {showAdvanced ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>高级设置 · 空间过滤、巡检额度和排查偏好</span>
            </button>

            {showAdvanced && (
              <div className="mt-3 space-y-4 rounded-lg bg-zinc-50 p-4 dark:bg-zinc-950/50">
                {/* Advanced Group A: Scheduling & Idle */}
                <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label className="mb-1 block text-xs font-medium">触发模式</label>
                    <select
                      aria-label="巡检触发模式"
                      id="meego-scheduleMode"
                      value={scheduleMode}
                      onChange={(e) => setScheduleMode(e.target.value as MeegoScheduleMode)}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="idle_window">夜间/空闲时间窗自动巡检</option>
                      <option value="manual_only">仅手动触发巡检</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">通知方式</label>
                    <select
                      aria-label="通知方式"
                      id="meego-notifyMode"
                      value={notifyMode}
                      onChange={(e) => setNotifyMode(e.target.value as MeegoNotifyMode)}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="morning_digest">晨间统一推卡（防夜间打扰）</option>
                      <option value="immediate">分析出结论立即推卡</option>
                      <option value="both">高置信立即推，其余晨间推</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">窗口内检查间隔（分钟）</label>
                    <input
                      type="number"
                      min={5}
                      max={360}
                      aria-label="检查间隔（分钟）"
                      id="meego-checkIntervalMinutes"
                      value={checkIntervalMinutes}
                      onChange={(e) => setCheckIntervalMinutes(Number(e.target.value))}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">桌面空闲门槛（分钟）</label>
                    <div className="flex items-center gap-2">
                      <Switch id="meego-requireSystemIdle" label="要求系统空闲" checked={requireSystemIdle} onChange={setRequireSystemIdle} />
                      <input
                        type="number"
                        min={1}
                        max={240}
                        disabled={!requireSystemIdle}
                        aria-label="空闲分钟数"
                        id="meego-minIdleMinutes"
                        value={minIdleMinutes}
                        onChange={(e) => setMinIdleMinutes(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </div>
                  </div>
                </div>

                {/* Advanced Group B: Fine-grained caps */}
                <div>
                  <div className="mb-2 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                    细粒度额度上限
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                    <div>
                      <label className="mb-1 block text-xs font-medium">每日最多分析</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        aria-label="每日最多分析"
                        id="meego-maxDailyAnalyses"
                        value={maxDailyAnalyses}
                        onChange={(e) => setMaxDailyAnalyses(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium">单轮代码深查</label>
                      <input
                        type="number"
                        min={0}
                        max={20}
                        aria-label="单轮代码深查"
                        id="meego-maxDeepInvestigationsPerRun"
                        value={maxDeepInvestigationsPerRun}
                        onChange={(e) => setMaxDeepInvestigationsPerRun(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium">单轮核对工单</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        aria-label="单轮核对工单"
                        id="meego-maxCandidatesPerRun"
                        value={maxCandidatesPerRun}
                        onChange={(e) => setMaxCandidatesPerRun(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium">待审积压上限</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        aria-label="待审积压上限"
                        id="meego-maxPendingProposals"
                        value={maxPendingProposals}
                        onChange={(e) => setMaxPendingProposals(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium">单次推飞书卡</label>
                      <input
                        type="number"
                        min={1}
                        max={20}
                        aria-label="单次推送卡片上限"
                        id="meego-maxCardsPerDeliver"
                        value={maxCardsPerDeliver}
                        onChange={(e) => setMaxCardsPerDeliver(Number(e.target.value))}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </div>
                  </div>
                </div>

                {/* Advanced Group C: Scope Filters & Capabilities */}
                <div className="grid gap-3 md:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs font-medium">待办范围</label>
                    <select
                      aria-label="待办范围"
                      id="meego-todoScope"
                      value={todoScope}
                      onChange={(e) => setTodoScope(e.target.value as MeegoTodoScope)}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="in_progress">仅进行中待办</option>
                      <option value="all">全部待办</option>
                      <option value="not_started">未开始待办</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">关注单回看天数</label>
                    <input
                      type="number"
                      min={1}
                      max={90}
                      aria-label="关注单回看天数"
                      id="meego-watchedLookbackDays"
                      value={watchedLookbackDays}
                      onChange={(e) => setWatchedLookbackDays(Number(e.target.value))}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">同单冷却期（小时）</label>
                    <input
                      type="number"
                      min={1}
                      max={168}
                      aria-label="同单冷却期（小时）"
                      id="meego-cooldownHoursPerItem"
                      value={cooldownHoursPerItem}
                      onChange={(e) => setCooldownHoursPerItem(Number(e.target.value))}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs font-medium">
                      指定空间（留空自动推导）
                    </label>
                    <textarea
                      rows={2}
                      aria-label="指定空间"
                      id="meego-projectKeys"
                      value={projectKeysText}
                      onChange={(e) => setProjectKeysText(e.target.value)}
                      placeholder="每行一个空间名或 project_key"
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">
                      关注单类型与 CLI 命令
                    </label>
                    <input
                      type="text"
                      aria-label="关注单类型"
                      id="meego-workItemTypes"
                      value={workItemTypesText}
                      onChange={(e) => setWorkItemTypesText(e.target.value)}
                      placeholder="issue, story"
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <input
                      type="text"
                      aria-label="CLI 命令"
                      id="meego-cliBin"
                      value={cliBin}
                      onChange={(e) => setCliBin(e.target.value)}
                      placeholder="bytedcli"
                      className="mt-2 w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">AI 标识文案与自定义偏好</label>
                    <input
                      type="text"
                      disabled={!appendAiGeneratedTag}
                      aria-label="AI 标识文案"
                      id="meego-aiGeneratedTagText"
                      value={aiGeneratedTagText}
                      onChange={(e) => setAiGeneratedTagText(e.target.value)}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <input
                      type="text"
                      aria-label="自定义偏好"
                      id="meego-extraGuidance"
                      value={extraGuidance}
                      onChange={(e) => setExtraGuidance(e.target.value)}
                      placeholder="如：优先看后端仓库、结论尽量简洁"
                      className="mt-2 w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-200/70 pt-3 dark:border-zinc-800">
                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <label className="inline-flex items-center gap-2">
                      <Switch
                        label="联动本地工程代码排查"
                        id="meego-enableProjectInvestigation"
                        checked={enableProjectInvestigation}
                        onChange={setEnableProjectInvestigation}
                      />
                      <span>联动本地工程代码排查</span>
                    </label>
                    <label className="inline-flex items-center gap-2">
                      <Switch id="meego-enableLinkResolution" label="只读解析工单关联链接" checked={enableLinkResolution} onChange={setEnableLinkResolution} />
                      <span>只读解析工单关联链接</span>
                    </label>
                  </div>
                  <button
                    type="button"
                    disabled={scanning}
                    onClick={() => void handleRunScan({ dryRun: false, notifyNow: false })}
                    className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    仅静默巡检（不推飞书）
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 4. Bottom Action Row */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
              <Switch id="meego-appendAiGeneratedTag" label="发布评论时自动附带 AI 初判标识" checked={appendAiGeneratedTag} onChange={setAppendAiGeneratedTag} />
              <span>发布评论时自动附带 AI 初判标识</span>
            </label>
            {dirty && <span className="text-sm text-amber-700 dark:text-amber-300">有未保存的修改，巡检仍按上次保存的设置运行。</span>}
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中..." : "保存设置"}
            </button>
          </div>
          </fieldset>
        </form>
      </div>

      {/* Proposals Review Queue */}
      <div id="proposals" className="surface p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">Meego 评论提案队列</h3>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              分析结论默认停留在「待确认」状态，经你确认或编辑后才会真正写入 Meego 评论。
            </p>
          </div>
          {linkedId ? (
            <a href="#proposals" className="text-sm font-medium text-blue-600 dark:text-blue-400">查看全部待确认提案</a>
          ) : <div className="flex flex-wrap items-center gap-2">
            <select aria-label="按工单关系筛选"
              value={filterRelation}
              onChange={(e) => setFilterRelation(e.target.value)}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
            >
              <option value="all">全部关系</option>
              <option value="assigned">仅指派给我</option>
              <option value="watched">仅我在关注人</option>
              <option value="both">指派 + 关注</option>
            </select>
            {counts.total > 0 && filterRelation === "all" && !hasComments && (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清理当前视图
              </button>
            )}
          </div>}
        </div>

        {/* Status Filter Tabs */}
        {!linkedId && <div className="mt-3 flex flex-wrap gap-1.5 border-b border-zinc-100 pb-3 dark:border-zinc-800">
          {[
            { id: "pending", label: `待确认 (${counts.pending})` },
            { id: "published", label: `已发布 (${counts.published})` },
            { id: "dismissed", label: `已忽略 (${counts.dismissed})` },
            { id: "skipped", label: `已跳过 (${counts.skipped})` },
            { id: "failed", label: `失败 (${counts.failed})` },
            { id: "all", label: `全部 (${counts.total})` },
          ].map((tab) => {
            const active = filterStatus === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilterStatus(tab.id)}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "bg-indigo-600 text-white"
                    : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>}

        {loadingError ? (
          <p role="alert" className="py-4 text-sm text-rose-600 dark:text-rose-300">{loadingError}
            <button type="button" onClick={() => void loadMeegoData(false)} className="ml-2 underline">重新加载</button>
          </p>
        ) : loadedKey !== filterKey ? (
          <p role="status" className="py-6 text-sm text-zinc-500">正在加载提案…</p>
        ) : proposals.length === 0 ? (
          <div className="py-10 text-center text-xs text-zinc-400">
            {linkedId ? `未找到提案 #${linkedId}，该记录可能已清理。` : "当前筛选下暂无 Meego 巡检记录。"}
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            {proposals.map((p) => {
              const stMeta = STATUS_BADGE_MAP[p.status] ?? { label: p.status, tone: "neutral" };
              const confMeta = CONFIDENCE_LABELS[p.confidence] ?? CONFIDENCE_LABELS.low;
              const isEditable = p.status === "pending" || p.status === "failed";
              const commentValue =
                editedComments[p.id] ?? commentFor(p);
              const isExpanded = expandedId === p.id;
              const isBusy = busyId === p.id;

              return (
                <div
                  key={p.id}
                  id={`proposal-${p.id}`}
                  className="rounded-xl border border-zinc-200 bg-zinc-50/60 p-4 dark:border-zinc-800 dark:bg-zinc-950/60"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={stMeta.tone}>{stMeta.label}</Badge>
                        <Badge tone={confMeta.tone}>{confMeta.label}</Badge>
                        <Badge tone="neutral">{RELATION_LABELS[p.relation] ?? p.relation}</Badge>
                        {p.projectName && <Badge tone="neutral">{p.projectName}</Badge>}
                        {p.workItemTypeName && <Badge tone="neutral">{p.workItemTypeName}</Badge>}
                        {p.priority && <Badge tone="neutral">{p.priority}</Badge>}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs text-zinc-500">#{p.workItemId}</span>
                        <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                          {p.workItemName || "(未命名工单)"}
                        </span>
                        {p.workItemUrl && (
                          <a
                            href={p.workItemUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-0.5 text-xs text-blue-600 hover:underline dark:text-blue-400"
                          >
                            打开 Meego
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                        <span className="font-semibold">结论：</span>
                        {p.summary}
                      </p>
                    </div>
                    <div className="text-right text-[11px] text-zinc-400">
                      <div>{new Date(p.createdAt).toLocaleString("zh-CN", { hour12: false })}</div>
                      {p.durationMs > 0 && <div>耗时 {(p.durationMs / 1000).toFixed(1)}s</div>}
                    </div>
                  </div>

                  {p.riskFlags.length > 0 && (
                    <div className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                      ⚠️ 留意提示：{p.riskFlags.join("、")}
                    </div>
                  )}

                  {p.errorMessage && (
                    <div className="mt-2 text-xs text-rose-600 dark:text-rose-400">
                      错误：{p.errorMessage}
                    </div>
                  )}

                  {(p.analysis || p.evidences.length > 0) && (
                    <div className="mt-2">
                      <button
                        type="button"
                        onClick={() => setExpandedId(isExpanded ? null : p.id)}
                        className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                      >
                        {isExpanded
                          ? "收起详细分析与证据"
                          : `查看详细分析与核验证据（${p.evidences.length} 条）`}
                      </button>
                      {isExpanded && (
                        <div className="mt-2 space-y-2 rounded-lg border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                          {p.analysis && (
                            <div className="whitespace-pre-wrap leading-relaxed text-zinc-700 dark:text-zinc-300">
                              {p.analysis}
                            </div>
                          )}
                          {p.evidences.length > 0 && (
                            <div className="border-t border-zinc-100 pt-2 dark:border-zinc-800">
                              <div className="mb-1 font-semibold text-zinc-600 dark:text-zinc-300">
                                核验证据：
                              </div>
                              <ul className="space-y-1 text-zinc-600 dark:text-zinc-400">
                                {p.evidences.map((ev, idx) => (
                                  <li key={idx}>
                                    <span className="font-mono text-[11px] uppercase text-indigo-500">
                                      [{ev.kind}]
                                    </span>{" "}
                                    {ev.summary}
                                    {ev.ref && (
                                      <code className="ml-1 rounded bg-zinc-100 px-1 py-0.5 text-[11px] dark:bg-zinc-800">
                                        {ev.ref}
                                      </code>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {isEditable && (
                    <div className="mt-3 space-y-2">
                      <label htmlFor={`proposal-comment-${p.id}`} className="block text-sm font-medium text-zinc-600 dark:text-zinc-400">
                        拟追加到 Meego 的评论内容（可直接编辑）：
                      </label>
                      <textarea
                        id={`proposal-comment-${p.id}`}
                        disabled={isBusy}
                        rows={3}
                        value={commentValue}
                        onChange={(e) => {
                          const value = e.target.value;
                          if (value === commentFor(p)) forgetEdit(p.id);
                          else setEditedComments((prev) => ({ ...prev, [p.id]: value }));
                        }}
                        className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs leading-relaxed outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900"
                      />
                      {p.id in editedComments && <button className="text-xs text-blue-600 dark:text-blue-400" type="button" disabled={isBusy} onClick={() => forgetEdit(p.id)}>撤销未发布修改</button>}
                    </div>
                  )}

                  {p.status === "published" && (
                    <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-2.5 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
                      <div className="font-medium">
                        已发布评论
                        {p.publishedCommentId ? `（comment_id: ${p.publishedCommentId}）` : ""}：
                      </div>
                      <div className="mt-1 whitespace-pre-wrap">
                        {p.editedComment || p.suggestedComment}
                      </div>
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/70 pt-3 dark:border-zinc-800">
                    <span className="text-[11px] text-zinc-400">
                      提案 #{p.id}
                      {p.notifiedAt ? " · 已推飞书卡" : " · 未推飞书卡"}
                      {p.engineUsed ? ` · ${p.engineUsed}` : ""}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {isEditable && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy || !commentValue.trim()}
                            onClick={() => setConfirmPublish(p)}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            确认追加到 Meego
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || p.id in editedComments}
                            title="飞书确认卡仅包含已保存的内容"
                            onClick={() => void handleNotifyOne(p.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                          >
                            <Send className="h-3 w-3" />
                            发飞书确认卡
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDismiss(p.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                          >
                            <XCircle className="h-3 w-3" />
                            忽略
                          </button>
                        </>
                      )}
                      {!isEditable && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleDeleteOne(p.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-500 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400"
                        >
                          <Trash2 className="h-3 w-3" />
                          删除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmPublish)}
        title={`确认向 Meego #${confirmPublish?.workItemId ?? ""} 追加评论？`}
        description={
          confirmPublish
            ? `工单：${confirmPublish.workItemName}\n\n将以你本人身份写入以下评论${cfg?.appendAiGeneratedTag ? `（自动附带 ${cfg.aiGeneratedTagText}）` : ""}：\n\n${editedComments[confirmPublish.id] ?? commentFor(confirmPublish)}`
            : ""
        }
        confirmLabel="确认写入 Meego 评论"
        danger={false}
        busy={busyId !== null}
        onConfirm={() => void handleConfirmPublish()}
        onCancel={() => setConfirmPublish(null)}
      />

      <ConfirmDialog
        open={confirmClear}
        title="确认清理当前视图的 Meego 巡检记录？"
        description={
          filterStatus === "all"
            ? "将清空所有 Meego 巡检提案记录（不会删除已发布到 Meego 上的真实评论）。"
            : `将清空状态为「${STATUS_BADGE_MAP[filterStatus]?.label ?? filterStatus}」的本地记录。`
        }
        confirmLabel="确认清理"
        danger={true}
        onConfirm={() => void handleClearProposals()}
        onCancel={() => setConfirmClear(false)}
      />
    </div>
  );
}
