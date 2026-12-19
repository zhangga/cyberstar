import type {
  AiCommandCounts,
  AiCommandRecord,
  AppUpgradeSessionView,
  BackupRestoreResult,
  ContactProfileRecord,
  CopilotChatType,
  CopilotDraftCounts,
  CopilotDraftRecord,
  CopilotFocusState,
  CopilotRewriteStyle,
  CopilotStatusResponse,
  CyberStarBackupPayload,
  DaemonServiceStatus,
  DeviceAuthSessionView,
  DraftRefineMode,
  DraftRefineResult,
  EventRecord,
  EventStats,
  FeishuCalendarEventItem,
  FeishuConfig,
  FeishuWebSenderStatus,
  KnowledgeReply,
  LocalProjectRecord,
  MeegoProposalCounts,
  MeegoProposalRecord,
  MeegoScanRunResult,
  MeegoStatusResponse,
  MemoryCategory,
  MemoryRecapPayload,
  MemoryRecord,
  MemoryStats,
  MemoryStatus,
  MorningBriefingPayload,
  NetworkProbeKind,
  NetworkProbeResult,
  OverviewResponse,
  PluginInfo,
  PreferredEditor,
  ProfileDistillCandidateChat,
  ProfileDistillJobView,
  ProfileDistillMode,
  ProfileDistillTargetInput,
  ProjectCodeSearchHit,
  ProjectInvestigationEngine,
  ProjectInvestigationResult,
  ProjectMatchHit,
  ReplySampleRecord,
  ResolvedLinkSummary,
  SafeAppConfig,
  SafeFeishuUserAuthStatus,
  Urgency,
} from "../../shared/schemas.js";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (res.ok) {
        throw new Error(`接口返回了非 JSON 内容（${url}）`);
      }
      throw new ApiError(`HTTP ${res.status}: ${text.slice(0, 120)}`, res.status);
    }
  }
  if (!res.ok) {
    throw new ApiError(String(data.error ?? data.detail ?? `HTTP ${res.status}`), res.status);
  }
  return data as T;
}

