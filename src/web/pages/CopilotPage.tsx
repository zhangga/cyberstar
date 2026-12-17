import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  BellOff,
  Bot,
  Calendar,
  ChevronDown,
  ChevronRight,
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
  XCircle,
} from "lucide-react";
import { FEISHU_REACTION_PRESETS, getFeishuReactionPreset } from "../../shared/reactions.js";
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
  type ReplyDeliveryMode,
  type ResolvedLinkSummary,
  type SafeAppConfig,
  type WebBrowserChannel,
} from "../../shared/schemas.js";
import { api, ApiError } from "../lib/api";
import { Badge, Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

const DRAFT_STATUS_LABELS: Record<string, string> = {
  pending: "待确认",
  sending: "网页发送中...",
  sent: "已发送",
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
  onReloadApp,
  onToast,
}: {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onReloadApp: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [status, setStatus] = useState<CopilotStatusResponse | null>(null);
  const [serviceStatus, setServiceStatus] = useState<DaemonServiceStatus | null>(null);
  const [drafts, setDrafts] = useState<CopilotDraftRecord[]>([]);
  const [draftInboxOpen, setDraftInboxOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [editMap, setEditMap] = useState<Record<number, string>>({});
  const [investigateMap, setInvestigateMap] = useState<Record<number, ProjectInvestigationResult>>({});
  const [linkResolveMap, setLinkResolveMap] = useState<
    Record<number, { results: ResolvedLinkSummary[]; engineUsed: string; error?: string }>
  >({});
  const [localProjects, setLocalProjects] = useState<LocalProjectRecord[]>([]);
  const [refineInputMap, setRefineInputMap] = useState<Record<number, string>>({});
  const [refineProjectMap, setRefineProjectMap] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<"logout" | "clear-drafts" | null>(null);
  const dirtyEditIdsRef = useRef<Set<number>>(new Set());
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
  const [simSendCard, setSimSendCard] = useState(true);
  const [simRespectDigest, setSimRespectDigest] = useState(false);

  // Config form
  const [pollInterval, setPollInterval] = useState(20);
  const [excludeMuted, setExcludeMuted] = useState(true);
  const [scanMutedForMentions, setScanMutedForMentions] = useState(true);
  const [includeMentionAll, setIncludeMentionAll] = useState(false);
  const [includeBotMentions, setIncludeBotMentions] = useState(true);
  const [includeThreadReplies, setIncludeThreadReplies] = useState(true);
  const [includeP2P, setIncludeP2P] = useState(true);
  const [includeGroups, setIncludeGroups] = useState(true);
  const [maxChatsPerScan, setMaxChatsPerScan] = useState(15);
  const [lookbackMinutes, setLookbackMinutes] = useState(60);
  const [maxNewDraftsPerScan, setMaxNewDraftsPerScan] = useState(5);
  const [wsCallbacksEnabled, setWsCallbacksEnabled] = useState(true);
  const [enableImageRecognition, setEnableImageRecognition] = useState(true);
  const [enableFileReading, setEnableFileReading] = useState(true);
  const [enableHistorySearch, setEnableHistorySearch] = useState(true);
  const [enableQuickNetworkProbe, setEnableQuickNetworkProbe] = useState(true);
  const [enableLinkResolution, setEnableLinkResolution] = useState(true);
  const [autoResolveInternalLinks, setAutoResolveInternalLinks] = useState(true);
  const [linkResolverDomainsText, setLinkResolverDomainsText] = useState("");
  const [enableEmojiReactions, setEnableEmojiReactions] = useState(true);
  const [calendarAwareDrafts, setCalendarAwareDrafts] = useState(true);
  const [calendarPreview, setCalendarPreview] = useState<{
    connected: boolean;
    events: FeishuCalendarEventItem[];
  } | null>(null);
  const [reactionRecallEnabled, setReactionRecallEnabled] = useState(true);
  const [reactionRecallEmoji, setReactionRecallEmoji] = useState("Typing");
  const [lowUrgencyDigestEnabled, setLowUrgencyDigestEnabled] = useState(true);
  const [digestIntervalMinutes, setDigestIntervalMinutes] = useState(60);
  const [draftRetentionHours, setDraftRetentionHours] = useState(24);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(false);
  const [quietWorkStart, setQuietWorkStart] = useState("09:00");
  const [quietWorkEnd, setQuietWorkEnd] = useState("20:30");
  const [quietWeekends, setQuietWeekends] = useState(true);
  const [quietAllowUrgentMentions, setQuietAllowUrgentMentions] = useState(true);
  const [replyDeliveryMode, setReplyDeliveryMode] = useState<ReplyDeliveryMode>("web_browser");
  const [webMessengerUrl, setWebMessengerUrl] = useState("https://www.feishu.cn/messenger/");
  const [webBrowserChannel, setWebBrowserChannel] = useState<WebBrowserChannel>("auto");
  const [webCdpUrl, setWebCdpUrl] = useState("");
  const [webHeadlessSend, setWebHeadlessSend] = useState(true);
  const [webAutoFillOnly, setWebAutoFillOnly] = useState(false);
  const [appendAiGeneratedTag, setAppendAiGeneratedTag] = useState(true);
  const [aiGeneratedTagText, setAiGeneratedTagText] = useState(DEFAULT_AI_GENERATED_TAG);
  const [systemPrompt, setSystemPrompt] = useState("");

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
    try {
      if (!draftInboxOpen) {
        const st = await api.getCopilotStatus();
        setStatus(st);
        return;
      }
      const [st, list] = await Promise.all([
        api.getCopilotStatus(),
        api.listCopilotDrafts({ status: statusFilter, limit: 50 }),
      ]);
      setStatus(st);
      setDrafts(list.items);
      const liveIds = new Set<number>(list.items.map((d) => d.id));
      setEditMap((prev) => {
        const next: Record<number, string> = {};
        for (const d of list.items) {
          if (dirtyEditIdsRef.current.has(d.id) && d.id in prev) {
            next[d.id] = prev[d.id];
          } else {
            next[d.id] = d.editedReply || d.suggestedReply;
          }
        }
        for (const id of Array.from(dirtyEditIdsRef.current)) {
          if (!liveIds.has(id)) dirtyEditIdsRef.current.delete(id);
        }
        return next;
      });
      if (statusFilter === "all") {
        setInvestigateMap((prev) => {
          const keys = Object.keys(prev);
          if (keys.every((k) => liveIds.has(Number(k)))) return prev;
          const next: Record<number, ProjectInvestigationResult> = {};
          for (const [k, v] of Object.entries(prev)) {
            const id = Number(k);
            if (liveIds.has(id)) next[id] = v;
          }
          return next;
        });
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }, [draftInboxOpen, statusFilter, onToast]);

  loadCopilotRef.current = loadCopilot;

  useEffect(() => {
    if (!draftInboxOpen) return;
    let active = true;
    void api
      .listLocalProjects()
      .then((res) => {
        if (active && Array.isArray(res?.items)) {
          setLocalProjects(res.items.filter((p) => p.enabled));
        }
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, [draftInboxOpen]);

  useEffect(() => {
    void loadCopilot();
  }, [loadCopilot, refreshSignal]);

  useEffect(() => {
    if (!config) return;
    const c = config.feishuCopilot;
    setPollInterval(c.pollIntervalSeconds);
    setExcludeMuted(c.excludeMuted);
    setScanMutedForMentions(c.scanMutedForMentions ?? true);
    setIncludeMentionAll(c.includeMentionAll ?? false);
    setIncludeBotMentions(c.includeBotMentions ?? true);
    setIncludeThreadReplies(c.includeThreadReplies ?? true);
    setIncludeP2P(c.includeP2P);
    setIncludeGroups(c.includeGroups);
    setMaxChatsPerScan(c.maxChatsPerScan);
    setLookbackMinutes(c.lookbackMinutes);
    setMaxNewDraftsPerScan(c.maxNewDraftsPerScan);
    setWsCallbacksEnabled(c.wsCallbacksEnabled);
    setEnableImageRecognition(c.enableImageRecognition ?? true);
    setEnableFileReading(c.enableFileReading ?? true);
    setEnableHistorySearch(c.enableHistorySearch ?? true);
    setEnableQuickNetworkProbe(c.enableQuickNetworkProbe ?? true);
    setEnableLinkResolution(c.enableLinkResolution ?? true);
    setAutoResolveInternalLinks(c.autoResolveInternalLinks ?? true);
    setLinkResolverDomainsText((c.linkResolverDomains ?? []).join(", "));
    setEnableEmojiReactions(c.enableEmojiReactions ?? true);
    setCalendarAwareDrafts(c.calendarAwareDrafts ?? true);
    setReactionRecallEnabled(c.reactionRecallEnabled ?? true);
    setReactionRecallEmoji(c.reactionRecallEmoji || "Typing");
    setLowUrgencyDigestEnabled(c.lowUrgencyDigestEnabled);
    setDigestIntervalMinutes(c.digestIntervalMinutes);
    setDraftRetentionHours(c.draftRetentionHours ?? 24);
    setQuietHoursEnabled(c.quietHoursEnabled ?? false);
    setQuietWorkStart(c.quietWorkStart || "09:00");
    setQuietWorkEnd(c.quietWorkEnd || "20:30");
    setQuietWeekends(c.quietWeekends ?? true);
    setQuietAllowUrgentMentions(c.quietAllowUrgentMentions ?? true);
    setReplyDeliveryMode(c.replyDeliveryMode);
    setWebMessengerUrl(c.webMessengerUrl);
    setWebBrowserChannel(c.webBrowserChannel);
    setWebCdpUrl(c.webCdpUrl);
    setWebHeadlessSend(c.webHeadlessSend);
    setWebAutoFillOnly(c.webAutoFillOnly);
    setAppendAiGeneratedTag(c.appendAiGeneratedTag ?? true);
    setAiGeneratedTagText(c.aiGeneratedTagText || DEFAULT_AI_GENERATED_TAG);
    setSystemPrompt(c.systemPrompt);
  }, [config]);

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
      await Promise.all([loadCopilot(), onReloadApp()]);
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
      await loadCopilot();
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
      await loadCopilot();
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
      await loadCopilot();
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
      await loadCopilot();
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
      await loadCopilot();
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
      await loadCopilot();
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
      await loadCopilot();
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
        respectDigest: simRespectDigest,
      });
      setEditMap((prev) => ({ ...prev, [res.draft.id]: res.draft.suggestedReply }));
      onToast(
        res.draft.digestState === "queued"
          ? `模拟草稿 #${res.draft.id} 已进入低优定时汇总队列（可点「立即推送汇总卡」预览）`
          : res.draft.cardMessageId
            ? `模拟草稿 #${res.draft.id} 已生成并推送交互卡片到飞书！`
            : `模拟草稿 #${res.draft.id} 已生成`,
        "ok",
      );
      await loadCopilot();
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
        minutes > 0
          ? `已开启专注静音 ${minutes} 分钟（普通消息将暂存汇总队列）`
          : "已解除手动专注静音",
        "ok",
      );
      setStatus((prev) => (prev ? { ...prev, focus: res.focus } : prev));
      await loadCopilot();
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
      await loadCopilot();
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

  async function handleSendDraft(d: CopilotDraftRecord) {
    setBusy(`send-${d.id}`);
    try {
      const text = (editMap[d.id] ?? d.editedReply ?? d.suggestedReply).trim();
      const res = await api.sendCopilotDraft(d.id, text);
      dirtyEditIdsRef.current.delete(d.id);
      onToast(
        res.draft.feishuMessageId.startsWith("sim_")
          ? `模拟草稿 #${d.id} 已确认（演练闭环）`
          : `草稿 #${d.id} 已以本人身份发送回复`,
        "ok",
      );
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadCopilot();
    } finally {
      setBusy(null);
    }
  }

  async function handleReactDraft(d: CopilotDraftRecord, emojiType: string) {
    setBusy(`react-${d.id}-${emojiType}`);
    try {
      const preset = getFeishuReactionPreset(emojiType);
      const res = await api.reactCopilotDraft(d.id, emojiType);
      const label = preset ? `${preset.emoji} ${preset.label}` : emojiType;
      onToast(
        res.draft.feishuMessageId.startsWith("sim_")
          ? `模拟草稿 #${d.id} 已演练表情回复 ${label}`
          : `已为草稿 #${d.id} 原消息添加表情回复 ${label}`,
        "ok",
      );
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function dismissDraft(id: number) {
    setBusy(`dismiss-${id}`);
    try {
      await api.dismissCopilotDraft(id);
      onToast(`草稿 #${id} 已忽略`, "ok");
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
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
      onToast(`已派发 /ai 代码修复任务 #${res.item.id}，可在飞书或「/ai 代码助手」查看进度与 Diff`, "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleDispatchDraftActionPlan(d: CopilotDraftRecord) {
    setBusy(`action-${d.id}`);
    try {
      const prefix = config?.aiCommand?.prefix || "/ai";
      const res = await api.runAiCommand({
        rawText: `${prefix} #${d.id} 请结合草稿 #${d.id} 中的消息和链接，先只读核验本人相关记录与本机信息，拟定待确认的执行方案（确认后再代为写入/更新）`,
        linkedDraftId: d.id,
        taskMode: "action",
        sendCard: true,
      });
      onToast(
        `已派发动作规划任务 #${res.item.id}：Agent 将先只读核验并推送确认卡片，经你确认后再实际写入`,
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
      const res = await api.probeCopilotDraft(d.id);
      dirtyEditIdsRef.current.delete(d.id);
      setEditMap((prev) => ({ ...prev, [d.id]: res.draft.suggestedReply }));
      onToast(
        res.probe.ok
          ? `探测完成并回填草稿：${res.probe.summary}`
          : `探测异常：${res.probe.summary}`,
        res.probe.ok ? "ok" : "err",
      );
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleResolveDraftLinks(d: CopilotDraftRecord, forceRefresh = false) {
    setBusy(`links-${d.id}`);
    try {
      const res = await api.resolveCopilotDraftLinks(d.id, { forceRefresh });
      setLinkResolveMap((prev) => ({
        ...prev,
        [d.id]: {
          results: res.results,
          engineUsed: res.engineUsed,
          error: res.error,
        },
      }));
      if (res.resolvedCount > 0) {
        dirtyEditIdsRef.current.delete(d.id);
        setEditMap((prev) => ({ ...prev, [d.id]: res.draft.suggestedReply }));
        onToast(
          `已解析 ${res.resolvedCount} 个链接${res.fromCacheCount > 0 ? `（含 ${res.fromCacheCount} 个缓存命中）` : ""}并更新草稿`,
          "ok",
        );
      } else {
        onToast(res.error || "未能从链接中解析出有效内容", "err");
      }
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRefineDraft(d: CopilotDraftRecord) {
    const instruction = (refineInputMap[d.id] ?? "").trim();
    const projectChoice = refineProjectMap[d.id] ?? "auto";
    let mode: DraftRefineMode = "auto";
    let projectIds: number[] | undefined;

    if (projectChoice === "none") {
      mode = "rewrite";
    } else if (projectChoice.startsWith("project:")) {
      const pid = Number.parseInt(projectChoice.slice("project:".length), 10);
      if (Number.isFinite(pid) && pid > 0) {
        projectIds = [pid];
        mode = "investigate";
      }
    }

    if (!instruction && !projectIds) {
      onToast("请输入补充指示或选择要切换排查的本地工程", "err");
      return;
    }

    setBusy(`refine-${d.id}`);
    try {
      const res = await api.refineCopilotDraft(d.id, {
        instruction,
        projectIds,
        mode,
      });
      dirtyEditIdsRef.current.delete(d.id);
      setEditMap((prev) => ({ ...prev, [d.id]: res.draft.suggestedReply }));
      setRefineInputMap((prev) => ({ ...prev, [d.id]: "" }));
      onToast(res.summaryNote || `草稿 #${d.id} 已按指示继续推进并更新飞书卡片`, res.error ? "err" : "ok");
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRegenerate(id: number, style?: CopilotRewriteStyle) {
    setBusy(`regen-${id}-${style ?? "default"}`);
    try {
      const res = await api.regenerateCopilotDraft(id, style ? { style } : {});
      dirtyEditIdsRef.current.delete(id);
      setEditMap((prev) => ({ ...prev, [id]: res.draft.suggestedReply }));
      const styleLabel =
        style === "concise" ? "更简短" : style === "polite" ? "更委婉" : style === "defer" ? "稍后处理" : "默认";
      onToast(`草稿 #${id} 已按「${styleLabel}」风格改写并同步飞书卡片`, "ok");
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleClearDrafts() {
    setBusy("clear");
    try {
      const res = await api.clearCopilotDrafts();
      dirtyEditIdsRef.current.clear();
      setEditMap({});
      setInvestigateMap({});
      setLinkResolveMap({});
      onToast(`已清空 ${res.deleted} 条副驾草稿`, "ok");
      await loadCopilot();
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
        onToast(
          res.deleted > 0
            ? `已清理 ${res.deleted} 条超过 ${res.retentionHours} 小时的过期草稿`
            : `暂无超过 ${res.retentionHours} 小时的过期草稿`,
          "ok",
        );
      }
      await loadCopilot();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveConfig(e: FormEvent) {
    e.preventDefault();
    setBusy("save-cfg");
    try {
      await api.updateConfig({
        feishuCopilot: {
          pollIntervalSeconds: Number(pollInterval) || 20,
          excludeMuted,
          scanMutedForMentions,
          includeMentionAll,
          includeBotMentions,
          includeThreadReplies,
          includeP2P,
          includeGroups,
          maxChatsPerScan: Number(maxChatsPerScan) || 15,
          lookbackMinutes: Number(lookbackMinutes) || 60,
          maxNewDraftsPerScan: Number(maxNewDraftsPerScan) || 5,
          wsCallbacksEnabled,
          enableImageRecognition,
          enableFileReading,
          enableHistorySearch,
          enableQuickNetworkProbe,
          enableLinkResolution,
          autoResolveInternalLinks,
          linkResolverDomains: linkResolverDomainsText
            .split(/[,，\s]+/)
            .map((s) => s.trim())
            .filter(Boolean),
          enableEmojiReactions,
          calendarAwareDrafts,
          reactionRecallEnabled,
          reactionRecallEmoji: reactionRecallEmoji.trim() || "Typing",
          lowUrgencyDigestEnabled,
          digestIntervalMinutes: Number(digestIntervalMinutes) || 60,
          draftRetentionHours: Math.max(0, Math.min(720, Math.round(Number(draftRetentionHours) || 0))),
          quietHoursEnabled,
          quietWorkStart: quietWorkStart.trim() || "09:00",
          quietWorkEnd: quietWorkEnd.trim() || "20:30",
          quietWeekends,
          quietAllowUrgentMentions,
          replyDeliveryMode,
          webMessengerUrl: webMessengerUrl.trim() || "https://www.feishu.cn/messenger/",
          webBrowserChannel,
          webCdpUrl: webCdpUrl.trim(),
          webHeadlessSend,
          webAutoFillOnly,
          appendAiGeneratedTag,
          aiGeneratedTagText: aiGeneratedTagText.trim() || DEFAULT_AI_GENERATED_TAG,
          systemPrompt: systemPrompt.trim(),
        },
      });
      onToast("飞书副驾配置已保存并应用", "ok");
      await Promise.all([loadCopilot(), onReloadApp()]);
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
  const isDeveloperMode = (config?.ui?.mode ?? "developer") === "developer";
  const focus = status?.focus;
  const applinkHost =
    config?.feishu.domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Bot className="h-6 w-6 text-blue-600" />
            <h1 className="text-2xl font-bold tracking-tight">飞书消息 AI 副驾</h1>
          </div>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            无需拉机器人进群：以用户态 OAuth 扫描你的单聊与群聊未读消息，AI 分级摘要 + 起草回复，在飞书卡片或本页一键以本人身份发送。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
            <span className="text-xs font-medium">后台自动巡检</span>
            <Switch
              checked={pluginEnabled}
              disabled={busy !== null}
              onChange={(next) => void handleTogglePlugin(next)}
            />
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleScanNow()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            <Play className="h-4 w-4" />
            {busy === "scan" ? "扫描中..." : "立即扫描未读"}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void loadCopilot()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
          >
            <RefreshCw className="h-4 w-4" />
            刷新
          </button>
        </div>
      </div>

      {/* Focus Mute / DND Quick Strip */}
      <div
        className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs shadow-xs ${
          focus?.active
            ? "border-amber-200 bg-amber-50/70 dark:border-amber-500/30 dark:bg-amber-500/10"
            : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
        }`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <BellOff
            className={`h-4 w-4 ${
              focus?.active
                ? "text-amber-600 dark:text-amber-400"
                : "text-zinc-400 dark:text-zinc-500"
            }`}
          />
          <span className="font-semibold text-zinc-800 dark:text-zinc-100">
            {focus?.active
              ? focus.reason === "manual"
                ? `专注静音中（剩余约 ${focus.remainingMinutes} 分钟）`
                : focus.reason === "weekend"
                  ? "周末自动免打扰中"
                  : `非工作时段免打扰中（工作时段 ${quietWorkStart}–${quietWorkEnd}）`
              : "专注静音 & 工作时段免打扰"}
          </span>
          <span className="text-zinc-500 dark:text-zinc-400">
            {focus?.active
              ? quietAllowUrgentMentions
                ? "普通消息暂存汇总队列，@我 与高优消息仍可穿透提醒"
                : "所有新消息均暂存汇总队列，不弹打扰卡片"
              : "开会或深度工作时可一键静音，结束后合并推送汇总卡"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleSetFocusMute(60)}
            className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            专注 1 小时
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleSetFocusMute(120)}
            className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            专注 2 小时
          </button>
          {focus?.reason === "manual" && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleSetFocusMute(0)}
              className="rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
            >
              解除静音
            </button>
          )}
        </div>
      </div>

      {/* Top Status Cards: User OAuth + Web Browser Sender + WSClient */}
      <div className="grid gap-4 lg:grid-cols-3">
        {/* User OAuth Card */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-blue-600" />
              <h2 className="text-base font-semibold">1. 飞书用户态 OAuth 授权</h2>
            </div>
            <Badge tone={auth?.authorized && auth.tokenValid ? "live" : "standby"}>
              {auth?.authorized
                ? auth.tokenValid
                  ? "已授权有效"
                  : "Token 已过期"
                : "待授权"}
            </Badge>
          </div>

          {auth?.authorized ? (
            <div className="mt-3 space-y-1.5 rounded-lg bg-zinc-50 p-3 text-xs dark:bg-zinc-950">
              <div>
                <span className="text-zinc-500">已绑定用户：</span>
                <span className="font-semibold">{auth.userName || "(未知姓名)"}</span>
                {auth.email && <span className="ml-2 text-zinc-500">({auth.email})</span>}
              </div>
              <div className="font-mono text-[11px] text-zinc-500">
                open_id: {auth.openId || "-"}
              </div>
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
                      : "未开通（可选：需 search:message 权限）"}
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
                    className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    <Calendar className="h-3 w-3" />
                    {busy === "cal-preview" ? "拉取中..." : "预览 3 天日程"}
                  </button>
                )}
              </div>
              {calendarPreview && (
                <div className="mt-1.5 space-y-1 rounded border border-zinc-200/80 bg-white p-2 text-[11px] dark:border-zinc-800 dark:bg-zinc-900">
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
              先点「一键补齐应用二期权限与回调」为你的 CyberStar 独立应用开通用户态消息读写与{" "}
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
              {busy === "upgrade" ? "生成中..." : "一键补齐二期权限与回调"}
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
                    ? "请打开下方链接确认补齐 CyberStar 二期权限与卡片回调："
                    : `升级结束：${upgradeSession.error || upgradeSession.status}`}
              </div>
              <a
                href={upgradeSession.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-1.5 inline-flex items-center gap-1 break-all font-mono text-[11px] text-blue-600 underline dark:text-blue-400"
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
                  className="mt-1.5 inline-flex items-center gap-1 break-all font-mono text-[11px] text-emerald-700 underline dark:text-emerald-300"
                >
                  {deviceSession.verificationUriComplete}
                  <ExternalLink className="h-3 w-3 shrink-0" />
                </a>
              )}
            </div>
          )}

          {status?.redirectCallbackUrl && (
            <div className="mt-2.5 text-[11px] text-zinc-400">
              网页 OAuth 回调地址：<code>{status.redirectCallbackUrl}</code>
            </div>
          )}
        </div>

        {/* WSClient Card */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radio className="h-4 w-4 text-emerald-600" />
              <h2 className="text-base font-semibold">2. WSClient 长连接与卡片回调</h2>
            </div>
            <Badge tone={wsMeta.tone}>{wsMeta.label}</Badge>
          </div>

          <p className="mt-2.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
            通过官方 SDK <code>WSClient</code> 建立本地出站长连接（无需公网域名），接收飞书 Card
            2.0 草稿卡片的「确认以本人身份发送 / 忽略」按钮回调（<code>card.action.trigger</code>）。
          </p>

          <div className="mt-3 grid grid-cols-4 gap-2 text-center">
            <div className="rounded-lg bg-zinc-50 p-2.5 dark:bg-zinc-950">
              <div className="text-lg font-bold text-blue-600">{status?.counts.pending ?? 0}</div>
              <div className="text-[11px] text-zinc-500">待确认</div>
            </div>
            <div className="rounded-lg bg-zinc-50 p-2.5 dark:bg-zinc-950">
              <div className="text-lg font-bold text-emerald-600">{status?.counts.sent ?? 0}</div>
              <div className="text-[11px] text-zinc-500">已发送</div>
            </div>
            <div className="rounded-lg bg-zinc-50 p-2.5 dark:bg-zinc-950">
              <div className="text-lg font-bold text-zinc-500">{status?.counts.dismissed ?? 0}</div>
              <div className="text-[11px] text-zinc-500">已忽略</div>
            </div>
            <div className="rounded-lg bg-zinc-50 p-2.5 dark:bg-zinc-950">
              <div className="text-lg font-bold text-rose-600">{status?.counts.failed ?? 0}</div>
              <div className="text-[11px] text-zinc-500">失败</div>
            </div>
          </div>

          <div className="mt-3 rounded-lg bg-zinc-50 px-3 py-2 text-xs text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400">
            <div>最近巡检：{status?.lastScanSummary || "尚未执行"}</div>
            <div className="mt-0.5 text-[11px] text-zinc-500">
              低优待汇总队列：<span className="font-semibold text-indigo-600">{status?.counts.digestQueued ?? 0}</span> 条
              {status?.lastDigestAt
                ? ` · 上次汇总 ${new Date(status.lastDigestAt).toLocaleTimeString("zh-CN", { hour12: false })}`
                : ""}
            </div>
            {status?.wsError && (
              <div className="mt-1 text-rose-600 dark:text-rose-400">
                长连接异常：{status.wsError}
              </div>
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
              <h2 className="text-base font-semibold">3. 飞书网页版发送通道</h2>
            </div>
            <Badge tone={webMeta.tone}>{webMeta.label}</Badge>
          </div>

          <p className="mt-2.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
            企业租户未开放 <code>im:message.send_as_user</code> 时，通过本机独立持久化浏览器窗口登录飞书网页版，确认草稿后单条自动定位原会话并以你本人身份发出。
          </p>

          <div className="mt-3 space-y-1 rounded-lg bg-zinc-50 p-2.5 text-xs text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400">
            <div>
              运行模式：
              {webSender?.state === "closed"
                ? "未启动（发送时自动按无头静默模式拉起）"
                : webSender?.headless
                  ? "后台无头静默（无窗口、不抢焦点）"
                  : webSender?.browserLabel || "可见登录窗口"}
            </div>
            {webSender?.currentUrl && (
              <div className="truncate font-mono text-[11px] text-zinc-500">
                页面：{webSender.currentUrl}
              </div>
            )}
            {webSender?.lastSentAt && (
              <div className="text-[11px] text-emerald-600">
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
                <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500">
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
                  className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {busy === "web-test-send" ? "执行中..." : "测试发送"}
                </button>
              </div>
            </form>
          </details>
        </div>
      </div>

      {/* Simulator + Settings */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Simulator */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-blue-600" />
            <h2 className="text-base font-semibold">副驾全链路模拟器</h2>
          </div>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
            模拟一条飞书未读消息，测试 AI 摘要与草稿生成，并直接往你的飞书发送一张可编辑、可点按钮的 Card 2.0 交互卡片（确认发送仅做安全演练，不会打扰任何真实同事）。
          </p>

          <form onSubmit={handleSimulate} className="mt-4 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium">会话类型</label>
                <select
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
                  同步推送真实 Card 2.0 交互卡片到飞书
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <input
                    type="checkbox"
                    checked={simRespectDigest}
                    onChange={(e) => setSimRespectDigest(e.target.checked)}
                  />
                  低优群消息走「定时汇总队列」（验证防打扰汇总卡）
                </label>
              </div>
              <button
                type="submit"
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {busy === "simulate" ? "生成中..." : "发起模拟草稿"}
              </button>
            </div>
          </form>
        </div>

        {/* Strategy & Prompt Config */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">扫描策略与副驾提示词</h2>
          <form onSubmit={handleSaveConfig} className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-medium">轮询间隔（秒）</label>
                <input
                  type="number"
                  min={5}
                  max={300}
                  value={pollInterval}
                  onChange={(e) => setPollInterval(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">回溯窗口（分钟）</label>
                <input
                  type="number"
                  min={5}
                  max={1440}
                  value={lookbackMinutes}
                  onChange={(e) => setLookbackMinutes(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">每次最多扫描会话数</label>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={maxChatsPerScan}
                  onChange={(e) => setMaxChatsPerScan(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">单次最多生成草稿数</label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={maxNewDraftsPerScan}
                  onChange={(e) => setMaxNewDraftsPerScan(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">低优汇总间隔（分钟）</label>
                <input
                  type="number"
                  min={5}
                  max={720}
                  value={digestIntervalMinutes}
                  onChange={(e) => setDigestIntervalMinutes(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">草稿自动清理（小时，0=不删）</label>
                <input
                  type="number"
                  min={0}
                  max={720}
                  value={draftRetentionHours}
                  onChange={(e) => setDraftRetentionHours(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-medium">本人回复发送通道</label>
                <select
                  value={replyDeliveryMode}
                  onChange={(e) => setReplyDeliveryMode(e.target.value as ReplyDeliveryMode)}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value="web_browser">飞书网页版自动发送（方式 A，推荐）</option>
                  <option value="auto">自动选择（有 OpenAPI 权限优先 API，否则网页版）</option>
                  <option value="openapi">飞书 OpenAPI 代发（需 send_as_user）</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">本机浏览器</label>
                <select
                  value={webBrowserChannel}
                  onChange={(e) => setWebBrowserChannel(e.target.value as WebBrowserChannel)}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value="auto">自动检测（Chrome 优先，回退 Edge）</option>
                  <option value="chrome">Google Chrome</option>
                  <option value="msedge">Microsoft Edge</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">飞书网页版入口 URL</label>
                <input
                  value={webMessengerUrl}
                  onChange={(e) => setWebMessengerUrl(e.target.value)}
                  placeholder="https://www.feishu.cn/messenger/"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-[11px] outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">可选 Chrome CDP 地址</label>
                <input
                  value={webCdpUrl}
                  onChange={(e) => setWebCdpUrl(e.target.value)}
                  placeholder="留空用独立 Profile；或填 http://127.0.0.1:9222"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-[11px] outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1 text-xs">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={excludeMuted}
                  onChange={(e) => setExcludeMuted(e.target.checked)}
                />
                跳过免打扰群的普通消息
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={wsCallbacksEnabled}
                  onChange={(e) => setWsCallbacksEnabled(e.target.checked)}
                />
                启用 WSClient 卡片回调
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeP2P}
                  onChange={(e) => setIncludeP2P(e.target.checked)}
                />
                扫描单聊（P2P）
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeGroups}
                  onChange={(e) => setIncludeGroups(e.target.checked)}
                />
                扫描群聊
              </label>
            </div>

            <div className="space-y-1.5 rounded-lg border border-amber-200/80 bg-amber-50/50 p-3 text-xs dark:border-amber-500/30 dark:bg-amber-500/10">
              <div className="font-semibold text-amber-800 dark:text-amber-300">
                @我 必达与防漏扫保障（命中 @我 强制高优直推，不被 AI 跳过或压入汇总）
              </div>
              <label className="flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={scanMutedForMentions}
                  onChange={(e) => setScanMutedForMentions(e.target.checked)}
                />
                免打扰群仍监听 @我（仅放行 @ 消息，不打扰普通群聊）
              </label>
              <label className="flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={includeThreadReplies}
                  onChange={(e) => setIncludeThreadReplies(e.target.checked)}
                />
                展开检查话题（Thread）内的未读回复与 @我
              </label>
              <label className="flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={includeBotMentions}
                  onChange={(e) => setIncludeBotMentions(e.target.checked)}
                />
                放行机器人 / 告警号主动 @我 的消息（未 @我 的普通机器人消息仍跳过）
              </label>
              <label className="flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={includeMentionAll}
                  onChange={(e) => setIncludeMentionAll(e.target.checked)}
                />
                将 @所有人 同样视为 @我 必达提醒
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs">
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={enableImageRecognition}
                  onChange={(e) => setEnableImageRecognition(e.target.checked)}
                />
                聊天图片自动识别：下载对方发的图片/截图并由多模态 AI 识别文字与画面（支持报错排查与 /ai 关联）
              </label>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={enableFileReading}
                  onChange={(e) => setEnableFileReading(e.target.checked)}
                />
                小文本/脚本/日志附件只读解析：自动读取聊天发来的 .log/.bat/.ps1/.json/.md 等小文件（≤128KB，只读不执行）
              </label>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={enableHistorySearch}
                  onChange={(e) => setEnableHistorySearch(e.target.checked)}
                />
                飞书历史消息检索增强：对方问起“上次结论/之前链接/历史排障”时自动只读翻查相关消息
              </label>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={enableQuickNetworkProbe}
                  onChange={(e) => setEnableQuickNetworkProbe(e.target.checked)}
                />
                卡片「一键只读网络自检」按钮：识别到 ping/DNS/接口连通排查时提供人工确认按钮，实测结果自动回填草稿
              </label>
              <div className="col-span-2 space-y-2 rounded-lg border border-sky-200/80 bg-sky-50/50 p-3 dark:border-sky-500/30 dark:bg-sky-500/10">
                <label className="inline-flex items-center gap-2 font-medium text-zinc-700 dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={enableLinkResolution}
                    onChange={(e) => setEnableLinkResolution(e.target.checked)}
                  />
                  <span>
                    本地 Agent 只读解析链接（复用 <code>/ai</code> 引擎：
                    <code>{config?.aiCommand?.engine || "codex_cli"}</code>，自动选用本机{" "}
                    <code>lark-cli</code> / <code>bytedcli</code> / <code>gamecli</code> 等工具）
                  </span>
                </label>
                <div className="space-y-1.5 pl-5 text-[11px] text-zinc-600 dark:text-zinc-300">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={autoResolveInternalLinks}
                      disabled={!enableLinkResolution}
                      onChange={(e) => setAutoResolveInternalLinks(e.target.checked)}
                    />
                    高信号消息（单聊 / @我 / 表情捞回）命中飞书文档、Wiki、表格、Meego 或内部平台链接时自动异步解析并原位刷新卡片
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-zinc-500 dark:text-zinc-400">补充自动解析域名（可选）：</span>
                    <input
                      value={linkResolverDomainsText}
                      disabled={!enableLinkResolution || !autoResolveInternalLinks}
                      onChange={(e) => setLinkResolverDomainsText(e.target.value)}
                      placeholder="例如 notion.so, docs.example.com（逗号分隔）"
                      className="min-w-[240px] flex-1 rounded border border-sky-200 bg-white px-2 py-0.5 text-xs outline-none disabled:opacity-50 dark:border-sky-500/30 dark:bg-zinc-900"
                    />
                  </div>
                </div>
              </div>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={calendarAwareDrafts}
                  onChange={(e) => setCalendarAwareDrafts(e.target.checked)}
                />
                日程感知起草：对方约会、问空档或排评审时，只读查询飞书日历并结合真实空闲时段起草回复
              </label>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={enableEmojiReactions}
                  onChange={(e) => setEnableEmojiReactions(e.target.checked)}
                />
                智能推荐表情回复：简单通知/同步/致谢消息自动推荐一键表情（👍 / 👌 / ☑️ 收到 / 👀 在看）
              </label>
              <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200/80 bg-indigo-50/50 px-3 py-2 dark:border-indigo-500/30 dark:bg-indigo-500/10">
                <label className="inline-flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={reactionRecallEnabled}
                    onChange={(e) => setReactionRecallEnabled(e.target.checked)}
                  />
                  <span>
                    <strong>贴表情捞回已读：</strong>给任意已读消息贴指定表情，自动捞回副驾排查并推卡片
                  </span>
                </label>
                <select
                  value={reactionRecallEmoji}
                  onChange={(e) => setReactionRecallEmoji(e.target.value)}
                  disabled={!reactionRecallEnabled}
                  className="rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] font-medium outline-none disabled:opacity-50 dark:border-indigo-500/40 dark:bg-zinc-900"
                >
                  <option value="Typing">⌨️ 敲键盘（Typing，默认）</option>
                  <option value="OnIt">👀 在看（OnIt）</option>
                  <option value="Pin">📌 标记（Pin）</option>
                  <option value="Get">☑️ 收到（Get）</option>
                  <option value="OneSecond">⏳ 稍等（OneSecond）</option>
                </select>
              </div>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={lowUrgencyDigestEnabled}
                  onChange={(e) => setLowUrgencyDigestEnabled(e.target.checked)}
                />
                低优未读消息防打扰：折叠进定时汇总卡（不逐条弹窗提醒）
              </label>
              <div className="col-span-2 space-y-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                <label className="inline-flex items-center gap-2 font-medium text-zinc-700 dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={quietHoursEnabled}
                    onChange={(e) => setQuietHoursEnabled(e.target.checked)}
                  />
                  启用工作时段免打扰（非工作时段自动暂存汇总队列，不逐条弹卡片）
                </label>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-600 dark:text-zinc-300">
                  <label className="inline-flex items-center gap-1.5">
                    <span>工作时间</span>
                    <input
                      type="time"
                      value={quietWorkStart}
                      disabled={!quietHoursEnabled}
                      onChange={(e) => setQuietWorkStart(e.target.value)}
                      className="rounded border border-zinc-200 bg-white px-2 py-0.5 text-xs disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <span>至</span>
                    <input
                      type="time"
                      value={quietWorkEnd}
                      disabled={!quietHoursEnabled}
                      onChange={(e) => setQuietWorkEnd(e.target.value)}
                      className="rounded border border-zinc-200 bg-white px-2 py-0.5 text-xs disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={quietWeekends}
                      disabled={!quietHoursEnabled}
                      onChange={(e) => setQuietWeekends(e.target.checked)}
                    />
                    周末自动免打扰
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={quietAllowUrgentMentions}
                      onChange={(e) => setQuietAllowUrgentMentions(e.target.checked)}
                    />
                    允许 @我 与高优消息穿透静音
                  </label>
                </div>
              </div>
              <div className="col-span-2 space-y-2 rounded-lg border border-emerald-200/80 bg-emerald-50/50 p-3 dark:border-emerald-500/30 dark:bg-emerald-500/10">
                <label className="inline-flex items-center gap-2 font-medium text-zinc-700 dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={appendAiGeneratedTag}
                    onChange={(e) => setAppendAiGeneratedTag(e.target.checked)}
                  />
                  回复附带 AI 生成标记：发送副驾草稿或 /ai 同步回复时自动附加标记（默认开启）
                </label>
                <div className="flex flex-wrap items-center gap-2 pl-5 text-[11px] text-zinc-600 dark:text-zinc-300">
                  <span className="text-zinc-500 dark:text-zinc-400">标记文案：</span>
                  <input
                    value={aiGeneratedTagText}
                    disabled={!appendAiGeneratedTag}
                    onChange={(e) => setAiGeneratedTagText(e.target.value)}
                    placeholder={DEFAULT_AI_GENERATED_TAG}
                    className="min-w-[180px] flex-1 rounded border border-emerald-200 bg-white px-2 py-0.5 text-xs outline-none disabled:opacity-50 dark:border-emerald-500/30 dark:bg-zinc-900"
                  />
                </div>
              </div>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={webHeadlessSend}
                  onChange={(e) => setWebHeadlessSend(e.target.checked)}
                />
                后台无头静默发送（平时不弹浏览器窗口、不抢前台焦点；仅首次登录弹窗）
              </label>
              <label className="col-span-2 inline-flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={webAutoFillOnly}
                  onChange={(e) => setWebAutoFillOnly(e.target.checked)}
                />
                安全确认模式：网页版仅自动定位会话并填入草稿（不自动按回车发送）
              </label>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium">副驾系统提示词</label>
              <textarea
                rows={3}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs leading-relaxed outline-none dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy !== null}
                className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {busy === "save-cfg" ? "保存中..." : "保存副驾配置"}
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Background Daemon & Autostart Strip */}
      {serviceStatus && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-200 bg-white px-5 py-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-lg bg-emerald-50 p-2 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300">
              <Power className="h-4 w-4" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">后台无终端常驻与开机自启</span>
                <Badge tone={serviceStatus.autostartInstalled ? "live" : "neutral"}>
                  {serviceStatus.autostartInstalled ? "已开启开机自启" : "未开启开机自启"}
                </Badge>
              </div>
              <div className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                {serviceStatus.autostartLabel} · 当前 PID <code>{serviceStatus.pid}</code> ·
                已运行 {Math.floor(serviceStatus.uptimeSeconds / 60)} 分钟 · 日志：
                <code className="text-[11px]">{serviceStatus.logPath}</code>
              </div>
            </div>
          </div>
          {serviceStatus.autostartSupported && (
            <div className="flex items-center gap-2.5">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                登录自动后台运行
              </span>
              <Switch
                checked={serviceStatus.autostartInstalled}
                disabled={busy !== null}
                onChange={(next) => void handleToggleAutostart(next)}
              />
            </div>
          )}
        </div>
      )}

      {/* Collapsible Draft Inbox (default collapsed, placed at bottom) */}
      <div className="rounded-xl border border-zinc-200 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setDraftInboxOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setDraftInboxOpen((v) => !v);
            }
          }}
          className="flex cursor-pointer flex-wrap items-center justify-between gap-3 px-5 py-4 transition-colors hover:bg-zinc-50/80 dark:hover:bg-zinc-800/40"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            {draftInboxOpen ? (
              <ChevronDown className="h-4 w-4 text-zinc-500" />
            ) : (
              <ChevronRight className="h-4 w-4 text-zinc-500" />
            )}
            <Inbox className="h-4 w-4 text-blue-600" />
            <h2 className="text-base font-semibold">草稿收件箱（Draft Inbox）</h2>
            <Badge tone="neutral">共 {status?.counts.total ?? drafts.length} 条</Badge>
            {(status?.counts.pending ?? 0) > 0 && (
              <Badge tone="standby">待确认 {status?.counts.pending}</Badge>
            )}
            {(status?.counts.sent ?? 0) > 0 && (
              <Badge tone="forwarded">已发送 {status?.counts.sent}</Badge>
            )}
            {(status?.counts.dismissed ?? 0) > 0 && (
              <Badge tone="filtered">已忽略 {status?.counts.dismissed}</Badge>
            )}
            <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
              <Clock className="h-3 w-3" />
              {(config?.feishuCopilot.draftRetentionHours ?? 24) > 0
                ? `超 ${config?.feishuCopilot.draftRetentionHours ?? 24}h 自动清理`
                : "不自动清理"}
            </span>
          </div>
          <span className="text-xs font-medium text-blue-600 dark:text-blue-400">
            {draftInboxOpen ? "收起列表" : "点击展开"}
          </span>
        </div>

        {draftInboxOpen && (
          <div className="border-t border-zinc-200 px-5 pb-5 pt-4 dark:border-zinc-800">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                每条草稿均可在飞书卡片内或此处编辑确认后，以你本人身份回复原对话；超时后会自动从收件箱清理且不会重复推送。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {(["all", "pending", "sent", "dismissed", "failed"] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatusFilter(st)}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      statusFilter === st
                        ? "bg-blue-600 text-white"
                        : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                    }`}
                  >
                    {st === "all" ? "全部" : DRAFT_STATUS_LABELS[st]}
                  </button>
                ))}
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
                {drafts.length > 0 && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setConfirmAction("clear-drafts")}
                    className="inline-flex items-center gap-1 rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-500 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
                  >
                    <Trash2 className="h-3 w-3" />
                    清空
                  </button>
                )}
              </div>
            </div>

            {drafts.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-zinc-200 py-10 text-center text-xs text-zinc-400 dark:border-zinc-800">
                暂无副驾草稿。你可以使用上方「副驾全链路模拟器」发一张真实交互草稿卡片到飞书体验，或完成用户态 OAuth 后点击「立即扫描未读」。
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                {drafts.map((d) => {
                  const isSim = d.feishuMessageId.startsWith("sim_");
                  const editable = d.status === "pending" || d.status === "failed";
                  const currentText = editMap[d.id] ?? d.editedReply ?? d.suggestedReply;
                  return (
                    <div
                      key={d.id}
                      className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-950/70"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-sm">
                            {d.senderName || "未知发送人"}
                          </span>
                          <Badge tone="neutral">
                            {d.chatType === "p2p" ? "单聊" : `群聊 · ${d.chatName}`}
                          </Badge>
                          <Badge tone={d.urgency === "high" ? "high" : "neutral"}>
                            {d.urgency === "high" ? "高优" : d.urgency === "low" ? "低优" : "普通"}
                          </Badge>
                          <Badge
                            tone={
                              d.status === "sent"
                                ? "forwarded"
                                : d.status === "failed"
                                  ? "failed"
                                  : d.status === "pending"
                                    ? "standby"
                                    : "filtered"
                            }
                          >
                            {DRAFT_STATUS_LABELS[d.status] ?? d.status}
                          </Badge>
                          {isSim && <Badge tone="dry_run">模拟演练</Badge>}
                          {d.digestState === "queued" && <Badge tone="standby">待低优汇总</Badge>}
                          {d.reactionSent && (() => {
                            const rp = getFeishuReactionPreset(d.reactionSent);
                            return (
                              <Badge tone="live">
                                已表情回复 {rp ? `${rp.emoji} ${rp.label}` : d.reactionSent}
                              </Badge>
                            );
                          })()}
                          {editable && d.suggestedReaction && (() => {
                            const sp = getFeishuReactionPreset(d.suggestedReaction);
                            return sp ? (
                              <Badge tone="standby">
                                推荐表情：{sp.emoji} {sp.label}
                              </Badge>
                            ) : null;
                          })()}
                        </div>
                        <span className="text-[11px] text-zinc-400">
                          #{d.id} ·{" "}
                          {new Date(d.messageCreatedAt).toLocaleString("zh-CN", { hour12: false })}
                        </span>
                      </div>

                      <div className="mt-2.5 space-y-1 text-xs">
                        {d.aiSummary && (
                          <div>
                            <span className="font-medium text-blue-600 dark:text-blue-400">
                              AI 摘要：
                            </span>
                            <span>{d.aiSummary}</span>
                          </div>
                        )}
                        <div className="whitespace-pre-wrap rounded-lg bg-white p-2.5 text-zinc-700 dark:bg-zinc-900 dark:text-zinc-200">
                          {d.originalText}
                        </div>
                        {d.aiReason && (
                          <div className="text-[11px] text-zinc-500">依据：{d.aiReason}</div>
                        )}
                        {d.errorMessage && (
                          <div className="text-rose-600 dark:text-rose-400">
                            错误：{d.errorMessage}
                          </div>
                        )}
                      </div>

                      <div className="mt-3">
                        <label className="mb-1 block text-[11px] font-medium text-zinc-500">
                          {editable
                            ? (config?.feishuCopilot.appendAiGeneratedTag ?? true)
                              ? `建议回复草稿（可编辑，发送时自动附带 ${config?.feishuCopilot.aiGeneratedTagText || DEFAULT_AI_GENERATED_TAG}）`
                              : "建议回复草稿（可编辑后以本人身份发送）"
                            : "回复内容"}
                        </label>
                        <textarea
                          rows={2}
                          disabled={!editable}
                          value={currentText}
                          onChange={(e) => {
                            dirtyEditIdsRef.current.add(d.id);
                            setEditMap((prev) => ({ ...prev, [d.id]: e.target.value }));
                          }}
                          className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs outline-none focus:border-blue-500 disabled:opacity-65 dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>

                      {editable && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-violet-200/80 bg-violet-50/40 p-2 dark:border-violet-500/30 dark:bg-violet-500/10">
                          <select
                            value={refineProjectMap[d.id] ?? "auto"}
                            disabled={busy !== null}
                            onChange={(e) =>
                              setRefineProjectMap((prev) => ({
                                ...prev,
                                [d.id]: e.target.value,
                              }))
                            }
                            className="rounded-md border border-violet-200 bg-white px-2 py-1 text-xs outline-none disabled:opacity-50 dark:border-violet-500/30 dark:bg-zinc-900"
                          >
                            <option value="auto">自动判断（追问 / 换工程）</option>
                            <option value="none">不查工程（仅按指示改写）</option>
                            {localProjects.map((p) => (
                              <option key={p.id} value={`project:${p.id}`}>
                                📁 {p.name}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={refineInputMap[d.id] ?? ""}
                            disabled={busy !== null}
                            onChange={(e) =>
                              setRefineInputMap((prev) => ({
                                ...prev,
                                [d.id]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                void handleRefineDraft(d);
                              }
                            }}
                            placeholder="对结果不满意？补充指示继续推进（如：找错工程了，查下 Client_Demo / 别问对方要脚本）..."
                            className="min-w-[220px] flex-1 rounded-md border border-violet-200 bg-white px-2.5 py-1 text-xs outline-none focus:border-violet-400 disabled:opacity-50 dark:border-violet-500/30 dark:bg-zinc-900"
                          />
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void handleRefineDraft(d)}
                            className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-3 py-1 text-xs font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
                          >
                            {busy === `refine-${d.id}` ? "推进中..." : "💬 继续推进"}
                          </button>
                        </div>
                      )}

                      {editable && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-zinc-500">快捷表情回复：</span>
                          {(() => {
                            const rec = d.suggestedReaction
                              ? getFeishuReactionPreset(d.suggestedReaction)
                              : null;
                            const quickList = [
                              ...(rec ? [rec] : []),
                              ...FEISHU_REACTION_PRESETS.filter(
                                (p) =>
                                  ["THUMBSUP", "Get", "OK", "OnIt", "THANKS", "APPLAUSE"].includes(
                                    p.emojiType,
                                  ) && p.emojiType !== rec?.emojiType,
                              ).slice(0, rec ? 5 : 6),
                            ];
                            return quickList.map((p) => {
                              const isRec = p.emojiType === rec?.emojiType;
                              return (
                                <button
                                  key={p.emojiType}
                                  type="button"
                                  disabled={busy !== null}
                                  onClick={() => void handleReactDraft(d, p.emojiType)}
                                  title={`${p.label}（${p.emojiType}）：${p.usage}`}
                                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                                    isRec
                                      ? "border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
                                      : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                                  }`}
                                >
                                  <span>{p.emoji}</span>
                                  <span>{isRec ? `推荐 · ${p.label}` : p.label}</span>
                                </button>
                              );
                            });
                          })()}
                        </div>
                      )}

                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-2">
                          {editable && (
                            <>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleSendDraft(d)}
                                className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                              >
                                <Send className="h-3.5 w-3.5" />
                                {isSim ? "确认发送（演练）" : "确认以本人身份发送"}
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleRegenerate(d.id, "concise")}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                              >
                                ⚡ 更简短
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleRegenerate(d.id, "polite")}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                              >
                                🤝 更委婉
                              </button>
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void handleRegenerate(d.id, "defer")}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                              >
                                ⏰ 稍后处理
                              </button>
                              {enableLinkResolution && /https?:\/\//i.test(d.originalText) && (
                                <button
                                  type="button"
                                  disabled={busy !== null}
                                  onClick={() =>
                                    void handleResolveDraftLinks(
                                      d,
                                      d.aiReason.includes("🔗 已解析"),
                                    )
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
                                >
                                  {busy === `links-${d.id}`
                                    ? "Agent 解析中..."
                                    : d.aiReason.includes("🔗 已解析")
                                      ? "🔗 刷新链接解析"
                                      : "🔗 Agent 解析链接"}
                                </button>
                              )}
                              {config?.aiCommand?.enabled !== false &&
                                config?.aiCommand?.allowExternalActionExecution !== false &&
                                (/https?:\/\/[^\s]*\/(?:base|sheets|docx|wiki|task|approval)\//i.test(
                                  d.originalText,
                                ) ||
                                  /资产盘点|资产台账|更新状态|填表|多维表格|电子表格|飞书表格|台账|第\s*[一二三四五六七八九十\d]+\s*列/i.test(
                                    d.originalText,
                                  )) && (
                                  <button
                                    type="button"
                                    disabled={busy !== null}
                                    onClick={() => void handleDispatchDraftActionPlan(d)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1.5 text-xs font-medium text-teal-800 hover:bg-teal-100 disabled:opacity-50 dark:border-teal-500/30 dark:bg-teal-500/15 dark:text-teal-300 dark:hover:bg-teal-500/25"
                                  >
                                    <Bot className="h-3.5 w-3.5" />
                                    {busy === `action-${d.id}`
                                      ? "拟定方案中..."
                                      : "Agent 拟定代写方案"}
                                  </button>
                                )}
                              {enableQuickNetworkProbe &&
                                /\b(?:ping|mtr|tracert|nslookup|dns)\b|丢包|延迟|解析|接口|502|503|504|通不通/i.test(
                                  `${d.originalText} ${d.aiSummary}`,
                                ) && (
                                  <button
                                    type="button"
                                    disabled={busy !== null}
                                    onClick={() => void handleProbeDraft(d)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300 dark:hover:bg-amber-500/25"
                                  >
                                    {busy === `probe-${d.id}` ? "探测中..." : "🧪 只读网络自检"}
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
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => void dismissDraft(d.id)}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                                忽略
                              </button>
                            </>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-[11px] text-zinc-400">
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

                      {linkResolveMap[d.id] && (
                        <div className="mt-3 space-y-2 rounded-lg border border-sky-200/80 bg-sky-50/40 p-3 text-xs dark:border-sky-500/30 dark:bg-sky-500/10">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-sky-900 dark:text-sky-200">
                              🔗 本地 Agent 链接解析结果（{linkResolveMap[d.id].engineUsed}）
                            </span>
                            {linkResolveMap[d.id].error && (
                              <span className="text-[11px] text-rose-600 dark:text-rose-400">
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
                              <div className="truncate font-mono text-[11px] text-zinc-400">
                                {item.url}
                              </div>
                              {item.ok ? (
                                <>
                                  {item.summary && (
                                    <p className="leading-relaxed text-zinc-700 dark:text-zinc-300">
                                      {item.summary}
                                    </p>
                                  )}
                                  {item.keyPoints.length > 0 && (
                                    <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-zinc-600 dark:text-zinc-400">
                                      {item.keyPoints.map((kp, i) => (
                                        <li key={i}>{kp}</li>
                                      ))}
                                    </ul>
                                  )}
                                  {item.actionItems.length > 0 && (
                                    <div className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                                      待确认：{item.actionItems.join("；")}
                                    </div>
                                  )}
                                </>
                              ) : (
                                <div className="text-[11px] text-rose-600 dark:text-rose-400">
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
                                    onClick={() => {
                                      dirtyEditIdsRef.current.add(d.id);
                                      setEditMap((prev) => ({
                                        ...prev,
                                        [d.id]: investigateMap[d.id].suggestedReply,
                                      }));
                                      onToast("已将排查建议填入回复框", "ok");
                                    }}
                                    className="rounded bg-indigo-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-indigo-700"
                                  >
                                    填入回复框
                                  </button>
                                )}
                              </div>
                              <div className="whitespace-pre-wrap text-[11px] text-zinc-700 dark:text-zinc-200">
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
                                            onToast(
                                              `已在 VS Code 打开 ${loc.relPath}:${loc.line}`,
                                              "ok",
                                            ),
                                          )
                                          .catch((err) =>
                                            onToast(
                                              err instanceof Error ? err.message : String(err),
                                              "err",
                                            ),
                                          )
                                      }
                                      className="inline-flex items-center gap-1 rounded bg-blue-600 px-2 py-0.5 font-mono text-[11px] font-medium text-white hover:bg-blue-700"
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
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction === "logout" ? "退出飞书用户态授权？" : "清空全部副驾草稿？"}
        description={
          confirmAction === "logout"
            ? "退出后将停止未读消息扫描与用户态 API 调用，之后需重新通过设备码或网页 OAuth 授权。"
            : `将删除本地数据库中的全部副驾草稿记录（共 ${status?.counts.total ?? drafts.length} 条），操作不可撤销。`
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
