import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeishuUserMessageItem } from "../src/server/core/feishuUser.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { recordReplyHabit, setHabitGroupExempt } from "../src/server/core/replyHabits.js";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";

describe("Daily inbox reconciliation", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;
  let now: number;
  beforeEach(() => {
    now = Date.now();
    rt = new CyberStarRuntime({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-resolution-")), loadEnv: false,
    });
    rt.configManager.updateFromPatch({
      aiCommand: { enabled: false },
      feishuCopilot: { replyDeliveryMode: "openapi", reactionRecallEnabled: false, wsCallbacksEnabled: false },
    });
    app = createApp(rt);
    const user = rt.feishuUser;
    vi.spyOn(user, "getSafeStatus").mockReturnValue({ ...user.getSafeStatus(), authorized: true, openId: "me" });
    vi.spyOn(user, "listUserChats").mockResolvedValue(["p2p", "group"].map(id => ({
      chatId: id, chatType: id === "p2p" ? "p2p" : "group", name: id, external: false, p2pTargetId: "you",
    })));
    vi.spyOn(user, "batchGetReadStatus").mockResolvedValue(new Map());
    vi.spyOn(user, "listChatMessages").mockResolvedValue([]);
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(false);
    vi.spyOn(rt.feishu, "patchCard").mockResolvedValue(undefined);
    vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("card");
    vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "normal", suggestedReply: "下午看一下", summary: "检查", reason: "提问",
    });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await rt.stop();
    vi.restoreAllMocks();
    fs.rmSync(rt.dataDir, { recursive: true, force: true });
  });

  function seed(id: string, patch: Partial<CopilotDraftRecord> = {}) {
    const timestamp = new Date(now - 120000).toISOString();
    return rt.storage.insertCopilotDraft({
      feishuMessageId: id, chatId: "p2p", chatName: "测试", chatType: "p2p",
      senderId: "you", senderName: "同事", originalText: "评审？", messageCreatedAt: timestamp,
      urgency: "normal", aiSummary: "评审", aiReason: "", suggestedReply: "原建议", editedReply: "",
      cardMessageId: "", replyMessageId: "", status: "pending", digestState: "queued",
      errorMessage: "", createdAt: timestamp, updatedAt: timestamp, ...patch,
    });
  }

  function message(id: string, patch: Partial<FeishuUserMessageItem> = {}): FeishuUserMessageItem {
    return {
      messageId: id, senderId: "me", chatId: "p2p", senderType: "user", msgType: "text",
      text: "明天两点", senderName: "", deleted: false, threadId: "",
      createdAtMs: now - 1000, createdAtIso: new Date(now - 1000).toISOString(), ...patch,
    };
  }
  function scan(messages: FeishuUserMessageItem[], dryRun = false) {
    vi.mocked(rt.feishuUser.listChatMessages).mockImplementation(async id => messages.filter(m => m.chatId === id));
    return rt.copilot.scanUnreadMessages({ dryRun });
  }
  function resolve(id: number, resolved: unknown, expectedUpdatedAt?: string) {
    return app.request(`/api/copilot/drafts/${id}/resolution`, {
      method: "POST", body: JSON.stringify({ resolved, expectedUpdatedAt }),
    });
  }

  function enableChatLearning() {
    vi.useFakeTimers({ now: now - 60_000, toFake: ["Date"] });
    rt.configManager.updateFromPatch({
      memory: { learnFromChat: true }, feishuCopilot: { autoResolveReplies: false },
    });
    vi.setSystemTime(now);
  }

  it("samples direct replies and standalone updates without a pending draft, extra history or model calls", async () => {
    enableChatLearning();
    const history = vi.spyOn(rt.feishuUser, "listChatMessagesHistory");
    const rows = [
      message("before", { text: "启用前的发言", createdAtMs: now - 70_000 }),
      message("question", { senderId: "you", text: "准备好了吗", createdAtMs: now - 20_000 }),
      message("answer", { text: "我还在确认呢" }),
      message("group", { chatId: "group", text: "群里有人吗", senderId: "you", createdAtMs: now - 25_000 }),
      message("free", { chatId: "group", text: "同步一下排期" }),
      message("quote", { chatId: "group", parentId: "group", text: "在呢" }),
    ];
    await scan(rows, true);
    expect(rt.storage.listReplySamples()).toEqual([]);
    await scan(rows);
    await scan(rows);
    const samples = rt.storage.listReplySamples();
    expect(samples).toHaveLength(3);
    expect(samples).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceMessageId: "answer", incomingText: "准备好了吗", finalReply: "我还在确认呢" }),
      expect.objectContaining({ sourceMessageId: "free", incomingText: "", finalReply: "同步一下排期" }),
      expect.objectContaining({ sourceMessageId: "quote", incomingText: "群里有人吗", finalReply: "在呢" }),
    ]));
    expect(rt.storage.findContactProfile({ chatId: "group" })?.sampleCount).toBe(2);
    expect(history).not.toHaveBeenCalled();
    expect(rt.ai.draftFeishuReply).not.toHaveBeenCalled();
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
    rt.storage.deleteReplySample(samples[0].id);
    await scan(rows);
    expect(rt.storage.listReplySamples()).toHaveLength(2);
  });

  it("does not collect commands, secrets, simulations, bot traffic, or unaltered suggestions", async () => {
    enableChatLearning();
    seed("sent", { status: "sent", replyMessageId: "copied", suggestedReply: "这样做没问题" });
    seed("pending", { suggestedReply: "待发送的建议" });
    rt.configManager.updateFromPatch({ aiCommand: { prefix: "/助手" } });
    await scan([
      message("copied", { text: "按消息标识去重" }),
      ...["这样做没问题！", "待发送的建议", "自动生成的内容\n[AI 生成]", "@机器人 /ai: 收集数据",
        "/助手 梳理进度", "验证码是 123456", "我的密码是ABC", "https://example.com", "[图片]"]
        .map((text, i) => message("omit" + i, { text })),
      message("sim_source", { text: "这是模拟消息" }),
      message("removed", { text: "撤回不能入库", deleted: true }),
      message("robot", { senderType: "app", text: "机器人代发内容" }),
      message("source", { msgType: "file", text: "这个是附件信息" }),
    ]);
    expect(rt.storage.listReplySamples()).toEqual([]);
  });

  it("respects exclusions and the start of a new opt-in window even after a backup restore", async () => {
    const patch = (memory: Record<string, boolean>) => rt.configManager.updateFromPatch({ memory });
    const rows = [message("one", { text: "刚才有个想法" }), message("two", { chatId: "group", text: "一起讨论一下" })];
    rt.configManager.restoreBackup({ schemaVersion: 1, config: { memory: { learnFromChat: true } } }, "merge", true);
    expect(rt.configManager.config.memory.learnFromChat).toBe(false);
    enableChatLearning();
    const contact = rt.storage.upsertContactProfile({ chatId: "p2p", contactName: "同事", autoDistillEnabled: false });
    recordReplyHabit(rt.storage, seed("ordinary", {
      chatType: "group", chatId: "group", status: "dismissed", addressed: false, digestState: "none",
    }), "dismiss", { addressed: false });
    setHabitGroupExempt(rt.storage, "group", true);
    await scan(rows);
    rt.storage.updateContactProfile(contact.id, { autoDistillEnabled: true });
    rt.configManager.updateFromPatch({ feishuCopilot: { ignoredChatIds: ["p2p"] } });
    await scan(rows);
    rt.configManager.updateFromPatch({ feishuCopilot: { ignoredChatIds: [] } });
    patch({ learnFromReplies: false });
    await scan(rows);
    patch({ learnFromReplies: true });
    await scan(rows);
    expect(rt.storage.listReplySamples()).toEqual([]);
    vi.setSystemTime(now + 5000);
    await scan([message("latest", { createdAtMs: now + 1500, text: "下午再讨论吧" })]);
    expect(rt.storage.listReplySamples().map(s => s.sourceMessageId)).toEqual(["latest"]);
  });

  it("caps daily learning and derives phrasing only from current, same-chat examples", async () => {
    enableChatLearning();
    const texts = ["收到，我先看下日志哈", "收到！我来处理哈", "收到 我再查一下哈", "目前数据没问题", "明天下午开会"];
    const rows = texts.map((text, i) => message("r" + i, { text, createdAtMs: now - 10_000 + i }));
    await scan(rows);
    await scan([...rows, message("extra", { text: "第六条不收录" })]);
    const preview = (chatId: string) => rt.memory.buildDraftMemoryContext({
      chatId, chatName: "p2p", chatType: "p2p", senderName: "p2p", messageText: "有进展吗",
    });
    expect(rt.storage.listReplySamples()).toHaveLength(5);
    expect(preview("p2p").promptBlock).toContain("以「收到」开头");
    expect(preview("p2p").promptBlock).toContain("我的发言");
    expect(preview("p2p").usedSamples).toBe(2);
    expect(preview("other").usedSamples).toBe(0);
    expect(preview("other").promptBlock).not.toContain("以「收到」开头");
    rt.storage.deleteReplySample(rt.storage.listReplySamples()[0].id);
    expect(preview("p2p").promptBlock).not.toContain("以「收到」开头");
    rt.configManager.updateFromPatch({ memory: { injectIntoDrafts: false } });
    expect(preview("p2p").usedSamples).toBe(0);
  });

  it("captures a dated promise made before the first draft without a model call or repeatedly recreating deleted tasks", async () => {
    const rows = [
      message("first", { senderId: "you", senderName: "小周", text: "麻烦发一下计划", createdAtMs: now - 30000 }),
      message("fast", { text: "我明天下午发给你。" }),
    ];
    const extract = vi.spyOn(rt.ai, "extractMemoriesFromConversation");
    await scan(rows, true);
    expect(rt.storage.openCommitments()).toHaveLength(0);
    await scan(rows);
    await scan(rows);
    const open = rt.storage.openCommitments();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ contactName: "小周", sourceRef: "observed:fast" });
    expect(open[0].dueText).toMatch(/^\d{4}-\d\d-\d\d/);
    expect(extract).not.toHaveBeenCalled();
    expect(rt.storage.listReplySamples()).toHaveLength(0);
    expect(rt.storage.getCopilotDraftCounts().sent).toBe(0);
    rt.storage.deleteMemory(open[0].id);
    await scan(rows);
    expect(rt.storage.openCommitments()).toHaveLength(0);
  });

  it("removes only the answered turns from the workbench and digest without learning unsent text", async () => {
    const p = seed("dm");
    const g = seed("mention", { chatId: "group", chatType: "group", urgency: "high" });
    const another = seed("old");
    const rows = [
      message("dm", { senderId: "you", createdAtMs: now - 120000 }),
      message("out"),
      message("quote", { chatId: "group", parentId: "mention" }),
    ];
    expect((await scan(rows, true)).resolvedByReply).toBe(0);
    expect((await scan(rows)).resolvedByReply).toBe(2);
    expect((await scan(rows)).resolvedByReply).toBe(0);
    expect(rt.storage.getCopilotDraftCounts()).toMatchObject({ sent: 0, resolved: 2, pending: 1, total: 3, digestQueued: 1 });
    expect(rt.storage.getWorkbench(true).queue.map(i => i.id)).toEqual([another.id]);
    expect(rt.storage.getCopilotDraft(g.id)).toMatchObject({ resolution: "reply", replyMessageId: "" });
    expect(rt.storage.listReplySamples()).toEqual([]);
    expect(rt.ai.draftFeishuReply).not.toHaveBeenCalled();
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
    expect((await resolve(p.id, false)).status).toBe(200);
    expect((await scan(rows)).resolvedByReply).toBe(0);
    expect(rt.storage.getCopilotDraft(p.id)).toMatchObject({ status: "pending", resolution: "", digestState: "none" });
  });

  it("preserves drafts on group chatter, thread roots, commands, ambiguous, old and deleted messages", async () => {
    seed("q", { chatId: "group", chatType: "group" });
    seed("p");
    const incoming = message("p", { senderId: "you", createdAtMs: now - 120000 });
    for (const reply of [
      message("g", { chatId: "group", rootId: "q" }),
      message("g", { chatId: "group", parentId: "p" }),
      message("r", { parentId: "other" }), message("r", { deleted: true }),
      message("r", { text: "/ai 编译" }), message("r", { msgType: "image" }),
      message("r", { senderType: "app" }), message("r", { senderId: "other" }),
      message("r", { createdAtMs: now + 3600000 }), message("r", { parentId: "p", createdAtMs: now - 140000 }),
    ]) expect((await scan([incoming, reply])).resolvedByReply).toBe(0);
    rt.configManager.updateFromPatch({ feishuCopilot: { autoResolveReplies: false } });
    expect((await scan([incoming, message("r")])).resolvedByReply).toBe(0);
    expect(rt.storage.getWorkbench(true).counts.reply).toBe(2);
  });

  it("validates transitions and prevents stale workbench actions, including after undo", async () => {
    const d = seed("question");
    expect((await resolve(d.id, "false")).status).toBe(400);
    expect((await resolve(d.id, false)).status).toBe(409);
    const result = await resolve(d.id, true, d.updatedAt);
    expect(result.status).toBe(200);
    await expect(rt.copilot.approveAndSendDraft(d.id)).rejects.toThrow("已处理");
    expect((await resolve(d.id, false, d.updatedAt)).status).toBe(409);
    const { draft } = await result.json();
    expect(draft.resolution).toBe("manual");
    expect((await resolve(d.id, false, draft.updatedAt)).status).toBe(200);
    expect((await resolve(d.id, true, d.updatedAt)).status).toBe(409);
    for (const status of ["sending", "sent", "dismissed"] as const) {
      expect((await resolve(seed(status, { status }).id, true)).status).toBe(409);
    }
    expect((await resolve(999, true)).status).toBe(404);
    const item = rt.storage.insertMemory({
      category: "commitment", title: "评审", content: "两点", contactName: "", chatId: "", chatName: "",
      sourceType: "manual", sourceRef: "", dueText: "", status: "open", importance: "normal", tags: [],
    });
    rt.storage.updateMemory(item.id, { title: "推迟评审" });
    const stale = await app.request(`/api/memory/items/${item.id}`, {
      method: "PATCH", body: JSON.stringify({ status: "done", expectedUpdatedAt: item.updatedAt }),
    });
    expect(stale.status).toBe(409);
    expect(rt.storage.getMemory(item.id)).toMatchObject({ title: "推迟评审", status: "open" });
  });

  it("orders urgent drafts before limiting a digest, and protects restored items from old buttons", async () => {
    const immediate = seed("review", { digestState: "none" });
    for (let i = 0; i < 31; i++) seed("ordinary_" + i);
    const high = seed("urgent", { urgency: "high" });
    expect(rt.storage.getWorkbench(true).queue.slice(0, 2).map(i => i.id)).toEqual([high.id, immediate.id]);
    expect(rt.storage.listCopilotDrafts({ status: "inbox", limit: 2 }).map(i => i.id)).toEqual([high.id, immediate.id]);
    vi.mocked(rt.feishu.canSend).mockReturnValue(true);
    expect((await rt.copilot.flushLowUrgencyDigest()).count).toBe(15);
    expect(rt.storage.getCopilotDraftCounts().digestQueued).toBe(17);
    expect(rt.storage.getCopilotDraft(high.id)).toMatchObject({ digestState: "sent", cardMessageId: "card" });
    await rt.copilot.setDraftResolution(high.id, "manual");
    await rt.copilot.setDraftResolution(high.id, "");
    await rt.copilot.handleCardAction({
      operator: { open_id: "me" }, context: { open_message_id: "card" },
      action: { value: { action: "dismiss_digest", draftIds: String(high.id) } },
    });
    expect(rt.storage.getCopilotDraft(high.id)).toMatchObject({ status: "pending", digestState: "none", cardMessageId: "" });
  });

  it("waits for the next digest interval after an empty slot", async () => {
    rt.configManager.updateFromPatch({
      feishuCopilot: { digestSchedule: "interval", digestIntervalMinutes: 60 },
    });
    vi.mocked(rt.feishu.canSend).mockReturnValue(true);
    const tick = (hour: number, min = 0) => rt.copilot.maybeRunScheduledDigest(new Date(2026, 11, 17, hour, min));
    await tick(12);
    await tick(13);
    const draft = seed("deferred");
    await tick(13, 5);
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
    await tick(14);
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(rt.storage.getCopilotDraft(draft.id)?.digestState).toBe("sent");
  });

  it("does not overwrite a manual resolution when a delayed push fails", async () => {
    let fail!: (reason: Error) => void;
    vi.mocked(rt.feishu.canSend).mockReturnValue(true);
    vi.mocked(rt.feishu.sendCard).mockReturnValueOnce(new Promise<string>((_, reject) => { fail = reject; }));
    const request = rt.copilot.simulateIncomingMessage({ sendCard: true });
    await vi.waitFor(() => expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1));
    const draft = rt.storage.listCopilotDrafts()[0];
    const resolved = await rt.copilot.setDraftResolution(draft.id, "manual");
    fail(new Error("offline"));
    expect(await request).toMatchObject({ status: "resolved", updatedAt: resolved.updatedAt, errorMessage: "" });
    expect((await resolve(draft.id, false, resolved.updatedAt)).status).toBe(200);
    expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("pending");
  });

  it("reconciles an in-flight card without invalidating Undo or racing a slower remote edit", async () => {
    let finishSend!: (id: string) => void;
    const sending = new Promise<string>(done => { finishSend = done; });
    vi.mocked(rt.feishu.canSend).mockReturnValue(true);
    vi.mocked(rt.feishu.sendCard).mockReturnValue(sending);
    vi.spyOn(rt.feishu, "isConfigured").mockReturnValue(true);
    let finishPatch!: () => void;
    vi.mocked(rt.feishu.patchCard).mockReturnValueOnce(new Promise<void>(done => { finishPatch = done; }));
    const draftRequest = rt.copilot.simulateIncomingMessage({ sendCard: true });
    await vi.waitFor(() => expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1));
    const draft = rt.storage.listCopilotDrafts()[0];
    const resolved = await rt.copilot.setDraftResolution(draft.id, "manual");
    finishSend("card_1");
    await draftRequest;
    expect(rt.feishu.patchCard).toHaveBeenCalledTimes(1);
    expect((await resolve(draft.id, false, resolved.updatedAt)).status).toBe(200);
    expect(rt.feishu.patchCard).toHaveBeenCalledTimes(1);
    finishPatch();
    await vi.waitFor(() => expect(rt.feishu.patchCard).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(vi.mocked(rt.feishu.patchCard).mock.calls[1])).toContain("btn_send_");
    expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("pending");
  });

  it("ignores earlier reactions and a late recall result if the draft was just handled", async () => {
    const draft = seed("q");
    rt.configManager.updateFromPatch({ feishuCopilot: { reactionRecallEnabled: true } });
    vi.spyOn(rt.feishuUser, "batchQueryMessageReactions").mockResolvedValue(new Map([
      ["q", [{ operatorId: "me", operatorType: "user", reactionId: "key", emojiType: "Typing", actionTimeMs: now - 500 }]],
    ]));
    vi.mocked(rt.ai.draftFeishuReply).mockImplementationOnce(async () => {
      await rt.copilot.setDraftResolution(draft.id, "manual");
      return { shouldNotify: true, urgency: "normal", summary: "test", suggestedReply: "late", reason: "test" };
    });
    const messages = [message("q", { senderId: "you" })];
    expect((await scan(messages)).reactionRecalled).toBe(0);
    expect(rt.storage.getCopilotDraft(draft.id)).toMatchObject({ status: "resolved", suggestedReply: "原建议" });
    vi.mocked(rt.feishuUser.batchQueryMessageReactions).mockResolvedValue(new Map([
      ["q", [{ operatorId: "me", operatorType: "user", reactionId: "older", emojiType: "Typing", actionTimeMs: now - 800 }]],
    ]));
    expect((await scan(messages)).reactionRecalled).toBe(0);
    expect(rt.ai.draftFeishuReply).toHaveBeenCalledTimes(1);
  });

  it("only closes an explicitly linked, actually delivered task in the right conversation", async () => {
    const draft = seed("question");
    vi.spyOn(rt.feishuUser, "sendChatMessageAsUser").mockResolvedValueOnce("web_fill_test").mockResolvedValue("om_sent");
    for (const [i, rawText] of ["/ai #1 回复", "/ai 回复", "/ai #1 回复", "/ai #1 回复"].entries()) {
      const cmd = rt.storage.insertAiCommand({
        feishuMessageId: "cmd" + i, sourceChannel: "polling", chatId: "p2p", chatName: "", chatType: "p2p",
        isBotDm: false, parentMessageId: "", linkedDraftId: draft.id, linkedChatId: i === 2 ? "other" : "p2p",
        linkedChatName: "", linkedChatType: "p2p", linkedSenderName: "", rawText, instruction: "回复",
        engine: "codex_cli", commitMode: "confirm_before_commit", directCommitRequested: false,
        projectId: 0, projectName: "", projectRootPath: "", vcsType: "none", vcsBranch: "",
        status: "completed", summary: "完成", analysis: "", verification: "", commitMessage: "",
        suggestedChatReply: "", changedFiles: [], diffPreview: "", commitHash: "", pushed: false,
        replySent: false, cardMessageId: "", errorMessage: "", durationMs: 0,
      });
      await rt.aiCommands.notifyLinkedChat(cmd.id, undefined, { skipPatchCard: true });
      expect(rt.storage.getCopilotDraft(draft.id)?.resolution).toBe(i === 3 ? "task" : "");
    }
  });

  it("routes normal group traffic to digest while preserving direct @ mentions during real scans", async () => {
    rt.configManager.updateFromPatch({ feishuCopilot: { notificationMode: "focused" } });
    vi.mocked(rt.feishu.canSend).mockReturnValue(true);
    vi.mocked(rt.feishuUser.batchGetReadStatus).mockImplementation(async ids => new Map(ids.map(id => [id, false])));
    const incoming = { senderId: "you", chatId: "group" };
    const quiet = await scan([message("general", incoming)]);
    expect(quiet.drafts[0]).toMatchObject({ status: "pending", digestState: "queued" });
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
    const urgent = await scan([message("direct", { ...incoming, mentionedMe: true })]);
    expect(urgent.drafts[0]).toMatchObject({ status: "pending", digestState: "none", urgency: "high" });
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1);
  });
});