type Habits = import("../../shared/replyHabits.js").ReplyHabitsSnapshot;
export const api = {
  getHabits: (signal?: AbortSignal) => request<Habits>("/api/memory/habits", { signal }),
  resetHabits: () => request<Habits>("/api/memory/habits", { method: "DELETE" }),
  exemptHabitGroup: (chatId: string, exempt: boolean) => request<Habits>("/api/memory/habits/group", {
    method: "PATCH", body: JSON.stringify({ chatId, exempt }),
  }),
  getWorkbench: () => request<import("../../shared/workbench.js").Workbench>("/api/workbench"),
  getOverview: () => request<OverviewResponse>("/api/overview"),
  getConfig: () => request<SafeAppConfig>("/api/config"),
  updateConfig: (patch: Record<string, unknown>) =>
    request<SafeAppConfig>("/api/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  togglePlugin: (id: string, enabled: boolean) =>
    request<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  restartPlugin: (id: string) =>
    request<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/restart`, { method: "POST" }),

  listEvents: (
    params: { limit?: number; status?: string; search?: string; todayOnly?: boolean; id?: number } = {},
    opts?: { signal?: AbortSignal },
  ) => {
    const q = new URLSearchParams();
    if (params.todayOnly) q.set("todayOnly", "1");
    if (params.id) q.set("id", String(params.id));
    if (params.limit) q.set("limit", String(params.limit));
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.search?.trim()) q.set("search", params.search.trim());
    return request<{ items: EventRecord[]; stats: EventStats }>(`/api/events?${q.toString()}`, {
      signal: opts?.signal,
    });
  },
  clearEvents: () => request<{ deleted: number }>("/api/events", { method: "DELETE" }),

  verifyFeishu: (draft?: FeishuConfig) =>
    request<{ ok: boolean; botName?: string; botOpenId?: string; error?: string }>(
      "/api/feishu/verify",
      { method: "POST", body: JSON.stringify(draft) },
    ),
  testFeishu: (draft?: FeishuConfig) =>
    request<{ ok: boolean; messageId?: string; error?: string }>("/api/feishu/test", {
      method: "POST",
      body: JSON.stringify(draft),
    }),
  listFeishuChats: () =>
    request<{
      ok: boolean;
      chats: Array<{ chatId: string; name: string; description: string }>;
      error?: string;
    }>("/api/feishu/chats"),
  lookupFeishuUser: (payload: { email?: string; mobile?: string }) =>
    request<{ ok: boolean; openId?: string; email?: string; mobile?: string; error?: string }>(
      "/api/feishu/lookup-user",
      { method: "POST", body: JSON.stringify(payload) },
    ),

  testAi: (payload?: {
    provider?: "openai" | "agy_cli" | "codex_cli";
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: "default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
    cliBin?: string;
    timeoutSeconds?: number;
  }, signal?: AbortSignal) =>
    request<{
      ok: boolean;
      provider?: string;
      model?: string;
      reasoningEffort?: string;
      reply?: string;
      error?: string;
    }>(
      "/api/ai/test",
      {
        method: "POST",
        signal,
        body: JSON.stringify(payload ?? {}),
      },
    ),
  listAiModels: (payload?: {
    provider?: "openai" | "agy_cli" | "codex_cli";
    baseUrl?: string;
    apiKey?: string;
  }) =>
    request<{ ok: boolean; models: string[]; error?: string }>(
      "/api/ai/models",
      {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      },
    ),

  simulateWechat: (payload: {
    sender: string;
    subtitle: string;
    body: string;
    dryRun: boolean;
  }) =>
    request<EventRecord>("/api/simulate/wechat", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // ---- Feishu Copilot (Phase 2) ----

  getCopilotStatus: () => request<CopilotStatusResponse>("/api/copilot/status"),
  getCopilotCalendarUpcoming: (days = 3, refresh = false) => {
    const q = new URLSearchParams({ days: String(days) });
    if (refresh) q.set("refresh", "1");
    return request<{
      ok: boolean;
      connected: boolean;
      days: number;
      events: FeishuCalendarEventItem[];
    }>(`/api/copilot/calendar/upcoming?${q.toString()}`);
  },
  connectCopilotWs: () =>
    request<{ ok: boolean; wsState: string; wsError: string | null }>("/api/copilot/ws/connect", {
      method: "POST",
    }),
  disconnectCopilotWs: () =>
    request<{ ok: boolean; wsState: string; wsError: string | null }>(
      "/api/copilot/ws/disconnect",
      { method: "POST" },
    ),
  openWebSenderLogin: () =>
    request<{ ok: boolean; status: FeishuWebSenderStatus }>("/api/copilot/web-sender/open", {
      method: "POST",
    }),
  switchWebSenderHeadless: () =>
    request<{ ok: boolean; status: FeishuWebSenderStatus; error?: string }>(
      "/api/copilot/web-sender/headless",
      { method: "POST" },
    ),
  checkWebSenderStatus: (launchIfClosed = false) =>
    request<{ ok: boolean; status: FeishuWebSenderStatus }>("/api/copilot/web-sender/check", {
      method: "POST",
      body: JSON.stringify({ launchIfClosed }),
    }),
  closeWebSender: () =>
    request<{ ok: boolean; status: FeishuWebSenderStatus }>("/api/copilot/web-sender/close", {
      method: "POST",
    }),
  testWebSenderSend: (payload: {
    chatId?: string;
    chatName: string;
    chatType?: "p2p" | "group";
    text: string;
    fillOnly?: boolean;
  }) =>
    request<{
      ok: boolean;
      result: {
        delivered: boolean;
        filledOnly: boolean;
        strategy: string;
        resolvedChatTitle: string;
      };
      status: FeishuWebSenderStatus;
    }>("/api/copilot/web-sender/test-send", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  startCopilotAppUpgrade: () =>
    request<{ ok: boolean; session: AppUpgradeSessionView }>("/api/copilot/upgrade-app/start", {
      method: "POST",
    }),
  getCopilotAppUpgrade: (sessionId: string) =>
    request<{ ok: boolean; session: AppUpgradeSessionView }>(
      `/api/copilot/upgrade-app/${encodeURIComponent(sessionId)}`,
    ),
  startCopilotDeviceAuth: () =>
    request<{ ok: boolean; session: DeviceAuthSessionView }>("/api/copilot/oauth/device/start", {
      method: "POST",
    }),
  getCopilotDeviceAuth: (sessionId: string) =>
    request<{ ok: boolean; session: DeviceAuthSessionView; auth: SafeFeishuUserAuthStatus }>(
      `/api/copilot/oauth/device/${encodeURIComponent(sessionId)}`,
    ),
  getCopilotAuthorizeUrl: () =>
    request<{ ok: boolean; url: string; redirectUri: string }>(
      "/api/copilot/oauth/authorize-url",
    ),
  logoutCopilotOAuth: () =>
    request<{ ok: boolean; auth: SafeFeishuUserAuthStatus }>("/api/copilot/oauth/logout", {
      method: "POST",
    }),
  listCopilotDrafts: (params: { limit?: number; status?: string; search?: string; focusId?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.focusId) q.set("focusId", String(params.focusId));
    if (params.limit) q.set("limit", String(params.limit));
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.search?.trim()) q.set("search", params.search.trim());
    return request<{ items: CopilotDraftRecord[]; counts: CopilotDraftCounts }>(
      `/api/copilot/drafts?${q.toString()}`,
    );
  },
  resolveCopilotDraft: async (id: number, resolved: boolean, expectedUpdatedAt?: string) =>
    (await request<{ draft: CopilotDraftRecord }>(`/api/copilot/drafts/${id}/resolution`, {
      method: "POST",
      body: JSON.stringify({ resolved, expectedUpdatedAt }),
    })).draft,
  clearCopilotDrafts: () =>
    request<{ deleted: number }>("/api/copilot/drafts", { method: "DELETE" }),
  pruneCopilotDrafts: () =>
    request<{ ok: boolean; deleted: number; retentionHours: number; counts: CopilotDraftCounts }>(
      "/api/copilot/drafts/prune",
      { method: "POST" },
    ),
  scanCopilotUnread: (payload: { dryRun?: boolean } = {}) =>
    request<{
      ok: boolean;
      scannedChats: number;
      unreadFound: number;
      draftsCreated: number;
      skippedByAi: number;
      drafts: CopilotDraftRecord[];
      message: string;
      error?: string;
    }>("/api/copilot/scan", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  simulateCopilot: (payload: {
    chatName?: string;
    chatType?: "p2p" | "group";
    senderName?: string;
    messageText?: string;
    sendCard?: boolean;
    respectDigest?: boolean;
  }) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>("/api/copilot/simulate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  flushCopilotDigest: (dryRun = false) =>
    request<{ ok: boolean; count: number; cardMessageId: string; message: string }>(
      "/api/copilot/digest/flush",
      {
        method: "POST",
        body: JSON.stringify({ dryRun }),
      },
    ),
  sendCopilotDraft: (id: number, replyText: string, expectedDelivery: "fill_only" | "send") =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(`/api/copilot/drafts/${id}/send`, {
      method: "POST",
      body: JSON.stringify({ replyText, expectedDelivery }),
    }),
  reactCopilotDraft: (id: number, emojiType: string) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(`/api/copilot/drafts/${id}/react`, {
      method: "POST",
      body: JSON.stringify({ emojiType }),
    }),
  dismissCopilotDraft: (id: number) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(`/api/copilot/drafts/${id}/dismiss`, {
      method: "POST",
    }),
  regenerateCopilotDraft: (
    id: number,
    opts: { instruction?: string; style?: CopilotRewriteStyle; replyText?: string } = {},
  ) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(
      `/api/copilot/drafts/${id}/regenerate`,
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    ),
  probeCopilotDraft: (
    id: number,
    opts: { kind?: NetworkProbeKind; target?: string } = {},
  ) =>
    request<{ ok: boolean; draft: CopilotDraftRecord; probe: NetworkProbeResult }>(
      `/api/copilot/drafts/${id}/probe`,
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    ),
  resolveCopilotDraftLinks: (
    id: number,
    opts: { forceRefresh?: boolean } = {},
  ) =>
    request<{
      ok: boolean;
      draft: CopilotDraftRecord;
      results: ResolvedLinkSummary[];
      engineUsed: string;
      resolvedCount: number;
      fromCacheCount: number;
      error?: string;
    }>(`/api/copilot/drafts/${id}/resolve-links`, {
      method: "POST",
      body: JSON.stringify(opts),
    }),
  refineCopilotDraft: (
    id: number,
    opts: { instruction?: string; projectIds?: number[]; mode?: DraftRefineMode } = {},
  ) =>
    request<{ ok: boolean } & DraftRefineResult>(`/api/copilot/drafts/${id}/refine`, {
      method: "POST",
      body: JSON.stringify(opts),
    }),

  getDaemonServiceStatus: () =>
    request<{ ok: boolean; service: DaemonServiceStatus }>("/api/system/service"),
  setDaemonAutostart: (enabled: boolean) =>
    request<{ ok: boolean; service: DaemonServiceStatus }>("/api/system/service/autostart", {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),

  // ---- Digital Memory Core ----

  listMemories: (
    params: {
      dueBucket?: import("../../shared/workbench.js").DueBucket;
      direction?: MemoryRecord["direction"];
      focusId?: number;
      todayOnly?: boolean;
      category?: string;
      status?: string;
      search?: string;
      contactName?: string;
      limit?: number;
    } = {},
    opts?: { signal?: AbortSignal },
  ) => {
    const q = new URLSearchParams();
    if (params.todayOnly) q.set("todayOnly", "1");
    if (params.category && params.category !== "all") q.set("category", params.category);
    if (params.dueBucket) q.set("dueBucket", params.dueBucket);
    if (params.direction) q.set("direction", params.direction);
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.search?.trim()) q.set("search", params.search.trim());
    if (params.contactName?.trim()) q.set("contactName", params.contactName.trim());
    if (params.focusId) q.set("focusId", String(params.focusId));
    if (params.limit) q.set("limit", String(params.limit));
    return request<{ items: MemoryRecord[]; stats: MemoryStats; helpedIds: number[]; inactiveRuleIds: number[] }>(
      `/api/memory/items?${q.toString()}`,
      { signal: opts?.signal },
    );
  },
  runKnowledgeCommand: (text: string) =>
    request<{ ok: true; knowledge: KnowledgeReply }>("/api/memory/command", {
      method: "POST", body: JSON.stringify({ text }),
    }),
  createMemory: (payload: {
    category: MemoryCategory;
    direction?: MemoryRecord["direction"];
    title: string;
    content?: string;
    contactName?: string;
    chatName?: string;
    dueText?: string;
    importance?: Urgency;
    tags?: string[];
  }) =>
    request<{ ok: boolean; item: MemoryRecord; stats: MemoryStats }>("/api/memory/items", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateMemory: (
    id: number,
    patch: Partial<{
      expectedUpdatedAt: string;
      category: MemoryCategory;
      direction: MemoryRecord["direction"];
      delivery: null;
      title: string;
      content: string;
      contactName: string;
      chatName: string;
      dueText: string;
      status: MemoryStatus;
      importance: Urgency;
      tags: string[];
    }>,
  ) =>
    request<{ ok: boolean; item: MemoryRecord; stats: MemoryStats }>(`/api/memory/items/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMemory: (id: number) =>
    request<{ ok: boolean; stats: MemoryStats }>(`/api/memory/items/${id}`, {
      method: "DELETE",
    }),
  listMemoryContacts: (
    search = "",
    opts?: {
      signal?: AbortSignal;
      chatType?: CopilotChatType | "all";
      pinnedOnly?: boolean;
      distilledOnly?: boolean;
    },
  ) => {
    const q = new URLSearchParams();
    if (search.trim()) q.set("search", search.trim());
    if (opts?.chatType && opts.chatType !== "all") q.set("chatType", opts.chatType);
    if (opts?.pinnedOnly) q.set("pinnedOnly", "1");
    if (opts?.distilledOnly) q.set("distilledOnly", "1");
    const qs = q.toString();
    return request<{ items: ContactProfileRecord[] }>(`/api/memory/contacts${qs ? `?${qs}` : ""}`, {
      signal: opts?.signal,
    });
  },
  upsertMemoryContact: (payload: {
    chatId?: string;
    openId?: string;
    contactName: string;
    chatType?: CopilotChatType;
    relationship?: string;
    tonePreference?: string;
    notes?: string;
    autoDistillEnabled?: boolean;
    pinnedForDistill?: boolean;
  }) =>
    request<{ ok: boolean; item: ContactProfileRecord }>("/api/memory/contacts", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateMemoryContact: (
    id: number,
    patch: Partial<{
      contactName: string;
      chatType: CopilotChatType;
      openId: string;
      relationship: string;
      tonePreference: string;
      notes: string;
      autoDistillEnabled: boolean;
      pinnedForDistill: boolean;
      clearAutoProfile: boolean;
    }>,
  ) =>
    request<{ ok: boolean; item: ContactProfileRecord }>(`/api/memory/contacts/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMemoryContact: (id: number) =>
    request<{ ok: boolean }>(`/api/memory/contacts/${id}`, { method: "DELETE" }),
  listProfileDistillCandidates: (
    params: {
      types?: CopilotChatType[];
      query?: string;
      includeMuted?: boolean;
    } = {},
    opts?: { signal?: AbortSignal },
  ) => {
    const q = new URLSearchParams();
    if (params.types && params.types.length > 0) q.set("types", params.types.join(","));
    if (params.query?.trim()) q.set("query", params.query.trim());
    if (params.includeMuted === false) q.set("includeMuted", "0");
    const qs = q.toString();
    return request<{ ok: boolean; items: ProfileDistillCandidateChat[]; error?: string }>(
      `/api/memory/profiles/candidates${qs ? `?${qs}` : ""}`,
      { signal: opts?.signal },
    );
  },
  getProfileDistillStatus: (opts?: { signal?: AbortSignal }) =>
    request<{ ok: boolean; running: boolean; job: ProfileDistillJobView | null }>(
      "/api/memory/profiles/distill/status",
      { signal: opts?.signal },
    ),
  startProfileDistill: (payload: {
    targets: ProfileDistillTargetInput[];
    mode: ProfileDistillMode;
    lookbackDays?: number;
    maxMessages?: number;
    pinSelected?: boolean;
    importSamples?: boolean;
    enableAutoDistill?: boolean;
  }) =>
    request<{ ok: boolean; job: ProfileDistillJobView }>("/api/memory/profiles/distill", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  runScheduledProfileDistillNow: () =>
    request<{ ok: boolean; job: ProfileDistillJobView | null; message: string }>(
      "/api/memory/profiles/distill/scheduled-now",
      { method: "POST" },
    ),
  cancelProfileDistill: () =>
    request<{ ok: boolean; cancelled: boolean; job: ProfileDistillJobView | null }>(
      "/api/memory/profiles/distill/cancel",
      { method: "POST" },
    ),
  listMemorySamples: (contactName = "", opts?: { signal?: AbortSignal }) => {
    const q = contactName.trim() ? `?contactName=${encodeURIComponent(contactName.trim())}` : "";
    return request<{ items: ReplySampleRecord[] }>(`/api/memory/samples${q}`, {
      signal: opts?.signal,
    });
  },
  deleteMemorySample: (id: number) =>
    request<{ ok: boolean }>(`/api/memory/samples/${id}`, { method: "DELETE" }),
  bootstrapMemory: () =>
    request<{ ok: boolean; importedSamples: number; updatedContacts: number; stats: MemoryStats }>(
      "/api/memory/bootstrap",
      { method: "POST" },
    ),
  markReminderHelpful: (id: number, expectedUpdatedAt: string) =>
    request<{ ok: true }>(`/api/memory/items/${id}/helped`, {
      method: "POST", body: JSON.stringify({ expectedUpdatedAt }),
    }),
  sendDailyMemoryRecap: (dryRun: boolean, target?: SafeAppConfig["feishu"]) =>
    request<{ ok: boolean; recap: MemoryRecapPayload; cardMessageId: string; message: string }>(
      "/api/memory/recap/send",
      {
        method: "POST",
        body: JSON.stringify({ dryRun, expectedTarget: target && {
          appId: target.appId, domain: target.domain, receiveId: target.receiveId, receiveIdType: target.receiveIdType,
        } }),
      },
    ),
  sendMorningBriefing: (dryRun: boolean, target?: SafeAppConfig["feishu"]) =>
    request<{
      ok: boolean;
      briefing: MorningBriefingPayload;
      cardMessageId: string;
      message: string;
    }>("/api/memory/morning-briefing", {
      method: "POST",
      body: JSON.stringify({ dryRun, expectedTarget: target && {
        appId: target.appId, domain: target.domain, receiveId: target.receiveId, receiveIdType: target.receiveIdType,
      } }),
    }),
  previewMemoryRecall: (payload: {
    chatName?: string;
    chatType?: CopilotChatType;
    senderId?: string;
    senderName?: string;
    messageText?: string;
  }) =>
    request<{
      ok: boolean;
      promptBlock: string;
      projectAgentsContext?: string;
      agentsGuideProjects?: string[];
      usedSamples: number;
      usedMemories: number;
      contactProfile: ContactProfileRecord | null;
      speakerProfile: ContactProfileRecord | null;
      matchedProjects: ProjectMatchHit[];
      projectHint: string;
    }>("/api/memory/recall-preview", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // ---- Local Projects ----

  listLocalProjects: (opts?: { signal?: AbortSignal }) =>
    request<{ items: LocalProjectRecord[] }>("/api/memory/projects", {
      signal: opts?.signal,
    }),
  addLocalProject: (payload: {
    rootPath: string;
    name?: string;
    description?: string;
    aliases?: string[];
    boundChats?: string[];
  }) =>
    request<{ ok: boolean; item: LocalProjectRecord; stats: MemoryStats }>(
      "/api/memory/projects",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  updateLocalProject: (
    id: number,
    patch: Partial<{
      name: string;
      description: string;
      aliases: string[];
      boundChats: string[];
      enabled: boolean;
    }>,
  ) =>
    request<{ ok: boolean; item: LocalProjectRecord }>(`/api/memory/projects/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteLocalProject: (id: number) =>
    request<{ ok: boolean; stats: MemoryStats }>(`/api/memory/projects/${id}`, {
      method: "DELETE",
    }),
  reindexLocalProject: (id: number) =>
    request<{ ok: boolean; item: LocalProjectRecord }>(`/api/memory/projects/${id}/reindex`, {
      method: "POST",
    }),
  discoverLocalProjects: (parentDir: string) =>
    request<{
      ok: boolean;
      items: Array<{
        name: string;
        rootPath: string;
        techStack: string[];
        gitBranch: string;
        alreadyRegistered: boolean;
      }>;
    }>("/api/memory/projects/discover", {
      method: "POST",
      body: JSON.stringify({ parentDir }),
    }),
  searchLocalProjects: (q: string, projectId?: number) => {
    const params = new URLSearchParams({ q });
    if (projectId) params.set("projectId", String(projectId));
    return request<{ ok: boolean; items: ProjectCodeSearchHit[] }>(
      `/api/memory/projects/search?${params.toString()}`,
    );
  },
  investigateLocalProjects: (payload: {
    question: string;
    chatName?: string;
    senderName?: string;
    projectIds?: number[];
    engine?: ProjectInvestigationEngine;
    maxSteps?: number;
  }) =>
    request<ProjectInvestigationResult>("/api/memory/projects/investigate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  normalizeLocalProjectAliases: () =>
    request<{
      ok: boolean;
      changes: Array<{ id: number; name: string; before: string[]; after: string[] }>;
      items: LocalProjectRecord[];
    }>("/api/memory/projects/normalize-aliases", { method: "POST" }),
  openProjectInEditor: (payload: {
    absPath: string;
    line?: number;
    editor?: PreferredEditor;
  }) =>
    request<{ ok: boolean; openedPath: string; editor: PreferredEditor }>(
      "/api/memory/projects/open",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  // ---- /ai Chat Code Commands ----

  listAiCommands: (params: { limit?: number; status?: string; search?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.limit) q.set("limit", String(params.limit));
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.search?.trim()) q.set("search", params.search.trim());
    return request<{ items: AiCommandRecord[]; counts: AiCommandCounts; totalAll: number; replyFillOnly: boolean }>(
      `/api/ai-commands?${q.toString()}`,
    );
  },
  getAiCommand: (id: number) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}`),
  runAiCommand: (payload: {
    rawText: string;
    projectId?: number;
    linkedDraftId?: number;
    taskMode?: "auto" | "code" | "action";
    chatName?: string;
    sendCard?: boolean;
    dryRun?: boolean;
  }) =>
    request<{ ok: true; item: AiCommandRecord } | { ok: true; knowledge: KnowledgeReply }>("/api/ai-commands/run", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  executeAiCommandAction: (id: number, payload: { userNote?: string; expectedTurn: number }) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/execute-action`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  replanAiCommandAction: (id: number, payload: { userNote?: string } = {}) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/replan`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  followupAiCommand: (id: number, message: string) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/followup`, {
      method: "POST",
      body: JSON.stringify({ message }),
    }),
  commitAiCommand: (id: number, payload: { commitMessage?: string; push?: boolean } = {}) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/commit`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  pushAiCommand: (id: number) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/push`, {
      method: "POST",
    }),
  revertAiCommand: (id: number) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/revert`, {
      method: "POST",
    }),
  cancelAiCommand: (id: number) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/cancel`, {
      method: "POST",
    }),
  retryAiCommand: (id: number) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/retry`, {
      method: "POST",
    }),
  notifyAiCommandChat: (id: number, text: string | undefined, expectedDelivery: "fill_only" | "send", expectedTurn: number) =>
    request<{ ok: boolean; item: AiCommandRecord }>(`/api/ai-commands/${id}/notify-chat`, {
      method: "POST",
      body: JSON.stringify({ text, expectedDelivery, expectedTurn }),
    }),
  clearAiCommands: () =>
    request<{ deleted: number }>("/api/ai-commands", { method: "DELETE" }),

  // ---- Focus Mute & System Backup/Restore ----

  setCopilotFocus: (minutes: number) =>
    request<{ ok: boolean; focus: CopilotFocusState }>("/api/copilot/focus", {
      method: "POST",
      body: JSON.stringify({ minutes }),
    }),

  exportBackup: () => request<CyberStarBackupPayload>("/api/system/backup"),

  restoreBackup: (payload: {
    backup: import("../../shared/backup.js").BackupInput;
    mode?: "merge" | "replace";
    restoreConfig?: boolean;
  }) =>
    request<BackupRestoreResult>("/api/system/restore", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // ---- Meego Proactive Agent ----

  getMeegoStatus: (refresh = false) =>
    request<MeegoStatusResponse>(`/api/meego/status${refresh ? "?refresh=1" : ""}`),

  listMeegoProposals: (params: { id?: number; status?: string; relation?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.id) q.set("id", String(params.id));
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.relation && params.relation !== "all") q.set("relation", params.relation);
    if (params.limit) q.set("limit", String(params.limit));
    return request<{ items: MeegoProposalRecord[]; counts: MeegoProposalCounts }>(
      `/api/meego/proposals?${q.toString()}`,
    );
  },

  runMeegoScan: (
    payload: {
      dryRun?: boolean;
      notifyNow?: boolean;
      forceReanalyze?: boolean;
      maxItems?: number;
    } = {},
  ) =>
    request<MeegoScanRunResult>("/api/meego/scan", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  deliverMeegoDigest: (limit?: number) =>
    request<{
      ok: boolean;
      delivered: number;
      digestCardMessageId: string;
      message: string;
      error?: string;
    }>("/api/meego/deliver", {
      method: "POST",
      body: JSON.stringify({ ...(limit ? { limit } : {}) }),
    }),

  publishMeegoProposal: (
    id: number,
    payload: { comment?: string; dryRun?: boolean } = {},
  ) =>
    request<{
      ok: boolean;
      proposal: MeegoProposalRecord | null;
      commentId: string;
      finalComment: string;
      error?: string;
    }>(`/api/meego/proposals/${id}/publish`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  dismissMeegoProposal: (id: number) =>
    request<{ ok: boolean; proposal: MeegoProposalRecord }>(
      `/api/meego/proposals/${id}/dismiss`,
      { method: "POST" },
    ),

  notifyMeegoProposal: (id: number) =>
    request<{ ok: boolean; cardMessageId: string; error?: string }>(
      `/api/meego/proposals/${id}/notify`,
      { method: "POST" },
    ),

  deleteMeegoProposal: (id: number) =>
    request<{ ok: boolean }>(`/api/meego/proposals/${id}`, { method: "DELETE" }),

  clearMeegoProposals: (status?: string) => {
    const q = status && status !== "all" ? `?status=${encodeURIComponent(status)}` : "";
    return request<{ ok: boolean; deleted: number }>(`/api/meego/proposals${q}`, {
      method: "DELETE",
    });
  },
};
