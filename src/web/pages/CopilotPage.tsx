import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
  BellOff,
  Bot,
  Calendar,
  CheckCheck,
  MoreHorizontal,
  Search,
  Settings2,
  SlidersHorizontal,
  Undo2,
  Clock,
  Code2,
  ExternalLink,
  Globe,
  Inbox,
  KeyRound,
  LogOut,
  Play,
  Power,
  Radio,
  RefreshCw,
  Send,
  ShieldPlus,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { getFeishuReactionPreset } from "../../shared/reactions.js";
import {
  DEFAULT_AI_GENERATED_TAG,
  type AppUpgradeSessionView,
  type CopilotChatType,
  type CopilotDraftRecord,
  type CopilotRewriteStyle,
  type CopilotStatusResponse,
  type DaemonServiceStatus,
  type DeviceAuthSessionView,
  type DraftRefineMode,
  type FeishuCalendarEventItem,
  type LocalProjectRecord,
  type ProjectInvestigationResult,
  type ResolvedLinkSummary,
  type SafeAppConfig,
} from "../../shared/schemas.js";
import { api, ApiError } from "../lib/api";
import { focusSetting } from "../lib/settingsSearch";
import { Badge, Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

import { DraftShortcuts, useDraftShortcuts } from "../components/CopilotQuickActions";
import { CopilotPreferences, hasCopilotChanges, useCopilotSaving } from "../components/CopilotPreferences";

const sections = [
  { id: "inbox", title: "收件箱", Icon: Inbox },
  { id: "strategy", title: "巡检策略", Icon: SlidersHorizontal },
  { id: "capabilities", title: "AI 能力", Icon: Sparkles },
  { id: "channels", title: "通道与诊断", Icon: Settings2 },
] as const;
type Reaction = { draft: CopilotDraftRecord; emoji: string };
type PendingReaction = Reaction & { until: number };
type DraftConfirmation =
  | { kind: "replace"; draft: CopilotDraftRecord; label: string; run: () => void }
  | { kind: "reaction"; reaction: Reaction; edited: boolean }
  | { kind: "rewrite"; draft: CopilotDraftRecord; style: CopilotRewriteStyle };

const fallbackTargets: Record<string, string> = {
  quietWorkStart: "quietHoursEnabled",
  quietWorkEnd: "quietHoursEnabled",
  quietWeekends: "quietHoursEnabled",
  digestTimes: "digestSchedule",
  digestIntervalMinutes: "digestSchedule",
  pendingDraftRetentionHours: "draftRetentionHours",
  linkResolverDomains: "enableLinkResolution",
  autoResolveInternalLinks: "enableLinkResolution",
  reactionRecallEmoji: "reactionRecallEnabled",
  aiGeneratedTagText: "appendAiGeneratedTag",
};

function focusField(name: string) {
  const find = (id: string) => document.getElementById("copilot-" + id);
  let target = find(name === "digestTimes" ? "digestTimes-0" : name);
  if (!target || target.matches(":disabled")) {
    target =
      name === "linkResolverDomains" && find("autoResolveInternalLinks")?.matches(":enabled")
        ? find("autoResolveInternalLinks")
        : find(fallbackTargets[name]);
  }
  if (target) focusSetting(target.id);
}

const FILTERS = ["pending", "failed", "resolved", "sent", "dismissed", "all"] as const;

// Only explicitly edited text is cached. Never save private replies in localStorage.
type ReplyEdit = { messageId: string; text: string };
const replyEdits = new Map<number, ReplyEdit>();

function canEdit(draft: CopilotDraftRecord) {
  return (
    (draft.status === "pending" || draft.status === "failed") &&
    !draft.replyMessageId.startsWith("web_fill_")
  );
}

function locationState() {
  const [hash, fieldName] = window.location.hash.slice(1).split("/");
  const draftId = /^draft-\d+$/.test(hash) ? Number(hash.slice(6)) : null;
  const section = sections.find((s) => s.id === hash)?.id ?? "inbox";
  const filter = draftId
    ? "all"
    : hash === "outstanding"
      ? "outstanding"
      : hash === "today-drafts"
        ? "today_drafts"
        : (FILTERS.find((f) => f === hash) ?? "pending");
  return { section, filter, draftId, fieldName };
}

const secondaryButton =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";
const primaryButton =
  "inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50";

const DRAFT_STATUS_LABELS: Record<string, string> = {
  all: "全部",
  outstanding: "待确认和失败",
  today_drafts: "今日草稿",
  pending: "待确认",
  sending: "网页发送中...",
  sent: "已发送",
  resolved: "已处理",
  dismissed: "已忽略",
  failed: "发送失败",
};

const WEB_SENDER_LABELS: Record<string, { label: string; tone: string }> = {
  ready: { label: "网页版已登录就绪", tone: "live" },
  login_required: { label: "等待扫码/SSO登录", tone: "standby" },
  launching: { label: "正在启动浏览器...", tone: "standby" },
  sending: { label: "正在网页版发送...", tone: "standby" },
  error: { label: "异常", tone: "error" },
  closed: { label: "浏览器未启动", tone: "neutral" },
};

const WS_STATE_LABELS: Record<string, { label: string; tone: string }> = {
  connected: { label: "长连接已连通", tone: "live" },
  connecting: { label: "正在连接...", tone: "standby" },
  reconnecting: { label: "断线重连中...", tone: "standby" },
  failed: { label: "连接失败", tone: "error" },
  disabled: { label: "已关闭", tone: "stopped" },
  idle: { label: "未连接", tone: "neutral" },
};

export function CopilotPage({
  config,
  refreshSignal,
  onNavigate,
  onReloadApp,
  onConfigSaved,
  onToast,
}: {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onNavigate?: (target: string) => void;
  onReloadApp: () => Promise<void>;
  onConfigSaved?: (config: SafeAppConfig) => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [status, setStatus] = useState<CopilotStatusResponse | null>(null);
  const [serviceStatus, setServiceStatus] = useState<DaemonServiceStatus | null>(null);
  const [drafts, setDrafts] = useState<CopilotDraftRecord[]>([]);
  const [route, setLocation] = useState(locationState);
  const { section, filter: statusFilter, draftId } = route;
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [loadError, setLoadError] = useState("");
  const [loadedKey, setLoadedKey] = useState("");
  const [openTools, setOpenTools] = useState<number | null>(null);
  const shortcuts = useDraftShortcuts();
  const [draftConfirm, setDraftConfirm] = useState<DraftConfirmation | null>(null);
  const [pendingReaction, setPendingReaction] = useState<PendingReaction | null>(null);
  const queuedReaction = useRef<PendingReaction | null>(null);
  const [discard, setDiscard] = useState<{ id: number; edit: ReplyEdit } | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [, setVersion] = useState(0);
  const requestId = useRef(0);
  const draftInboxOpen = section === "inbox";
  const loadKey = JSON.stringify([section, statusFilter, query, draftId]);
  const loaded = loadedKey === loadKey;
  const isDeveloperMode = config?.ui?.mode === "developer";
  const refreshView = () => setVersion((v) => v + 1);

  useEffect(() => {
    function navigate() {
      setLocation(locationState());
      setSearch("");
      setQuery("");
      setOpenTools(null);
    }
    window.addEventListener("hashchange", navigate);
    window.addEventListener("popstate", navigate);
    return () => {
      window.removeEventListener("hashchange", navigate);
      window.removeEventListener("popstate", navigate);
    };
  }, []);

  function selectTab(hash: string) {
    if (window.location.hash !== "#" + hash) window.location.hash = hash;
    else {
      setSearch("");
      setQuery("");
      setLocation(locationState());
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!loaded || !draftId || query) return;
    document.getElementById(`draft-${draftId}`)?.scrollIntoView({ block: "start" });
  }, [draftId, loaded, query]);

  const fieldReady = !!config;
  const serviceReady = route.fieldName === "autostart" && !!serviceStatus;
  useEffect(() => {
    if (!fieldReady || !route.fieldName) return;
    const field = route.fieldName;
    const frame = requestAnimationFrame(() => focusField(field));
    return () => cancelAnimationFrame(frame);
  }, [route, fieldReady, serviceReady]);

  function editReply(d: CopilotDraftRecord, text: string) {
    if (text === (d.editedReply || d.suggestedReply)) replyEdits.delete(d.id);
    else replyEdits.set(d.id, { messageId: d.feishuMessageId, text });
    refreshView();
  }

  const [investigateMap, setInvestigateMap] = useState<Record<number, ProjectInvestigationResult>>({});
  const [linkResolveMap, setLinkResolveMap] = useState<
    Record<number, { results: ResolvedLinkSummary[]; engineUsed: string; error?: string }>
  >({});
  const [localProjects, setLocalProjects] = useState<LocalProjectRecord[]>([]);
  const [refineInputMap, setRefineInputMap] = useState<Record<number, string>>({});
  const [refineProjectMap, setRefineProjectMap] = useState<Record<number, string>>({});
  const [operation, setBusy] = useState<string | null>(null);
  const busy = useCopilotSaving() ? "save-cfg" : operation;
  const [confirmAction, setConfirmAction] = useState<"logout" | "clear-drafts" | null>(null);
  const wsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadCopilotRef = useRef<() => Promise<void>>(async () => {});
  const onReloadAppRef = useRef(onReloadApp);
  const onToastRef = useRef(onToast);
  onReloadAppRef.current = onReloadApp;
  onToastRef.current = onToast;

  // Device OAuth & App Upgrade active sessions
  const [deviceSession, setDeviceSession] = useState<DeviceAuthSessionView | null>(null);
  const [upgradeSession, setUpgradeSession] = useState<AppUpgradeSessionView | null>(null);

  // Simulator form
  const [simChatType, setSimChatType] = useState<CopilotChatType>("p2p");
  const [simSender, setSimSender] = useState("产品经理小王");
  const [simChatName, setSimChatName] = useState("");
  const [simMessage, setSimMessage] = useState(
    "下午 3 点的版本评审你能准时参加吗？另外接口文档这边需要你确认一下字段改动。",
  );
  const [simSendCard, setSimSendCard] = useState(false);
  const [simRespectDigest, setSimRespectDigest] = useState(false);

  const [calendarPreview, setCalendarPreview] = useState<{
    connected: boolean;
    events: FeishuCalendarEventItem[];
  } | null>(null);
  // Quick web-sender test form
  const [testChatName, setTestChatName] = useState("");
  const [testText, setTestText] = useState("CyberStar 飞书网页版通道测试消息");
  const [testFillOnly, setTestFillOnly] = useState(true);

  // Fetch daemon/autostart service status once on mount (avoids spawning reg/schtasks on every SSE tick)
  useEffect(() => {
    let active = true;
    void api
      .getDaemonServiceStatus()
      .then((svc) => {
        if (active && svc?.service) setServiceStatus(svc.service);
      })
      .catch(() => null);
    return () => {
      active = false;
      if (wsRefreshTimerRef.current) {
        clearTimeout(wsRefreshTimerRef.current);
        wsRefreshTimerRef.current = null;
      }
    };
  }, []);

  const loadCopilot = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const [st, list] = await Promise.all([
        api.getCopilotStatus(),
        draftInboxOpen
          ? api.listCopilotDrafts({
              status: statusFilter === "pending" ? "inbox" : statusFilter,
              search: query,
              limit: 50,
              focusId: query ? undefined : (draftId ?? undefined),
            })
          : null,
      ]);
      if (id !== requestId.current) return;
      setStatus(st);
      if (list) setDrafts(list.items);
      setLoadError("");
      setLoadedKey(loadKey);
    } catch (err) {
      if (id === requestId.current) setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [draftInboxOpen, statusFilter, query, draftId, loadKey]);

  loadCopilotRef.current = loadCopilot;

  useEffect(() => {
    if (!draftInboxOpen || openTools === null) return;
    let active = true;
    void api
      .listLocalProjects()
      .then((res) => {
        if (active && Array.isArray(res?.items)) {
          const enabled = res.items.filter((p) => p.enabled);
          setLocalProjects(enabled);
          setRefineProjectMap((prev) => {
            const choice = prev[openTools];
            if (!choice?.startsWith("project:") || enabled.some((p) => choice === `project:${p.id}`)) {
              return prev;
            }
            return { ...prev, [openTools]: "none" };
          });
        }
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, [draftInboxOpen, openTools]);

  useEffect(() => {
    void loadCopilot();
  }, [loadCopilot, refreshSignal]);

  // Poll pending Device OAuth session automatically (stable deps, stops on 4xx or repeated errors)
  const deviceSessionId = deviceSession?.status === "pending" ? deviceSession.sessionId : null;
  const devicePollMs = Math.max(2, deviceSession?.intervalSeconds ?? 5) * 1000;
  useEffect(() => {
    if (!deviceSessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveErrors = 0;

    const poll = async () => {
      try {
        const res = await api.getCopilotDeviceAuth(deviceSessionId);
        if (cancelled) return;
        consecutiveErrors = 0;
        setDeviceSession(res.session);
        if (res.session.status === "authorized") {
          onToastRef.current(`飞书用户态授权成功：${res.auth.userName || res.auth.openId}`, "ok");
          await loadCopilotRef.current();
          await onReloadAppRef.current();
          return;
        }
        if (res.session.status !== "pending") {
          onToastRef.current(res.session.error || `授权状态：${res.session.status}`, "err");
          return;
        }
      } catch (err) {
        if (cancelled) return;
        consecutiveErrors += 1;
        const isClientError = err instanceof ApiError && err.status >= 400 && err.status < 500;
        if (isClientError || consecutiveErrors >= 5) {
          const msg = err instanceof Error ? err.message : String(err);
          setDeviceSession((prev) =>
            prev && prev.sessionId === deviceSessionId
              ? { ...prev, status: "error", error: `授权轮询已停止：${msg}` }
              : prev,
          );
          onToastRef.current(`设备码授权轮询中断：${msg}`, "err");
          return;
        }
      }
      if (!cancelled) {
        timer = setTimeout(() => void poll(), devicePollMs);
      }
    };

    timer = setTimeout(() => void poll(), devicePollMs);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [deviceSessionId, devicePollMs]);

  // Poll pending App Upgrade session (stable deps, stops on 4xx or repeated errors)
  const upgradeSessionId = upgradeSession?.status === "pending" ? upgradeSession.sessionId : null;
  useEffect(() => {
    if (!upgradeSessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveErrors = 0;

    const poll = async () => {
      try {
        const res = await api.getCopilotAppUpgrade(upgradeSessionId);
        if (cancelled) return;
        consecutiveErrors = 0;
        setUpgradeSession(res.session);
        if (res.session.status === "completed") {
          onToastRef.current("应用二期权限与卡片回调已升级完成，现在可进行用户态授权登录", "ok");
          await loadCopilotRef.current();
          return;
        }
        if (res.session.status !== "pending") {
          onToastRef.current(res.session.error || `权限升级状态：${res.session.status}`, "err");
          return;
        }
      } catch (err) {
        if (cancelled) return;
        consecutiveErrors += 1;
        const isClientError = err instanceof ApiError && err.status >= 400 && err.status < 500;
        if (isClientError || consecutiveErrors >= 5) {
          const msg = err instanceof Error ? err.message : String(err);
          setUpgradeSession((prev) =>
            prev && prev.sessionId === upgradeSessionId
              ? { ...prev, status: "error", error: `升级轮询已停止：${msg}` }
              : prev,
          );
          onToastRef.current(`权限升级状态轮询中断：${msg}`, "err");
          return;
        }
      }
      if (!cancelled) {
        timer = setTimeout(() => void poll(), 3000);
      }
    };

    timer = setTimeout(() => void poll(), 3000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [upgradeSessionId]);

  async function handleTogglePlugin(enabled: boolean) {
    setBusy("toggle");
    try {
      await api.togglePlugin("feishu_copilot", enabled);
      onToast(`飞书消息 AI 副驾已${enabled ? "开启" : "关闭"}`, "ok");
      await Promise.all([loadCopilotRef.current(), onReloadApp()]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleStartUpgrade() {
    setBusy("upgrade");
    try {
      const res = await api.startCopilotAppUpgrade();
      setUpgradeSession(res.session);
      onToast("已生成一键补齐权限与卡片回调链接，请点击打开确认", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleStartDeviceAuth() {
    setBusy("device-auth");
    try {
      const res = await api.startCopilotDeviceAuth();
      setDeviceSession(res.session);
      onToast("已发起设备码授权，请打开下方授权链接完成确认", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleWebOAuth() {
    setBusy("web-oauth");
    try {
      const res = await api.getCopilotAuthorizeUrl();
      window.open(res.url, "_blank", "noopener,noreferrer");
      onToast("已在新标签页打开飞书 OAuth 授权页", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleLogout() {
    setBusy("logout");
    try {
      await api.logoutCopilotOAuth();
      setDeviceSession(null);
      onToast("已退出飞书用户态登录", "ok");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setConfirmAction(null);
    }
  }

  async function handleWsConnect(connect: boolean) {
    setBusy("ws");
    try {
      if (connect) {
        await api.connectCopilotWs();
        onToast("已触发 WSClient 长连接建立", "ok");
      } else {
        await api.disconnectCopilotWs();
        onToast("已断开 WSClient 长连接", "ok");
      }
      if (wsRefreshTimerRef.current) clearTimeout(wsRefreshTimerRef.current);
      wsRefreshTimerRef.current = setTimeout(() => {
        wsRefreshTimerRef.current = null;
        void loadCopilotRef.current();
      }, 800);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleOpenWebLogin() {
    setBusy("web-open");
    try {
      const res = await api.openWebSenderLogin();
      onToast(
        res.status.loggedIn
          ? "飞书网页版已处于登录就绪状态"
          : "已打开独立浏览器窗口，请在窗口中完成飞书网页版登录",
        "ok",
      );
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleCheckWebLogin() {
    setBusy("web-check");
    try {
      const res = await api.checkWebSenderStatus(false);
      onToast(
        res.status.loggedIn
          ? "检测通过：飞书网页版已登录就绪"
          : `当前状态：${WEB_SENDER_LABELS[res.status.state]?.label ?? res.status.state}`,
        res.status.loggedIn ? "ok" : "err",
      );
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleCloseWebBrowser() {
    setBusy("web-close");
    try {
      await api.closeWebSender();
      onToast("已关闭独立飞书网页版浏览器", "ok");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSwitchHeadless() {
    setBusy("web-headless");
    try {
      const res = await api.switchWebSenderHeadless();
      onToast(
        res.ok
          ? "已切入后台无头静默模式（无窗口、不抢焦点）"
          : res.error || "切入后台静默失败，请先打开窗口登录",
        res.ok ? "ok" : "err",
      );
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleTestWebSend(e: FormEvent) {
    e.preventDefault();
    if (!testChatName.trim() || !testText.trim()) {
      onToast("请先填写测试目标会话名（如你自己的名字或测试群）和消息内容", "err");
      return;
    }
    setBusy("web-test-send");
    try {
      const res = await api.testWebSenderSend({
        chatName: testChatName.trim(),
        text: testText.trim(),
        fillOnly: testFillOnly,
      });
      onToast(
        res.result.filledOnly
          ? `已定位「${res.result.resolvedChatTitle}」并填入输入框（未回车发送）`
          : `已通过飞书网页版向「${res.result.resolvedChatTitle}」发出测试消息！`,
        "ok",
      );
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleScanNow() {
    setBusy("scan");
    try {
      const res = await api.scanCopilotUnread();
      onToast(res.message || "扫描完成", res.ok ? "ok" : "err");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSimulate(e: FormEvent) {
    e.preventDefault();
    setBusy("simulate");
    try {
      const res = await api.simulateCopilot({
        chatType: simChatType,
        senderName: simSender,
        chatName: simChatName || undefined,
        messageText: simMessage,
        sendCard: simSendCard,
        respectDigest: simSendCard && simRespectDigest,
      });
      setSimSendCard(false);
      setSimRespectDigest(false);
      selectTab(`draft-${res.draft.id}`);
      onToast(
        res.draft.digestState === "queued"
          ? `模拟草稿 #${res.draft.id} 已进入定时汇总队列`
          : res.draft.cardMessageId
            ? `模拟草稿 #${res.draft.id} 已生成并推送交互卡片到飞书！`
            : `模拟草稿 #${res.draft.id} 已生成`,
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSetFocusMute(minutes: number) {
    setBusy("focus-mute");
    try {
      const res = await api.setCopilotFocus(minutes);
      onToast(
        minutes > 0 ? `已开启专注静音 ${minutes} 分钟（普通消息将暂存汇总队列）` : "已解除手动专注静音",
        "ok",
      );
      setStatus((prev) => (prev ? { ...prev, focus: res.focus } : prev));
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleFlushDigest() {
    setBusy("flush-digest");
    try {
      const res = await api.flushCopilotDigest(false);
      onToast(res.message, res.count > 0 ? "ok" : "err");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handlePreviewCalendar() {
    setBusy("cal-preview");
    try {
      const res = await api.getCopilotCalendarUpcoming(3, true);
      setCalendarPreview({ connected: res.connected, events: res.events });
      if (!res.connected) {
        onToast("尚未获取飞书日历只读权限，请先补齐权限并重新登录", "err");
      } else {
        onToast(`已拉取未来 3 天飞书日程（共 ${res.events.length} 场）`, "ok");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleAutostart(enabled: boolean) {
    setBusy("autostart");
    try {
      const res = await api.setDaemonAutostart(enabled);
      setServiceStatus(res.service);
      onToast(enabled ? "已开启无窗口开机自启" : "已关闭开机自启", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  function applyDraftResult(draft: CopilotDraftRecord, submitted?: ReplyEdit) {
    // A later edit may have been entered in another mount while the request was pending.
    if (
      submitted &&
      submitted.messageId === draft.feishuMessageId &&
      submitted === replyEdits.get(draft.id)
    ) {
      replyEdits.delete(draft.id);
    }
    setDrafts((prev) =>
      prev.map((item) =>
        item.id === draft.id &&
        item.feishuMessageId === draft.feishuMessageId &&
        !(item.updatedAt > draft.updatedAt)
          ? draft
          : item,
      ),
    );
  }

  async function refreshAll() {
    try {
      await Promise.all([loadCopilotRef.current(), onReloadApp()]);
    } catch {
      onToast("设置刷新失败，请稍后重试。", "err");
    }
  }

  async function handleSendDraft(d: CopilotDraftRecord, text: string) {
    if (!text.trim() || busy || !canEdit(d) || !config) return;
    const submitted = replyEdits.get(d.id);
    setBusy(`send-${d.id}`);
    try {
      const { draft } = await api.sendCopilotDraft(d.id, text.trim(), fillOnly ? "fill_only" : "send");
      applyDraftResult(draft, submitted);
      onToast(
        draft.feishuMessageId.startsWith("sim_")
          ? "演练成功，未向真实会话发送消息"
          : draft.replyMessageId.startsWith("web_fill_")
            ? "已填入网页版，请在飞书中手动确认发送"
            : "已以本人身份发送回复",
        "ok",
      );
      await loadCopilotRef.current();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onToast(message, "err");
      if (message.includes("发送方式")) await refreshAll();
      else await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  // Cancel synchronously on navigation so an expired timeout cannot send after unmount.
  useLayoutEffect(() => {
    return () => {
      if (!queuedReaction.current) return;
      queuedReaction.current = null;
      onToastRef.current("已离开飞书副驾，表情发送已撤销。", "ok");
    };
  }, []);

  function scheduleReaction(reaction: Reaction) {
    if (busy || queuedReaction.current) return;
    if (reaction.draft.feishuMessageId.startsWith("sim_")) {
      void handleReactDraft(reaction.draft, reaction.emoji);
      return;
    }
    setBusy("pending-reaction");
    setSeconds(4);
    queuedReaction.current = { ...reaction, until: Date.now() + 4000 };
    setPendingReaction(queuedReaction.current);
  }

  function cancelReaction() {
    if (!queuedReaction.current) return;
    queuedReaction.current = null;
    setPendingReaction(null);
    setBusy(null);
    onToast("已撤销，表情未发出", "ok");
  }

  useEffect(() => {
    if (!pendingReaction) return;
    if (!queuedReaction.current) {
      setPendingReaction(null);
      setBusy(null);
      return;
    }
    const { draft, emoji, until } = pendingReaction;
    const current = drafts.find(
      (item) => item.id === draft.id && item.feishuMessageId === draft.feishuMessageId,
    );
    if (!loaded || !current || !canEdit(current)) {
      cancelReaction();
      return;
    }
    function cancelOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") cancelReaction();
    }
    function cancelWhenHidden() {
      if (document.hidden) cancelReaction();
    }
    document.addEventListener("visibilitychange", cancelWhenHidden);
    window.addEventListener("keydown", cancelOnEscape);
    const clock = window.setInterval(
      () => setSeconds(Math.max(1, Math.ceil((until - Date.now()) / 1000))),
      250,
    );
    const timer = window.setTimeout(
      () => {
        if (queuedReaction.current !== pendingReaction) return;
        if (document.hidden || locationState().section !== "inbox") {
          cancelReaction();
          return;
        }
        queuedReaction.current = null;
        setPendingReaction(null);
        void handleReactDraft(draft, emoji);
      },
      Math.max(0, until - Date.now()),
    );
    return () => {
      document.removeEventListener("visibilitychange", cancelWhenHidden);
      window.removeEventListener("keydown", cancelOnEscape);
      window.clearInterval(clock);
      window.clearTimeout(timer);
    };
  }, [pendingReaction, drafts, loaded]);

  async function handleReactDraft(d: CopilotDraftRecord, emojiType: string) {
    setBusy(`react-${d.id}-${emojiType}`);
    try {
      const preset = getFeishuReactionPreset(emojiType);
      const submitted = replyEdits.get(d.id);
      const res = await api.reactCopilotDraft(d.id, emojiType);
      applyDraftResult(res.draft, submitted);
      const label = preset ? `${preset.emoji} ${preset.label}` : emojiType;
      onToast(
        res.draft.feishuMessageId.startsWith("sim_")
          ? `模拟草稿 #${d.id} 已演练表情回复 ${label}`
          : `已为草稿 #${d.id} 原消息添加表情回复 ${label}`,
        "ok",
      );
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  async function changeResolution(d: CopilotDraftRecord) {
    const resolve = d.status !== "resolved";
    setBusy(`resolve-${d.id}`);
    try {
      const updated = await api.resolveCopilotDraft(d.id, resolve, d.updatedAt);
      // Preserve any local reply edit across a reversible change of status.
      applyDraftResult(updated);
      onToast(resolve ? "已移至「已处理」，未发送消息" : "已恢复到待处理列表", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      await refreshAll();
      setBusy(null);
    }
  }

  async function dismissDraft(id: number) {
    setBusy(`dismiss-${id}`);
    try {
      const submitted = replyEdits.get(id);
      const { draft } = await api.dismissCopilotDraft(id);
      applyDraftResult(draft, submitted);
      onToast(`草稿 #${id} 已忽略`, "ok");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  async function handleInvestigateDraft(d: CopilotDraftRecord) {
    setBusy(`inv-${d.id}`);
    try {
      const res = await api.investigateLocalProjects({
        question: d.originalText,
        chatName: d.chatName,
        senderName: d.senderName,
      });
      setInvestigateMap((prev) => ({ ...prev, [d.id]: res }));
      if (res.ok) {
        onToast(
          `本地工程排查完成（${(res.durationMs / 1000).toFixed(1)}s，定位 ${res.locations.length} 处）`,
          "ok",
        );
      } else {
        onToast(res.error || "排查失败", "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDispatchDraftToAi(d: CopilotDraftRecord) {
    setBusy(`aicmd-${d.id}`);
    try {
      const prefix = config?.aiCommand?.prefix || "/ai";
      const res = await api.runAiCommand({
        rawText: `${prefix} #${d.id} 请结合草稿 #${d.id} 的定位结果，直接修复对应代码并运行编译/测试验证`,
        linkedDraftId: d.id,
        taskMode: "code",
        sendCard: true,
      });
      if ("knowledge" in res) return onToast(res.knowledge.message, res.knowledge.status === "error" ? "err" : "ok");
      onToast(`已派发 /ai 代码修复任务 #${res.item.id}，可在飞书或「/ai 代码助手」查看进度与 Diff`, "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDispatchDraftActionPlan(d: CopilotDraftRecord) {
    if (busy || !actionPlansEnabled || requiresConfirmationPolicy) return;
    setBusy(`action-${d.id}`);
    try {
      const prefix = config?.aiCommand?.prefix || "/ai";
      const res = await api.runAiCommand({
        rawText: `${prefix} #${d.id} 请结合草稿 #${d.id} 中的消息和链接，先只读核验本人相关记录与本机信息，拟定待确认的执行方案（确认后再代为写入/更新）`,
        linkedDraftId: d.id,
        taskMode: "action",
        sendCard: true,
      });
      if ("knowledge" in res) return onToast(res.knowledge.message, res.knowledge.status === "error" ? "err" : "ok");
      onToast(
        autonomousActions
          ? `已派发自主执行任务 #${res.item.id}，请在飞书查看进度。`
          : `已派发动作规划任务 #${res.item.id}，请在飞书卡片上确认方案后再写入。`,
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleProbeDraft(d: CopilotDraftRecord) {
    setBusy(`probe-${d.id}`);
    try {
      const submitted = replyEdits.get(d.id);
      const res = await api.probeCopilotDraft(d.id);
      applyDraftResult(res.draft, res.probe.ok ? submitted : undefined);

      onToast(
        res.probe.ok ? `探测完成并回填草稿：${res.probe.summary}` : `探测异常：${res.probe.summary}`,
        res.probe.ok ? "ok" : "err",
      );
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  async function handleResolveDraftLinks(d: CopilotDraftRecord, forceRefresh = false) {
    setBusy(`links-${d.id}`);
    try {
      const submitted = replyEdits.get(d.id);
      const res = await api.resolveCopilotDraftLinks(d.id, { forceRefresh });
      setLinkResolveMap((prev) => ({
        ...prev,
        [d.id]: {
          results: res.results,
          engineUsed: res.engineUsed,
          error: res.error,
        },
      }));
      applyDraftResult(res.draft, res.resolvedCount > 0 && !res.error ? submitted : undefined);
      if (res.resolvedCount > 0 && !res.error) {
        onToast(
          `已解析 ${res.resolvedCount} 个链接${res.fromCacheCount > 0 ? `（含 ${res.fromCacheCount} 个缓存命中）` : ""}并更新草稿`,
          "ok",
        );
      } else {
        onToast(res.error || "未能从链接中解析出有效内容", "err");
      }
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  const allowAutoInvestigation =
    config?.memory?.injectProjectsIntoDrafts && config.memory.autoInvestigateOnDraft;
  function refineChoice(id: number) {
    const choice = refineProjectMap[id];
    if (!allowAutoInvestigation && (!choice || choice === "auto")) return "none";
    return choice ?? "auto";
  }

  async function handleRefineDraft(d: CopilotDraftRecord) {
    const instruction = (refineInputMap[d.id] ?? "").trim();
    const projectChoice = refineChoice(d.id);
    let mode: DraftRefineMode = "auto";
    let projectIds: number[] | undefined;

    if (projectChoice === "none") {
      mode = "rewrite";
    } else if (projectChoice.startsWith("project:")) {
      const pid = Number.parseInt(projectChoice.slice("project:".length), 10);
      if (!localProjects.some((project) => project.id === pid && project.enabled)) {
        onToast("该工程已停用或不再可用，请重新选择。", "err");
        return;
      }
      projectIds = [pid];
      mode = "investigate";
    }

    if (!instruction && !projectIds) {
      onToast("请输入补充指示或选择要切换排查的本地工程", "err");
      return;
    }

    setBusy(`refine-${d.id}`);
    try {
      const submitted = replyEdits.get(d.id);
      const res = await api.refineCopilotDraft(d.id, {
        instruction,
        projectIds,
        mode,
      });
      if (res.error || !res.ok) {
        onToast(res.error || res.summaryNote || "追问未完成，已保留编辑。", "err");
        return;
      }
      applyDraftResult(res.draft, submitted);
      setRefineInputMap((prev) => ({ ...prev, [d.id]: "" }));
      onToast(res.summaryNote || `草稿 #${d.id} 已按指示继续推进并更新飞书卡片`, "ok");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  function replaceReply(draft: CopilotDraftRecord, label: string, run: () => void) {
    if (busy || !canEdit(draft)) return;
    if (replyEdits.get(draft.id)?.messageId === draft.feishuMessageId) {
      setDraftConfirm({ kind: "replace", draft, label, run });
    } else run();
  }

  function draftShortcuts(d: CopilotDraftRecord, more = false) {
    const modified = replyEdits.get(d.id)?.messageId === d.feishuMessageId;
    const simulated = d.feishuMessageId.startsWith("sim_");
    return (
      <DraftShortcuts
        pinned={shortcuts.pinned}
        more={more}
        suggested={cfg?.enableEmojiReactions ? d.suggestedReaction : undefined}
        simulated={simulated}
        busy={!config || busy !== null}
        onReact={(emoji) => {
          if (busy) return;
          const reaction = { draft: d, emoji };
          if (modified || (!simulated && fillOnly)) {
            setDraftConfirm({ kind: "reaction", reaction, edited: modified });
          } else scheduleReaction(reaction);
        }}
        onRewrite={(style) => {
          if (busy) return;
          if (modified) setDraftConfirm({ kind: "rewrite", draft: d, style });
          else void handleRegenerate(d, style);
        }}
        onRefine={() => {
          setOpenTools(d.id);
          requestAnimationFrame(() => document.getElementById("refine-" + d.id)?.focus());
        }}
      />
    );
  }

  async function handleRegenerate(current: CopilotDraftRecord, style: CopilotRewriteStyle) {
    const { id } = current;
    setBusy(`regen-${id}-${style ?? "default"}`);
    try {
      const submitted = replyEdits.get(id);
      const { draft } = await api.regenerateCopilotDraft(id, {
        style, replyText: submitted?.messageId === current.feishuMessageId ? submitted.text : undefined,
      });
      applyDraftResult(draft, submitted);

      const styleLabel =
        style === "concise"
          ? "更简短"
          : style === "polite"
            ? "更委婉"
            : style === "defer"
              ? "稍后处理"
              : "默认";
      onToast(`草稿 #${id} 已按「${styleLabel}」风格改写并同步飞书卡片`, "ok");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilotRef.current();
    } finally {
      setBusy(null);
    }
  }

  async function handleClearDrafts() {
    setBusy("clear");
    const submitted = new Map(replyEdits);
    try {
      const res = await api.clearCopilotDrafts();
      for (const [id, edit] of submitted) {
        if (replyEdits.get(id) === edit) replyEdits.delete(id);
      }
      setDrafts([]);

      setInvestigateMap({});
      setLinkResolveMap({});
      onToast(`已清空 ${res.deleted} 条副驾草稿`, "ok");
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setConfirmAction(null);
    }
  }

  async function handlePruneDrafts() {
    setBusy("prune");
    try {
      const res = await api.pruneCopilotDrafts();
      if (res.retentionHours <= 0) {
        onToast("当前已关闭自动过期清理（草稿自动清理时长为 0）", "ok");
      } else {
        onToast(res.deleted > 0 ? `已清理 ${res.deleted} 条过期草稿` : "暂无过期草稿", "ok");
      }
      await loadCopilotRef.current();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  const auth = status?.auth;
  const wsMeta = WS_STATE_LABELS[status?.wsState ?? "idle"] ?? WS_STATE_LABELS.idle;
  const webSender = status?.webSender;
  const webMeta = WEB_SENDER_LABELS[webSender?.state ?? "closed"] ?? WEB_SENDER_LABELS.closed;
  const pluginEnabled = Boolean(config?.feishuCopilot.enabled);
  const focus = status?.focus;
  const unsaved = replyEdits.size > 0 || sections.some(({ id }) => id !== "inbox" && hasCopilotChanges(id));
  // A filter, remote action or retention cleanup can hide the source of a local edit.
  const hiddenEdits = [...replyEdits].filter(
    ([id, edit]) => !drafts.some((d) => d.id === id && edit.messageId === d.feishuMessageId && canEdit(d)),
  );
  const applinkHost = config?.feishu.domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";

  const setupNeeded = status && (!auth?.authorized || !auth.tokenValid || auth.missingScopes.length > 0);
  const webChannel =
    config?.feishuCopilot.replyDeliveryMode === "web_browser" ||
    (config?.feishuCopilot.replyDeliveryMode === "auto" && !auth?.canSendViaOpenApi);
  const fillOnly = webChannel && config?.feishuCopilot.webAutoFillOnly;
  const counts = status?.counts;
  const cfg = config?.feishuCopilot;
  const enableLinkResolution = cfg?.enableLinkResolution;
  const enableQuickNetworkProbe = cfg?.enableQuickNetworkProbe;
  const actionPlansEnabled = config?.aiCommand?.enabled && config.aiCommand.allowExternalActionExecution;
  // Office mode allows planning only when writes require a separate user confirmation.
  const requiresConfirmationPolicy =
    !isDeveloperMode && config?.aiCommand?.executionPolicy !== "confirm_before_write";
  const autonomousActions = isDeveloperMode && config?.aiCommand?.executionPolicy === "autonomous";

  return (
    <div className="min-w-0 space-y-3 [overflow-wrap:anywhere] sm:space-y-5" data-dirty={unsaved}>
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">飞书副驾</h1>
          <p className="mt-1.5 text-sm text-zinc-500 dark:text-zinc-400">
            {status?.lastScanAt
              ? `上次巡检 ${new Date(status.lastScanAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
              : "扫描飞书未读消息，确认后以本人身份回复"}
            {status?.lastScanAt && status.lastScanSummary && <span> · {status.lastScanSummary}</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div id="copilot-autoScan" className="flex items-center gap-2 text-sm">
            后台巡检
            <Switch
              label="后台自动巡检"
              checked={pluginEnabled}
              disabled={!config || busy !== null}
              onChange={(next) => void handleTogglePlugin(next)}
            />
          </div>
          <button
            className={secondaryButton}
            title="刷新收件箱和状态"
            aria-label="刷新收件箱和状态"
            disabled={busy !== null}
            onClick={() => void refreshAll()}
          >
            <RefreshCw className="size-4" />
          </button>
          <button
            className={primaryButton}
            disabled={busy !== null || !auth?.authorized || !auth.tokenValid}
            onClick={() => void handleScanNow()}
          >
            <Play className="size-4" />
            {busy === "scan" ? "扫描中…" : "立即扫描"}
          </button>
        </div>
      </header>
      <nav
        aria-label="副驾分区"
        className="flex flex-wrap justify-between gap-x-1 border-b border-zinc-200 sm:justify-start sm:gap-x-5 dark:border-zinc-800"
      >
        {sections.map(({ id, title, Icon }) => (
          <button
            key={id}
            aria-current={section === id ? "page" : undefined}
            className={`-mb-px inline-flex items-center gap-1 border-b-2 px-0.5 py-2.5 text-xs font-medium sm:gap-2 sm:py-3 sm:text-sm ${
              section === id
                ? "border-blue-600 text-blue-600 dark:text-blue-400"
                : "border-transparent text-zinc-600 hover:text-blue-600 dark:text-zinc-400"
            }`}
            onClick={() => selectTab(id)}
          >
            <Icon className="hidden size-4 sm:block" />
            {title}
            {id === "inbox" && !!counts?.pending && (
              <span className="rounded-full bg-blue-50 px-2 text-xs text-blue-700 dark:bg-blue-500/20 dark:text-blue-300">
                {counts.pending}
              </span>
            )}
            {id !== "inbox" && hasCopilotChanges(id) && (
              <span title="未保存" aria-label="未保存" className="size-2 rounded-full bg-amber-500" />
            )}
          </button>
        ))}
      </nav>
      {loadError && (
        <div
          role="alert"
          className="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 dark:bg-rose-500/10 dark:text-rose-300"
        >
          加载失败 · {loadError}
          <button onClick={() => void loadCopilot()} className="ml-4 underline">
            重试
          </button>
        </div>
      )}
      {setupNeeded && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-800 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-200">
          {!auth?.authorized
            ? "连接飞书账号，自动检查未读消息并起草回复。"
            : !auth.tokenValid
              ? "飞书授权已过期，请重新授权。"
              : "部分飞书权限缺失，请补齐后重新授权。"}
          {(!config?.feishu.appId || !config.feishu.hasAppSecret) && onNavigate ? (
            <button className={primaryButton} onClick={() => onNavigate("/settings#feishu")}>
              配置飞书应用
            </button>
          ) : (
            section !== "channels" && (
              <button className={primaryButton} onClick={() => selectTab("channels")}>
                前往授权
              </button>
            )
          )}
        </div>
      )}
      {section === "channels" && (
        <>
          <div className="grid gap-4 xl:grid-cols-2 [&>div]:min-w-0">
            {/* User OAuth Card */}
            <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-blue-600" />
                  <h2 tabIndex={-1} id="copilot-auth" className="text-base font-semibold">
                    飞书账号授权
                  </h2>
                </div>
                <Badge tone={auth?.authorized && auth.tokenValid ? "live" : "standby"}>
                  {auth?.authorized ? (auth.tokenValid ? "已授权有效" : "Token 已过期") : "待授权"}
                </Badge>
              </div>

              {auth?.authorized ? (
                <div className="mt-3 space-y-1.5 rounded-lg bg-zinc-50 p-3 text-xs dark:bg-zinc-950">
                  <div>
                    <span className="text-zinc-500">已绑定用户：</span>
                    <span className="font-semibold">{auth.userName || "(未知姓名)"}</span>
                    {auth.email && <span className="ml-2 text-zinc-500">({auth.email})</span>}
                  </div>
                  <div className="font-mono text-xs text-zinc-500">open_id: {auth.openId || "-"}</div>
                  <div className="text-zinc-500">
                    自动续期（refresh_token）：
                    <span className={auth.hasRefreshToken ? "text-emerald-600" : "text-amber-600"}>
                      {auth.hasRefreshToken ? "已启用" : "未获取（约 2 小时后需重新登录）"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-zinc-500">
                    <div>
                      飞书历史消息只读检索：
                      <span
                        className={
                          auth.canSearchMessagesViaOpenApi
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-zinc-500 dark:text-zinc-400"
                        }
                      >
                        {auth.canSearchMessagesViaOpenApi
                          ? "已授权（支持自动翻查既往结论/链接）"
                          : "未开通（可选：一键补齐 search:message 后重新登录即可）"}
                      </span>
                    </div>
                    <div>
                      飞书日历只读：
                      <span
                        className={
                          auth.canReadCalendarViaOpenApi
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-zinc-500 dark:text-zinc-400"
                        }
                      >
                        {auth.canReadCalendarViaOpenApi
                          ? "已授权（支持日程感知起草 & 晨报日程）"
                          : "未开通（可选：补齐权限后重新登录即可）"}
                      </span>
                    </div>
                    {auth.canReadCalendarViaOpenApi && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handlePreviewCalendar()}
                        className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-white px-2 py-0.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                      >
                        <Calendar className="h-3 w-3" />
                        {busy === "cal-preview" ? "拉取中..." : "预览 3 天日程"}
                      </button>
                    )}
                  </div>
                  {calendarPreview && (
                    <div className="mt-1.5 space-y-1 rounded border border-zinc-200/80 bg-white p-2 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                      {calendarPreview.events.length === 0 ? (
                        <div className="text-zinc-500 dark:text-zinc-400">未来 3 天暂无已安排会议</div>
                      ) : (
                        calendarPreview.events.slice(0, 6).map((ev) => {
                          const startStr = ev.isAllDay
                            ? `${new Date(ev.startMs).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} 全天`
                            : `${new Date(ev.startMs).toLocaleString("zh-CN", {
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                                hour12: false,
                              })}`;
                          return (
                            <div
                              key={ev.eventId}
                              className="flex items-center justify-between gap-2 text-zinc-700 dark:text-zinc-200"
                            >
                              <span className="truncate font-medium">{ev.summary}</span>
                              <span className="shrink-0 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                                {startStr}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                  {auth.missingScopes.length > 0 && (
                    <div className="pt-1 text-amber-600 dark:text-amber-400">
                      尚缺用户权限：{auth.missingScopes.join(", ")}
                    </div>
                  )}
                </div>
              ) : (
                <p className="mt-2.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                  先点「一键补齐应用消息权限与回调」为你的 CyberStar 独立应用开通用户态消息读写与{" "}
                  <code>card.action.trigger</code>，再完成一次设备码或网页 OAuth 授权。
                </p>
              )}

              <div className="mt-3.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleStartUpgrade()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
                >
                  <ShieldPlus className="h-3.5 w-3.5" />
                  {busy === "upgrade" ? "生成中..." : "一键补齐消息权限与回调"}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleStartDeviceAuth()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {busy === "device-auth" ? "发起中..." : "设备码授权（推荐）"}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleWebOAuth()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  网页 OAuth 授权
                </button>
                {auth?.authorized && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setConfirmAction("logout")}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-500/30 dark:hover:bg-rose-500/10"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    退出授权
                  </button>
                )}
              </div>

              {upgradeSession && upgradeSession.url && (
                <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50/60 p-3 text-xs dark:border-blue-500/30 dark:bg-blue-500/10">
                  <div className="font-semibold text-blue-700 dark:text-blue-300">
                    {upgradeSession.status === "completed"
                      ? "✅ 应用权限与回调已升级完成"
                      : upgradeSession.status === "pending"
                        ? "请打开下方链接确认补齐 CyberStar 消息权限与卡片回调："
                        : `升级结束：${upgradeSession.error || upgradeSession.status}`}
                  </div>
                  <a
                    href={upgradeSession.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1.5 inline-flex items-center gap-1 break-all font-mono text-xs text-blue-600 underline dark:text-blue-400"
                  >
                    {upgradeSession.url}
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                </div>
              )}

              {deviceSession && (
                <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-xs dark:border-emerald-500/30 dark:bg-emerald-500/10">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                      {deviceSession.status === "authorized"
                        ? "✅ 设备码授权已完成"
                        : deviceSession.status === "pending"
                          ? "等待你在浏览器/飞书中确认授权..."
                          : `授权结束：${deviceSession.error || deviceSession.status}`}
                    </span>
                    {deviceSession.userCode && (
                      <code className="rounded bg-white px-2 py-0.5 font-mono text-xs font-bold text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100">
                        {deviceSession.userCode}
                      </code>
                    )}
                  </div>
                  {deviceSession.status === "pending" && (
                    <a
                      href={deviceSession.verificationUriComplete}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1.5 inline-flex items-center gap-1 break-all font-mono text-xs text-emerald-700 underline dark:text-emerald-300"
                    >
                      {deviceSession.verificationUriComplete}
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  )}
                </div>
              )}

              {status?.redirectCallbackUrl && (
                <div className="mt-2.5 text-xs text-zinc-400">
                  网页 OAuth 回调地址：<code className="break-all">{status.redirectCallbackUrl}</code>
                </div>
              )}
            </div>

            {/* WSClient Card */}
            <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Radio className="h-4 w-4 text-emerald-600" />
                  <h2 tabIndex={-1} id="copilot-ws" className="text-base font-semibold">
                    卡片回调
                  </h2>
                </div>
                <Badge tone={wsMeta.tone}>{wsMeta.label}</Badge>
              </div>

              <p className="mt-2.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                通过官方 SDK <code>WSClient</code> 建立本地出站长连接（无需公网域名），接收飞书 Card 2.0
                草稿卡片的「确认以本人身份发送 / 忽略」按钮回调（<code>card.action.trigger</code>）。
              </p>

              <div className="mt-3 rounded-lg bg-zinc-50 px-3 py-2 text-xs text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400">
                <div>最近巡检：{status?.lastScanSummary || "尚未执行"}</div>
                <div className="mt-0.5 text-xs text-zinc-500">
                  等待汇总
                  <span className="font-semibold text-indigo-600">
                    {status?.counts.digestQueued ?? 0}
                  </span>{" "}
                  条
                  {status?.lastDigestAt
                    ? ` · 上次汇总 ${new Date(status.lastDigestAt).toLocaleTimeString("zh-CN", { hour12: false })}`
                    : ""}
                </div>
                {status?.wsError && (
                  <div className="mt-1 text-rose-600 dark:text-rose-400">长连接异常：{status.wsError}</div>
                )}
              </div>

              <div className="mt-3.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleWsConnect(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
                >
                  <Radio className="h-3.5 w-3.5" />
                  建立/重连 WSClient
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleFlushDigest()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
                >
                  <Inbox className="h-3.5 w-3.5" />
                  {busy === "flush-digest" ? "推送中..." : "立即推送汇总卡"}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleWsConnect(false)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  断开长连接
                </button>
              </div>
            </div>

            {/* Web Browser Sender Card (Option A) */}
            <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-indigo-600" />
                  <h2 tabIndex={-1} id="copilot-webLogin" className="text-base font-semibold">
                    网页版发送
                  </h2>
                </div>
                <Badge tone={webMeta.tone}>{webMeta.label}</Badge>
              </div>

              <p className="mt-2.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                企业租户未开放 <code>im:message.send_as_user</code>{" "}
                时，通过本机独立持久化浏览器窗口登录飞书网页版，确认草稿后单条自动定位原会话并以你本人身份发出。
              </p>

              <div className="mt-3 space-y-1 rounded-lg bg-zinc-50 p-2.5 text-xs text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400">
                <div>
                  运行模式：
                  {webSender?.state === "closed"
                    ? "未启动"
                    : webSender?.headless
                      ? "后台无头静默（无窗口、不抢焦点）"
                      : webSender?.browserLabel || "可见登录窗口"}
                </div>
                {webSender?.currentUrl && (
                  <div className="truncate font-mono text-xs text-zinc-500">
                    页面：{webSender.currentUrl}
                  </div>
                )}
                {webSender?.lastSentAt && (
                  <div className="text-xs text-emerald-600">
                    最近发送：{new Date(webSender.lastSentAt).toLocaleString("zh-CN", { hour12: false })}
                  </div>
                )}
                {webSender?.lastError && (
                  <div className="text-rose-600 dark:text-rose-400">错误：{webSender.lastError}</div>
                )}
              </div>

              <div className="mt-3.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleOpenWebLogin()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Globe className="h-3.5 w-3.5" />
                  {busy === "web-open" ? "启动中..." : "打开飞书网页版登录"}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleCheckWebLogin()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
                >
                  检测登录
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleSwitchHeadless()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
                >
                  {busy === "web-headless" ? "切换中..." : "切后台静默"}
                </button>
                {webSender?.state !== "closed" && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleCloseWebBrowser()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    关闭浏览器
                  </button>
                )}
              </div>

              <details className="mt-3 rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800">
                <summary className="cursor-pointer font-medium text-zinc-700 dark:text-zinc-300">
                  定向测试网页版发送
                </summary>
                <form onSubmit={handleTestWebSend} className="mt-2.5 space-y-2">
                  <input
                    value={testChatName}
                    onChange={(e) => setTestChatName(e.target.value)}
                    placeholder="目标会话名（如你自己的名字 / 测试群）"
                    className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <input
                    value={testText}
                    onChange={(e) => setTestText(e.target.value)}
                    placeholder="测试消息内容"
                    className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
                      <input
                        type="checkbox"
                        checked={testFillOnly}
                        onChange={(e) => setTestFillOnly(e.target.checked)}
                      />
                      仅填入输入框（不回车）
                    </label>
                    <button
                      type="submit"
                      disabled={busy !== null}
                      className="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {busy === "web-test-send"
                        ? "执行中..."
                        : testFillOnly
                          ? "仅填入测试"
                          : "发送真实消息"}
                    </button>
                  </div>
                </form>
              </details>
            </div>
            <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-blue-600" />
                <h2 tabIndex={-1} id="copilot-simulator" className="text-base font-semibold">
                  副驾全链路模拟器
                </h2>
              </div>
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                生成一条模拟草稿，可在收件箱中演练回复。默认不向飞书推送卡片。
              </p>

              <form onSubmit={handleSimulate} className="mt-4 space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium">会话类型</label>
                    <select
                      aria-label="会话类型"
                      value={simChatType}
                      onChange={(e) => setSimChatType(e.target.value as CopilotChatType)}
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <option value="p2p">单聊（P2P）</option>
                      <option value="group">群聊</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium">发送人</label>
                    <input
                      aria-label="发送人"
                      value={simSender}
                      onChange={(e) => setSimSender(e.target.value)}
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                </div>

                {simChatType === "group" && (
                  <div>
                    <label className="mb-1 block text-xs font-medium">群聊名称</label>
                    <input
                      aria-label="群聊名称"
                      value={simChatName}
                      onChange={(e) => setSimChatName(e.target.value)}
                      placeholder="项目发布同步群"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-xs font-medium">模拟未读消息内容</label>
                  <textarea
                    rows={3}
                    aria-label="模拟未读消息内容"
                    value={simMessage}
                    onChange={(e) => setSimMessage(e.target.value)}
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex flex-col gap-1">
                    <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                      <input
                        type="checkbox"
                        checked={simSendCard}
                        onChange={(e) => setSimSendCard(e.target.checked)}
                      />
                      同步向飞书推送真实卡片
                    </label>
                    <label className="inline-flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                      <input
                        type="checkbox"
                        disabled={!simSendCard}
                        checked={simSendCard && simRespectDigest}
                        onChange={(e) => setSimRespectDigest(e.target.checked)}
                      />
                      按当前提醒范围和免打扰时段决定是否定时汇总
                    </label>
                  </div>
                  <button
                    type="submit"
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {busy === "simulate" ? "生成中..." : simSendCard ? "生成并推送卡片" : "生成模拟草稿"}
                  </button>
                </div>
              </form>
            </div>
          </div>{" "}
          {!serviceStatus && route.fieldName === "autostart" && (
            <p
              role="status"
              tabIndex={-1}
              id="copilot-autostart"
              className="text-sm text-zinc-500 dark:text-zinc-400"
            >
              暂未获取到开机自启状态，请检查后台服务是否运行。
            </p>
          )}
          {serviceStatus && (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-200 bg-white px-5 py-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-start gap-3">
                <div className="mt-0.5 rounded-lg bg-emerald-50 p-2 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300">
                  <Power className="h-4 w-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold" id="copilot-autostart" tabIndex={-1}>
                      后台无终端常驻与开机自启
                    </span>
                    <Badge tone={serviceStatus.autostartInstalled ? "live" : "neutral"}>
                      {serviceStatus.autostartInstalled ? "已开启开机自启" : "未开启开机自启"}
                    </Badge>
                  </div>
                  <div className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                    {serviceStatus.autostartLabel} · 当前 PID <code>{serviceStatus.pid}</code> · 已运行{" "}
                    {Math.floor(serviceStatus.uptimeSeconds / 60)} 分钟 · 日志：
                    <code className="text-xs">{serviceStatus.logPath}</code>
                  </div>
                </div>
              </div>
              {serviceStatus.autostartSupported && (
                <div className="flex items-center gap-2.5">
                  <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    登录自动后台运行
                  </span>
                  <Switch
                    label="登录自动后台运行"
                    checked={serviceStatus.autostartInstalled}
                    disabled={busy !== null}
                    onChange={(next) => void handleToggleAutostart(next)}
                  />
                </div>
              )}
            </div>
          )}
        </>
      )}
      {cfg && (
        <CopilotPreferences
          navigate={selectTab}
          section={section}
          saved={cfg}
          busy={busy}
          onConfigSaved={onConfigSaved}
          onUnsavedChange={refreshView}
          onToast={onToast}
          reload={async () => {
            await Promise.all([loadCopilotRef.current(), onReloadApp()]);
          }}
        />
      )}

      {draftInboxOpen && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              className="grid w-full grid-cols-3 items-center gap-1 sm:flex sm:w-auto sm:flex-wrap"
              role="group"
              aria-label="筛选草稿"
            >
              {(statusFilter === "outstanding" || statusFilter === "today_drafts") && (
                <span className="col-span-3 rounded-lg bg-blue-50 px-2 py-2 text-xs font-medium text-blue-700 sm:text-sm dark:bg-blue-500/20 dark:text-blue-300">
                  {DRAFT_STATUS_LABELS[statusFilter]}
                </span>
              )}
              {FILTERS.map((key) => {
                const count = counts?.[key === "all" ? "total" : key];
                return (
                  <button
                    key={key}
                    aria-pressed={statusFilter === key}
                    onClick={() => selectTab(key === "pending" ? "inbox" : key)}
                    className={`inline-flex items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs font-medium sm:gap-1.5 sm:px-2 sm:text-sm xl:px-3 ${
                      statusFilter === key
                        ? "bg-blue-50 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300"
                        : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
                    }`}
                  >
                    {DRAFT_STATUS_LABELS[key]}
                    {count !== undefined && (
                      <span
                        className={`text-xs tabular-nums ${key === "failed" && count > 0 ? "text-rose-600 dark:text-rose-400" : ""}`}
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="flex w-full min-w-0 flex-wrap items-center gap-2 min-[900px]:w-[344px] lg:w-auto">
              <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 focus-within:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900">
                <Search className="size-4 shrink-0 text-zinc-500" />
                <input
                  type="search"
                  aria-label="搜索草稿"
                  className="w-full min-w-0 text-sm outline-none lg:w-28 xl:w-36"
                  placeholder="搜索会话、消息"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
              <div
                role="group"
                id="copilot-focus"
                aria-label="专注静音"
                className="inline-flex min-h-9 items-stretch divide-x divide-zinc-200 rounded-lg border border-zinc-200 bg-white text-xs font-medium dark:divide-zinc-700 dark:border-zinc-700 dark:bg-zinc-900"
              >
                {[60, 120].map((minutes) => (
                  <button
                    key={minutes}
                    type="button"
                    aria-label={`专注 ${minutes / 60} 小时`}
                    title={`从现在起专注 ${minutes / 60} 小时，普通消息暂存汇总队列`}
                    disabled={busy !== null}
                    onClick={() => void handleSetFocusMute(minutes)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 hover:bg-zinc-100 disabled:opacity-50 sm:px-3 dark:hover:bg-zinc-800"
                  >
                    {minutes === 60 && (
                      <>
                        <BellOff className="size-3.5" />
                        专注
                      </>
                    )}
                    <span className="hidden sm:inline">{minutes / 60} 小时</span>
                    <span className="sm:hidden">{minutes / 60}h</span>
                  </button>
                ))}
              </div>
              {shortcuts.trigger}
            </div>
          </div>
          {focus?.active && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium">
                  {focus.reason === "manual"
                    ? `专注中 · 剩余约 ${focus.remainingMinutes} 分钟`
                    : focus.reason === "weekend"
                      ? "周末自动免打扰"
                      : `非工作时段免打扰（${cfg?.quietWorkStart}–${cfg?.quietWorkEnd} 为工作时间）`}
                </span>
                <span>
                  {cfg?.quietAllowUrgentMentions
                    ? "普通消息暂存汇总，@我 和高优消息仍会提醒"
                    : "所有新消息暂存汇总"}
                </span>
              </div>
              {focus.reason === "manual" ? (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleSetFocusMute(0)}
                  className="rounded-lg border border-amber-300 px-3 py-1.5 font-medium hover:bg-amber-100 disabled:opacity-50 dark:border-amber-500/50 dark:hover:bg-amber-500/10"
                >
                  结束专注
                </button>
              ) : (
                <button
                  type="button"
                  className="py-1.5 font-medium underline"
                  onClick={() => selectTab("strategy/quietHoursEnabled")}
                >
                  调整免打扰
                </button>
              )}
            </div>
          )}
          {shortcuts.editor}
          {loaded && !busy && hiddenEdits.length > 0 && (
            <details className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
              <summary className="cursor-pointer">
                {hiddenEdits.length} 条手动编辑不在当前可回复列表中
              </summary>
              <p className="mt-2 text-xs">原草稿可能已被处理、清理或筛选掉。刷新页面前请复制需要的文字。</p>
              {hiddenEdits.map(([id, edit]) => (
                <div key={id} className="my-2 flex flex-wrap items-center justify-between gap-2">
                  <button type="button" className="underline" onClick={() => selectTab("draft-" + id)}>
                    查看草稿 #{id}
                  </button>
                  <button
                    type="button"
                    className="text-xs"
                    disabled={busy !== null}
                    onClick={() => setDiscard({ id, edit })}
                  >
                    放弃本地修改
                  </button>
                  <textarea
                    readOnly
                    rows={2}
                    aria-label={`草稿 #${id} 的手写内容`}
                    value={edit.text}
                    className="block w-full rounded-lg bg-white p-2 dark:bg-zinc-900"
                  />
                </div>
              ))}
            </details>
          )}
          {loaded && draftId && !drafts.some((d) => d.id === draftId) && !query && (
            <p className="text-sm text-zinc-500" role="status">
              未找到草稿 #{draftId}，可能已被清理。
              <button className="ml-2 text-blue-600 dark:text-blue-400" onClick={() => selectTab("inbox")}>
                返回待确认
              </button>
            </p>
          )}
          {!loaded ? (
            !loadError && (
              <p role="status" className="py-12 text-center text-sm text-zinc-500">
                加载草稿中…
              </p>
            )
          ) : drafts.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-2xl border border-zinc-200 bg-white px-6 py-14 text-center dark:border-zinc-800 dark:bg-zinc-900">
              <div className="mb-2 flex size-12 items-center justify-center rounded-2xl bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">
                {query ? <Search /> : <CheckCheck />}
              </div>
              <h2 className="font-semibold">
                {query
                  ? "未找到匹配的草稿"
                  : statusFilter === "pending"
                    ? "暂无待确认的回复"
                    : "当前筛选下暂无记录"}
              </h2>
              <p className="text-sm text-zinc-500 dark:text-zinc-400">
                {query
                  ? "试试更短的关键词，或切换筛选条件。"
                  : setupNeeded
                    ? "连接飞书后，新的回复草稿会显示在这里。"
                    : pluginEnabled
                      ? "需要你回复的消息会在巡检后显示在这里。"
                      : "你可以手动扫描，也可以开启后台巡检。"}
              </p>
              <button
                onClick={() => (query ? setSearch("") : selectTab("channels"))}
                className="mt-2 text-sm font-medium text-blue-600 dark:text-blue-400"
              >
                {query ? "清空搜索" : "查看通道与模拟器"}
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {drafts.map((d) => {
                const isSim = d.feishuMessageId.startsWith("sim_");
                const filled = d.replyMessageId.startsWith("web_fill_") && d.status === "pending";
                const editable = canEdit(d);
                const cached = replyEdits.get(d.id);
                const modified = editable && cached && cached.messageId === d.feishuMessageId;
                const currentText = modified ? cached.text : d.editedReply || d.suggestedReply;
                const showTools = editable && openTools === d.id;
                return (
                  <article
                    key={d.id}
                    id={`draft-${d.id}`}
                    className={`min-w-0 scroll-mt-5 rounded-2xl border bg-white p-3.5 shadow-xs sm:p-5 dark:bg-zinc-900 ${
                      draftId === d.id
                        ? "border-blue-400 ring-2 ring-blue-500/10"
                        : "border-zinc-200 dark:border-zinc-800"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <div
                          aria-hidden
                          className="mr-1 grid size-9 place-items-center rounded-xl bg-blue-50 font-semibold text-blue-700 dark:bg-blue-500/15 dark:text-blue-300"
                        >
                          {Array.from(d.senderName || "?")[0]}
                        </div>
                        <h2 className="font-semibold">{d.senderName || "未知发送人"}</h2>
                        <span className="text-sm text-zinc-500 dark:text-zinc-400">
                          {d.chatType === "p2p" ? "单聊" : d.chatName}
                        </span>
                        {d.urgency === "high" && <Badge tone="high">高优先级</Badge>}
                        {d.urgency === "low" && <Badge tone="neutral">低优先级</Badge>}
                        {filled ? (
                          <Badge tone="standby">待手动发送</Badge>
                        ) : (
                          (statusFilter === "all" || d.status !== "pending") && (
                            <Badge
                              tone={
                                d.status === "sent"
                                  ? "forwarded"
                                  : d.status === "failed"
                                    ? "failed"
                                    : "neutral"
                              }
                            >
                              {DRAFT_STATUS_LABELS[d.status]}
                            </Badge>
                          )
                        )}
                        {isSim && <Badge tone="dry_run">模拟演练</Badge>}
                        {d.digestState === "queued" && d.status === "pending" && <Badge tone="standby">待汇总</Badge>}
                        {d.reactionSent && (
                          <Badge tone="live">
                            已回复 {getFeishuReactionPreset(d.reactionSent)?.label || d.reactionSent}
                          </Badge>
                        )}
                      </div>
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">
                        #{d.id} ·{" "}
                        {new Date(d.messageCreatedAt).toLocaleString("zh-CN", {
                          month: "numeric",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>

                    <div className="mt-3 space-y-2 text-sm leading-relaxed">
                      {d.aiSummary && (
                        <p className="flex items-start gap-2 font-medium">
                          <Sparkles className="mt-1 size-4 shrink-0 text-blue-600 dark:text-blue-400" />
                          {d.aiSummary}
                        </p>
                      )}
                      {d.aiSummary && d.originalText?.length > 150 ? (
                        <details className="text-zinc-600 dark:text-zinc-400">
                          <summary className="cursor-pointer text-xs">查看原消息</summary>
                          <p className="mt-1.5 whitespace-pre-wrap">{d.originalText}</p>
                        </details>
                      ) : (
                        d.originalText && (
                          <p className="whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                            {d.originalText}
                          </p>
                        )
                      )}
                      {d.aiReason && (
                        <details
                          className="text-xs text-zinc-500 dark:text-zinc-400"
                          open={!d.aiSummary || !d.originalText || d.aiReason.length <= 150}
                        >
                          <summary className="cursor-pointer">判断依据</summary>
                          <p className="mt-1 whitespace-pre-wrap leading-relaxed">{d.aiReason}</p>
                        </details>
                      )}
                      {d.errorMessage && d.status !== "resolved" && (
                        <p role="alert" className="text-rose-600 dark:text-rose-400">
                          {d.errorMessage}
                        </p>
                      )}
                    </div>

                    {editable ? (
                      <div className="mt-4">
                        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                          <label
                            htmlFor={`reply-${d.id}`}
                            className="font-medium text-zinc-700 dark:text-zinc-200"
                          >
                            回复草稿
                          </label>
                          {modified && (
                            <button
                              disabled={busy !== null}
                              onClick={() => editReply(d, d.editedReply || d.suggestedReply)}
                              className="inline-flex items-center gap-1 hover:text-blue-600"
                            >
                              <Undo2 className="size-3" />
                              已修改 · 恢复原稿
                            </button>
                          )}
                          {cfg?.appendAiGeneratedTag && (
                            <span>发送时附加 {cfg.aiGeneratedTagText || DEFAULT_AI_GENERATED_TAG}</span>
                          )}
                        </div>
                        <textarea
                          rows={2}
                          id={`reply-${d.id}`}
                          value={currentText}
                          readOnly={busy !== null}
                          aria-invalid={!currentText.trim()}
                          onChange={(e) => editReply(d, e.target.value)}
                          className="block w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-sm leading-relaxed outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10 dark:border-zinc-700 dark:bg-zinc-950"
                        />
                        {!currentText.trim() && (
                          <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">
                            请输入回复内容后再发送。
                          </p>
                        )}
                      </div>
                    ) : (
                      currentText && (
                        <p className="mt-3 whitespace-pre-wrap rounded-xl bg-zinc-50 p-3 text-sm dark:bg-zinc-950">
                          {d.status === "resolved" && <span className="mb-1 block text-xs text-zinc-500 dark:text-zinc-400">原草稿</span>}
                          {currentText}
                        </p>
                      )
                    )}
                    {filled && (
                      <p role="status" className="mt-3 text-sm text-amber-700 dark:text-amber-300">
                        已填入飞书网页版，请前往会话确认发送。发送后可点「我已处理」。
                      </p>
                    )}
                    {d.status === "resolved" && (
                      <p className="mt-3 text-sm text-emerald-700 dark:text-emerald-300">
                        {d.resolution === "reply" ? "检测到你已在原会话回复，副驾不会重复发送。"
                          : d.resolution === "task" ? "AI 任务结果已同步到原会话。"
                          : "你已手动标记处理，副驾未发送这份草稿。"}
                      </p>
                    )}
                    {editable && draftShortcuts(d)}
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2 max-sm:[&>button]:px-2 max-sm:[&>button]:text-xs">
                        {editable && (
                          <>
                            <button
                              className={primaryButton}
                              disabled={busy !== null || !config || !currentText.trim()}
                              onClick={() => void handleSendDraft(d, currentText)}
                            >
                              <Send className="size-4" />
                              {busy === `send-${d.id}`
                                ? "处理中…"
                                : isSim
                                  ? "确认发送（演练）"
                                  : fillOnly
                                    ? "填入飞书网页版"
                                    : "确认以本人身份发送"}
                            </button>
                            <button
                              className={secondaryButton}
                              disabled={busy !== null}
                              onClick={() => replaceReply(d, "确认忽略", () => void dismissDraft(d.id))}
                            >
                              忽略
                            </button>
                            <button
                              className={secondaryButton}
                              aria-expanded={showTools}
                              onClick={() => setOpenTools(showTools ? null : d.id)}
                            >
                              <MoreHorizontal className="size-4" />
                              更多操作
                            </button>
                          </>
                        )}
                        {(editable || filled || d.status === "resolved") && (
                          <button
                            className={secondaryButton}
                            disabled={busy !== null}
                            onClick={() => void changeResolution(d)}
                          >
                            {d.status === "resolved" ? <><Undo2 className="size-4" />恢复待处理</>
                              : <><CheckCheck className="size-4" />我已处理</>}
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-3 text-xs text-zinc-400">
                        {d.cardMessageId && <span>卡片已推送</span>}
                        {d.chatId.startsWith("oc_") && (
                          <a
                            href={`https://${applinkHost}/client/chat/open?openChatId=${encodeURIComponent(d.chatId)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400"
                          >
                            打开飞书原对话
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                    </div>

                    {showTools && (
                      <div className="mt-4 border-t border-zinc-100 pt-2 dark:border-zinc-800">
                        <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-blue-200/80 bg-blue-50/40 p-2 dark:border-blue-500/30 dark:bg-blue-500/10">
                          <select
                            aria-label="改写参考工程"
                            value={refineChoice(d.id)}
                            disabled={busy !== null}
                            onChange={(e) =>
                              setRefineProjectMap((prev) => ({
                                ...prev,
                                [d.id]: e.target.value,
                              }))
                            }
                            className="min-w-0 max-w-full rounded-md border border-blue-200 bg-white px-2 py-1 text-xs outline-none disabled:opacity-50 dark:border-blue-500/30 dark:bg-zinc-900"
                          >
                            {allowAutoInvestigation && (
                              <option value="auto">自动判断（追问 / 换工程）</option>
                            )}
                            <option value="none">不查工程（仅按指示改写）</option>
                            {localProjects.map((p) => (
                              <option key={p.id} value={`project:${p.id}`}>
                                {p.name}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            id={"refine-" + d.id}
                            aria-label="补充改写指示"
                            value={refineInputMap[d.id] ?? ""}
                            disabled={busy !== null}
                            onChange={(e) =>
                              setRefineInputMap((prev) => ({
                                ...prev,
                                [d.id]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey && !busy) {
                                e.preventDefault();
                                replaceReply(d, "继续追问", () => void handleRefineDraft(d));
                              }
                            }}
                            placeholder="补充指示，或选择工程重新排查"
                            className="min-w-0 basis-48 flex-1 rounded-md border border-blue-200 bg-white px-2.5 py-1 text-xs outline-none focus:border-blue-400 disabled:opacity-50 dark:border-blue-500/30 dark:bg-zinc-900"
                          />
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => replaceReply(d, "继续追问", () => void handleRefineDraft(d))}
                            className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          >
                            {busy === `refine-${d.id}` ? "处理中…" : "继续追问"}
                          </button>
                        </div>
                        {draftShortcuts(d, true)}
                        <div className="mt-3 flex flex-wrap gap-2">
                          {enableLinkResolution && /https?:\/\//i.test(d.originalText) && (
                            <button
                              type="button"
                              disabled={busy !== null}
                              onClick={() =>
                                replaceReply(
                                  d,
                                  "解析链接",
                                  () => void handleResolveDraftLinks(d, d.aiReason.includes("🔗 已解析")),
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
                            >
                              {busy === `links-${d.id}`
                                ? "Agent 解析中..."
                                : d.aiReason.includes("🔗 已解析")
                                  ? "刷新链接解析"
                                  : "Agent 解析链接"}
                            </button>
                          )}
                          {actionPlansEnabled &&
                            (/https?:\/\/[^\s]*\/(?:base|sheets|docx|wiki|task|approval)\//i.test(
                              d.originalText,
                            ) ||
                              /资产盘点|资产台账|更新状态|填表|多维表格|电子表格|飞书表格|台账|第\s*[一二三四五六七八九十\d]+\s*列/i.test(
                                d.originalText,
                              )) && (
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  disabled={busy !== null || requiresConfirmationPolicy}
                                  aria-describedby={
                                    requiresConfirmationPolicy ? `action-policy-${d.id}` : undefined
                                  }
                                  onClick={() => void handleDispatchDraftActionPlan(d)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1.5 text-xs font-medium text-teal-800 hover:bg-teal-100 disabled:opacity-50 dark:border-teal-500/30 dark:bg-teal-500/15 dark:text-teal-300 dark:hover:bg-teal-500/25"
                                >
                                  <Bot className="h-3.5 w-3.5" />
                                  {busy === `action-${d.id}`
                                    ? "派发中…"
                                    : autonomousActions
                                      ? "Agent 自主执行（可能直接写入）"
                                      : "Agent 拟定代写方案"}
                                </button>
                                {requiresConfirmationPolicy && (
                                  <p
                                    className="text-xs text-amber-700 dark:text-amber-300"
                                    id={`action-policy-${d.id}`}
                                  >
                                    办公模式仅支持先拟定方案。请在研发模式的「AI 任务 →
                                    执行策略」中切换为「写入前确认」。
                                  </p>
                                )}
                              </div>
                            )}
                          {enableQuickNetworkProbe &&
                            /\b(?:ping|mtr|tracert|nslookup|dns)\b|丢包|延迟|解析|接口|502|503|504|通不通/i.test(
                              `${d.originalText} ${d.aiSummary}`,
                            ) && (
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => replaceReply(d, "网络探测", () => void handleProbeDraft(d))}
                                className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300 dark:hover:bg-amber-500/25"
                              >
                                {busy === `probe-${d.id}` ? "探测中..." : "只读网络自检"}
                              </button>
                            )}
                          {isDeveloperMode && (
                            <>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleInvestigateDraft(d)}
                                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
                              >
                                <Code2 className="h-3.5 w-3.5" />
                                {busy === `inv-${d.id}` ? "排查中..." : "AI 查本地工程"}
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleDispatchDraftToAi(d)}
                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
                              >
                                <Terminal className="h-3.5 w-3.5" />
                                {busy === `aicmd-${d.id}` ? "派发中..." : "/ai 直接修复"}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                    {linkResolveMap[d.id] && (
                      <div className="mt-3 space-y-2 rounded-lg border border-sky-200/80 bg-sky-50/40 p-3 text-xs dark:border-sky-500/30 dark:bg-sky-500/10">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-sky-900 dark:text-sky-200">
                            🔗 本地 Agent 链接解析结果（{linkResolveMap[d.id].engineUsed}）
                          </span>
                          {linkResolveMap[d.id].error && (
                            <span className="text-xs text-rose-600 dark:text-rose-400">
                              {linkResolveMap[d.id].error}
                            </span>
                          )}
                        </div>
                        {linkResolveMap[d.id].results.map((item) => (
                          <div
                            key={item.normalizedUrl || item.url}
                            className="space-y-1 rounded-md border border-sky-200/70 bg-white/80 p-2.5 dark:border-sky-500/20 dark:bg-zinc-900/60"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-zinc-800 dark:text-zinc-100">
                                {item.title || item.sourceType || "链接内容"}
                              </span>
                              {item.sourceType && <Badge tone="neutral">{item.sourceType}</Badge>}
                              {item.toolUsed && <Badge tone="live">{item.toolUsed}</Badge>}
                              {item.cached && <Badge tone="standby">缓存命中</Badge>}
                              {!item.ok && <Badge tone="error">未解析</Badge>}
                            </div>
                            <div className="truncate font-mono text-xs text-zinc-400">{item.url}</div>
                            {item.ok ? (
                              <>
                                {item.summary && (
                                  <p className="leading-relaxed text-zinc-700 dark:text-zinc-300">
                                    {item.summary}
                                  </p>
                                )}
                                {item.keyPoints.length > 0 && (
                                  <ul className="list-disc space-y-0.5 pl-4 text-xs text-zinc-600 dark:text-zinc-400">
                                    {item.keyPoints.map((kp, i) => (
                                      <li key={i}>{kp}</li>
                                    ))}
                                  </ul>
                                )}
                                {item.actionItems.length > 0 && (
                                  <div className="text-xs font-medium text-amber-700 dark:text-amber-300">
                                    待确认：{item.actionItems.join("；")}
                                  </div>
                                )}
                              </>
                            ) : (
                              <div className="text-xs text-rose-600 dark:text-rose-400">
                                原因：{item.error || "无可用内容"}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {investigateMap[d.id] && (
                      <div className="mt-3 space-y-2 rounded-lg border border-indigo-200/80 bg-indigo-50/40 p-3 text-xs dark:border-indigo-500/30 dark:bg-indigo-500/10">
                        {!investigateMap[d.id].ok ? (
                          <div className="text-rose-600 dark:text-rose-400">
                            排查失败：{investigateMap[d.id].error}
                          </div>
                        ) : (
                          <>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-indigo-900 dark:text-indigo-200">
                                🔍 {investigateMap[d.id].summary}
                              </span>
                              {investigateMap[d.id].suggestedReply && editable && (
                                <button
                                  type="button"
                                  disabled={busy !== null}
                                  onClick={() =>
                                    replaceReply(d, "填入回复框", () => {
                                      editReply(d, investigateMap[d.id].suggestedReply);
                                      onToast("已将排查建议填入回复框", "ok");
                                    })
                                  }
                                  className="rounded bg-indigo-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-indigo-700"
                                >
                                  填入回复框
                                </button>
                              )}
                            </div>
                            <div className="whitespace-pre-wrap text-xs text-zinc-700 dark:text-zinc-200">
                              {investigateMap[d.id].analysis}
                            </div>
                            {investigateMap[d.id].locations.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {investigateMap[d.id].locations.map((loc, idx) => (
                                  <button
                                    key={`${loc.absPath}-${loc.line}-${idx}`}
                                    type="button"
                                    onClick={() =>
                                      void api
                                        .openProjectInEditor({
                                          absPath: loc.absPath,
                                          line: loc.line,
                                          editor: "vscode",
                                        })
                                        .then(() =>
                                          onToast(`已在 VS Code 打开 ${loc.relPath}:${loc.line}`, "ok"),
                                        )
                                        .catch((err) =>
                                          onToast(err instanceof Error ? err.message : String(err), "err"),
                                        )
                                    }
                                    className="inline-flex items-center gap-1 rounded bg-blue-600 px-2 py-0.5 font-mono text-xs font-medium text-white hover:bg-blue-700"
                                  >
                                    <Code2 className="h-3 w-3" />
                                    {loc.project}/{loc.relPath}:{loc.line}
                                  </button>
                                ))}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
              {drafts.length === 50 && (
                <p className="text-center text-xs text-zinc-500">
                  已显示 {drafts.length} 条草稿，可使用搜索缩小范围。
                </p>
              )}
            </div>
          )}
          <details className="text-sm text-zinc-500 dark:text-zinc-400">
            <summary className="cursor-pointer">保留与清理</summary>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span>
                {cfg?.draftRetentionHours
                  ? `已处理保留 ${cfg.draftRetentionHours} 小时，待确认与失败保留 ${cfg.pendingDraftRetentionHours ?? 72} 小时`
                  : "已关闭自动清理"}
              </span>
              {(config?.feishuCopilot.draftRetentionHours ?? 24) > 0 && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handlePruneDrafts()}
                  className="inline-flex items-center gap-1 rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-500 hover:border-blue-300 hover:text-blue-600 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-blue-500/50 dark:hover:text-blue-400"
                >
                  <Clock className="h-3 w-3" />
                  清理过期
                </button>
              )}
              {(counts?.total ?? 0) > 0 && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => setConfirmAction("clear-drafts")}
                  className="inline-flex items-center gap-1 rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-500 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
                >
                  <Trash2 className="h-3 w-3" />
                  清空全部草稿
                </button>
              )}
            </div>
          </details>
        </>
      )}
      {pendingReaction && (
        <div className="fixed inset-x-3 bottom-4 z-40 mx-auto flex w-fit max-w-[calc(100%-1.5rem)] items-center gap-3 rounded-xl bg-zinc-900 px-4 py-2 text-sm text-white shadow-lg dark:bg-zinc-100 dark:text-zinc-900">
          <span role="status">
            {seconds} 秒后向「
            {pendingReaction.draft.chatName || pendingReaction.draft.senderName || "原会话"}」发送表情{" "}
            {getFeishuReactionPreset(pendingReaction.emoji)?.emoji}。离开收件箱或切到后台将撤销。
          </span>
          <button
            className="shrink-0 rounded-lg border border-current px-3 py-1.5 font-medium"
            onClick={cancelReaction}
          >
            撤销发送
          </button>
        </div>
      )}
      {discard && (
        <ConfirmDialog
          open
          title="放弃本地修改？"
          description={`草稿 #${discard.id} 的手写内容将被清除，原草稿不受影响。`}
          confirmLabel="放弃修改"
          onCancel={() => setDiscard(null)}
          onConfirm={() => {
            if (replyEdits.get(discard.id) === discard.edit) replyEdits.delete(discard.id);
            setDiscard(null);
          }}
        />
      )}
      {draftConfirm && (
        <ConfirmDialog
          open
          title={draftConfirm.kind === "reaction" ? "确认回复表情？" : "覆盖手动编辑的草稿？"}
          description={
            draftConfirm.kind === "replace"
              ? `「${draftConfirm.label}」成功后，当前手动编辑的文字将不再保留。`
              : draftConfirm.kind === "rewrite"
                ? "AI 将根据当前编辑的文字改写回复，成功后替换原稿并更新飞书卡片。"
                : (draftConfirm.reaction.draft.feishuMessageId.startsWith("sim_")
                    ? "这是模拟草稿，演练后将标为已处理。"
                    : `表情会直接发到「${draftConfirm.reaction.draft.chatName || draftConfirm.reaction.draft.senderName || "原会话"}」并标记为已发送。${fillOnly ? "网页版仅填入设置只适用于文字回复。" : ""}`) +
                  (draftConfirm.edited ? "手动编辑的文字不会发送，也不会保留。" : "")
          }
          confirmLabel={
            draftConfirm.kind === "replace"
              ? draftConfirm.label
              : draftConfirm.kind === "rewrite"
                ? "确认改写"
                : "确认回复 " + getFeishuReactionPreset(draftConfirm.reaction.emoji)?.emoji
          }
          busy={busy !== null}
          danger={false}
          onCancel={() => setDraftConfirm(null)}
          onConfirm={() => {
            const draft =
              draftConfirm.kind === "reaction" ? draftConfirm.reaction.draft : draftConfirm.draft;
            const current = drafts.find(
              (item) => item.id === draft.id && item.feishuMessageId === draft.feishuMessageId,
            );
            setDraftConfirm(null);
            if (!loaded || !current || !canEdit(current) || current.updatedAt !== draft.updatedAt) {
              onToast("草稿状态已变化，请重新检查。", "err");
              return;
            }
            if (draftConfirm.kind === "rewrite") void handleRegenerate(draft, draftConfirm.style);
            else if (draftConfirm.kind === "replace") draftConfirm.run();
            else scheduleReaction(draftConfirm.reaction);
          }}
        />
      )}
      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction === "logout" ? "退出飞书用户态授权？" : "清空全部副驾草稿？"}
        description={
          confirmAction === "logout"
            ? "退出后将停止未读消息扫描与用户态 API 调用，之后需重新通过设备码或网页 OAuth 授权。"
            : `将删除本地数据库中的全部副驾草稿记录（共 ${status?.counts.total ?? drafts.length} 条）${replyEdits.size ? `及 ${replyEdits.size} 条手动编辑` : ""}，操作不可撤销。`
        }
        confirmLabel={confirmAction === "logout" ? "确认退出授权" : "确认清空"}
        busy={busy === "logout" || busy === "clear"}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (confirmAction === "logout") void handleLogout();
          else if (confirmAction === "clear-drafts") void handleClearDrafts();
        }}
      />
    </div>
  );
}
