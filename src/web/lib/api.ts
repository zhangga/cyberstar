import type {
  EventRecord,
  EventStats,
  OverviewResponse,
  PluginInfo,
  SafeAppConfig,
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
};
