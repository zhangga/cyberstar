import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeishuUserMessageItem } from "../src/server/core/feishuUser.js";
import type { CopilotScanResult } from "../src/server/plugins/feishuCopilot.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import type { ReplyHabitsSnapshot } from "../src/shared/replyHabits.js";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";

describe("reply habits through the scanner and local API", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;
  let rows: FeishuUserMessageItem[];
  let sequence: number;
  const habitsUrl = "/api/memory/habits";
  const suggestion = "好的，谢谢同步，我会根据刚才讨论的内容再次核实并回复。";
  const normal = { shouldNotify: true, urgency: "normal", summary: "确认进展", reason: "需要答复", suggestedReply: suggestion } as const;

  beforeEach(() => {
    // The runtime uses a fresh local SQLite database. No daemon, credentials, model or network.
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected external request"));
    rt = new CyberStarRuntime({ dataDir: mkdtempSync(join(tmpdir(), "cyberstar-habits-")), loadEnv: false });
    rt.configManager.updateFromPatch({
      feishuCopilot: {
        replyDeliveryMode: "openapi", wsCallbacksEnabled: false, reactionRecallEnabled: false,
        lowUrgencyDigestEnabled: false, aiGeneratedTagText: "[测试标记]",
      },
      aiCommand: { enabled: false }, memory: { autoExtractCommitments: false },
    });
    app = createApp(rt);
    rows = [];
    sequence = 0;
    const user = rt.feishuUser;
    vi.spyOn(user, "getSafeStatus").mockReturnValue({ ...user.getSafeStatus(), authorized: true, openId: "me", userName: "林小白" });
    vi.spyOn(user, "listUserChats").mockResolvedValue([
      { chatId: "dm", chatType: "p2p", name: "小王", p2pTargetId: "colleague", external: false },
      { chatId: "room", chatType: "group", name: "讨论群", p2pTargetId: "", external: false },
    ]);
    vi.spyOn(user, "listChatMessages").mockImplementation(async id => rows.filter(row => row.chatId === id));
    vi.spyOn(user, "batchGetReadStatus").mockImplementation(async ids => new Map(ids.map(id => [id, false])));
    vi.spyOn(user, "replyMessageAsUser").mockImplementation(async id => "reply_" + id);
    vi.spyOn(user, "addMessageReactionAsUser").mockResolvedValue({ reactionId: "reaction", emojiType: "Get" });
    vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue(normal);
    vi.spyOn(rt.feishu, "isConfigured").mockReturnValue(false);
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
    vi.spyOn(rt.feishu, "sendCard").mockImplementation(async () => "card_" + sequence);
  });
  afterEach(async () => {
    try {
      await rt.stop();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      rmSync(rt.dataDir, { recursive: true, force: true });
    }
  });

  async function request<T = unknown>(url: string, method = "GET", body?: unknown): Promise<T> {
    const response = await app.request(url, { method, body: JSON.stringify(body) });
    expect(response.status).toBe(200);
    return response.json();
  }
  const habits = () => request<ReplyHabitsSnapshot>(habitsUrl);
  const setLearning = (learnReplyHabits: boolean) => request("/api/config", "PUT", { memory: { learnReplyHabits } });
  const action = (draft: CopilotDraftRecord, kind: string, body?: unknown) =>
    request("/api/copilot/drafts/" + draft.id + "/" + kind, "POST", body);
  const scan = () => request<CopilotScanResult>("/api/copilot/scan", "POST", {});
  const lastContext = () => vi.mocked(rt.ai.draftFeishuReply).mock.calls.at(-1)?.[0].memoryContext ?? "";

  async function incoming(chatId: "dm" | "room", patch: Partial<FeishuUserMessageItem> = {}) {
    const createdAtMs = Date.now() - 20_000;
    rows = [{
      chatId, messageId: "om_" + ++sequence, msgType: "text", text: "进展如何？", createdAtMs,
      createdAtIso: new Date(createdAtMs).toISOString(), senderType: "user", senderName: "小王",
      senderId: "colleague", deleted: false, threadId: "", ...patch,
    }];
    const result = await scan();
    expect(result.ok).toBe(true);
    expect(result.drafts).toHaveLength(1);
    return result.drafts[0];
  }

  it("learns only delivered edits and actual replies, then removes an undone reply from subsequent prompts", async () => {
    for (let i = 0; i < 4; i++) {
      const draft = await incoming("dm");
      await action(draft, "send", { replyText: i === 0 ? suggestion : "明白", expectedDelivery: "send" });
    }
    expect(rt.feishuUser.replyMessageAsUser).toHaveBeenCalledTimes(4);
    expect(await habits()).toMatchObject({ sent: 4, edited: 3, styleSamples: 4, preferences: [] });
    const observed = await incoming("dm");
    expect(lastContext()).not.toContain("近 30 天的回复习惯");
    const createdAtMs = Date.now() - 1_000;
    rows.push({
      ...rows[0], messageId: "om_external", senderId: "me", senderName: "林小白", text: "妥了",
      createdAtMs, createdAtIso: new Date(createdAtMs).toISOString(),
    });
    expect((await scan()).resolvedByReply).toBe(1);
    expect((await scan()).resolvedByReply).toBe(0);
    const learned = await habits();
    expect(learned).toMatchObject({ total: 5, replied: 1, sent: 4, styleSamples: 5 });
    expect(learned.preferences[0]).toContain("缩短");
    expect(JSON.stringify(learned)).not.toMatch(/妥了|明白|测试标记|进展如何/);
    await incoming("dm");
    expect(lastContext()).toContain(learned.preferences[0]);
    await setLearning(false);
    await action(await incoming("dm"), "send", { replyText: "已核实", expectedDelivery: "send" });
    expect(lastContext()).not.toContain(learned.preferences[0]);
    expect(await habits()).toMatchObject({ enabled: false, total: 5 });
    await setLearning(true);
    await action(observed, "resolution", { resolved: false });
    expect(await habits()).toMatchObject({ total: 4, replied: 0, preferences: [] });
    await incoming("dm");
    expect(lastContext()).not.toContain(learned.preferences[0]);
  });

  it("changes delivery only for ordinary group traffic after individual dismissals, with opt-out, pause and reset", async () => {
    vi.mocked(rt.ai.draftFeishuReply).mockResolvedValueOnce({ ...normal, shouldNotify: false });
    expect((await incoming("room")).status).toBe("dismissed");
    await action(await incoming("room"), "resolution", { resolved: true });
    expect((await habits()).total).toBe(0);
    await action(await incoming("room"), "react", { emojiType: "Get" });
    for (let i = 1; i <= 4; i++) {
      const draft = await incoming("room");
      expect(draft).toMatchObject({ addressed: false, digestState: "none" });
      await action(draft, "dismiss");
      await action(draft, "dismiss");
    }
    expect(await habits()).toMatchObject({
      total: 5, reactions: 1, dismissed: 4, styleSamples: 0,
      groups: [{ chatId: "room", total: 5, dismissed: 4, digest: true, exempt: false }],
    });
    vi.mocked(rt.feishu.sendCard).mockClear();
    const quiet = await incoming("room");
    expect(quiet).toMatchObject({ status: "pending", digestState: "queued", cardMessageId: "" });
    expect(quiet.aiReason).toContain("习惯");
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
    expect((await incoming("room", { mentionedMe: true })).digestState).toBe("none");
    expect((await incoming("room", { text: "林小白，进展如何？" })).digestState).toBe("none");
    vi.mocked(rt.ai.draftFeishuReply).mockResolvedValueOnce({ ...normal, urgency: "high" });
    expect((await incoming("room")).digestState).toBe("none");
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(3);

    const groupPath = habitsUrl + "/group";
    const invalid = await app.request(groupPath, { method: "PATCH", body: JSON.stringify({ chatId: "other", exempt: true }) });
    expect(invalid.status).toBe(400);
    await request(groupPath, "PATCH", { chatId: "room", exempt: true });
    const exempt = await incoming("room");
    expect(exempt.digestState).toBe("none");
    await action(exempt, "dismiss");
    expect(await habits()).toMatchObject({ total: 5, groups: [{ exempt: true, digest: false }] });
    await request(groupPath, "PATCH", { chatId: "room", exempt: false });
    expect((await incoming("room")).digestState).toBe("queued");
    await setLearning(false);
    expect((await incoming("room")).digestState).toBe("none");
    await setLearning(true);
    expect((await incoming("room")).digestState).toBe("queued");
    expect(await request(habitsUrl, "DELETE")).toMatchObject({ total: 0, groups: [] });
    expect((await incoming("room")).digestState).toBe("none");
    expect((await habits()).total).toBe(0);
  });
});
