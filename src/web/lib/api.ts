import type {
  AppUpgradeSessionView,
  CopilotDraftCounts,
  CopilotDraftRecord,
  CopilotStatusResponse,
  DeviceAuthSessionView,
  EventRecord,
  EventStats,
  FeishuWebSenderStatus,
  OverviewResponse,
  PluginInfo,
  SafeAppConfig,
  SafeFeishuUserAuthStatus,
} from "../../shared/schemas.js";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error ?? data.detail ?? `HTTP ${res.status}`));
  }
  return data as T;
}

export const api = {
  getOverview: () => request<OverviewResponse>("/api/overview"),
  getConfig: () => request<SafeAppConfig>("/api/config"),
  updateConfig: (patch: Record<string, unknown>) =>
    request<SafeAppConfig>("/api/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  togglePlugin: (id: string, enabled: boolean) =>
    request<PluginInfo>(`/api/plugins/${id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  restartPlugin: (id: string) =>
    request<PluginInfo>(`/api/plugins/${id}/restart`, { method: "POST" }),

  listEvents: (params: { limit?: number; status?: string; search?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.limit) q.set("limit", String(params.limit));
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.search?.trim()) q.set("search", params.search.trim());
    return request<{ items: EventRecord[]; stats: EventStats }>(`/api/events?${q.toString()}`);
  },
  clearEvents: () => request<{ deleted: number }>("/api/events", { method: "DELETE" }),

  verifyFeishu: () =>
    request<{ ok: boolean; botName?: string; botOpenId?: string; error?: string }>(
      "/api/feishu/verify",
      { method: "POST" },
    ),
  testFeishu: () =>
    request<{ ok: boolean; messageId?: string; error?: string }>("/api/feishu/test", {
      method: "POST",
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

  testAi: () =>
    request<{ ok: boolean; model?: string; reply?: string; error?: string }>("/api/ai/test", {
      method: "POST",
    }),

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
  listCopilotDrafts: (params: { limit?: number; status?: string; search?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.limit) q.set("limit", String(params.limit));
    if (params.status && params.status !== "all") q.set("status", params.status);
    if (params.search?.trim()) q.set("search", params.search.trim());
    return request<{ items: CopilotDraftRecord[]; counts: CopilotDraftCounts }>(
      `/api/copilot/drafts?${q.toString()}`,
    );
  },
  clearCopilotDrafts: () =>
    request<{ deleted: number }>("/api/copilot/drafts", { method: "DELETE" }),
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
  }) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>("/api/copilot/simulate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  sendCopilotDraft: (id: number, replyText?: string) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(`/api/copilot/drafts/${id}/send`, {
      method: "POST",
      body: JSON.stringify({ replyText }),
    }),
  dismissCopilotDraft: (id: number) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(`/api/copilot/drafts/${id}/dismiss`, {
      method: "POST",
    }),
  regenerateCopilotDraft: (id: number, instruction?: string) =>
    request<{ ok: boolean; draft: CopilotDraftRecord }>(
      `/api/copilot/drafts/${id}/regenerate`,
      {
        method: "POST",
        body: JSON.stringify({ instruction }),
      },
    ),
};
