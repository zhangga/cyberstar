import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeishuUserMessageItem } from "../src/server/core/feishuUser.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";

describe("two-way Feishu commitments", () => {
  let rt: CyberStarRuntime;
  let now: number;
  beforeEach(() => {
    now = Date.now();
    rt = new CyberStarRuntime({ dataDir: mkdtempSync(join(tmpdir(), "cyberstar-two-way-")), loadEnv: false });
    rt.configManager.updateFromPatch({
      aiCommand: { enabled: false },
      feishuCopilot: { reactionRecallEnabled: false, wsCallbacksEnabled: false },
    });
    vi.spyOn(rt.ai, "isReady").mockReturnValue(false);
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(false);
    vi.spyOn(rt.feishu, "isConfigured").mockReturnValue(false);
    const user = rt.feishuUser;
    vi.spyOn(user, "getSafeStatus").mockReturnValue({ ...user.getSafeStatus(), authorized: true, openId: "me" });
    vi.spyOn(user, "listUserChats").mockResolvedValue([
      { chatId: "dm", chatType: "p2p", name: "小王", p2pTargetId: "wang", external: false },
      { chatId: "room", chatType: "group", name: "研发", p2pTargetId: "", external: false },
      { chatId: "muted", chatType: "group", name: "大群", p2pTargetId: "", external: false, isMuted: true },
    ]);
    vi.spyOn(user, "listChatMessages").mockResolvedValue([]);
    vi.spyOn(user, "batchGetReadStatus").mockResolvedValue(new Map());
  });
  afterEach(async () => {
    await rt.stop();
    vi.restoreAllMocks();
    rmSync(rt.dataDir, { recursive: true, force: true });
  });

  function message(id: string, text: string, patch: Partial<FeishuUserMessageItem> = {}): FeishuUserMessageItem {
    const createdAtMs = patch.createdAtMs ?? now - 20_000;
    return {
      chatId: "dm", messageId: id, msgType: "text", text, createdAtMs, createdAtIso: new Date(createdAtMs).toISOString(),
      senderType: "user", senderId: "wang", senderName: "小王", deleted: false, threadId: "", ...patch,
    };
  }
  function scan(rows: FeishuUserMessageItem[], dryRun = false) {
    vi.mocked(rt.feishuUser.listChatMessages).mockImplementation(async id => rows.filter(row => row.chatId === id));
    return rt.copilot.scanUnreadMessages({ dryRun });
  }
  function high(text: string): CopilotDraftRecord {
    const at = new Date(now - 20_000).toISOString();
    return rt.storage.insertCopilotDraft({
      feishuMessageId: "promise", chatId: "dm", chatName: "小王", chatType: "p2p",
      senderId: "wang", senderName: "小王", originalText: text, messageCreatedAt: at,
      urgency: "high", aiSummary: "", aiReason: "", suggestedReply: "", editedReply: "",
      cardMessageId: "", replyMessageId: "", status: "pending", errorMessage: "", createdAt: at, updatedAt: at,
    });
  }

  it("preserves the sender's promise independently from my request and subsequent reply", async () => {
    const draft = high("我明天给你测试包，麻烦你今天确认需求。");
    const [theirs, mine] = await rt.memory.onIncomingImportantDraft(draft);
    expect(theirs).toMatchObject({ direction: "theirs", counterpartyId: "wang", sourceRef: "counterparty:promise" });
    expect(theirs.dueText).toContain("明天");
    expect(mine.direction).toBe("mine");
    expect(mine.dueText).toContain("今天");
    const result = await rt.memory.onReplySent({
      ...draft, status: "sent", replyMessageId: "sent", editedReply: "我下周一确认需求。",
    });
    expect(result.extractedMemories).toMatchObject([{ id: mine.id, direction: "mine", sourceType: "copilot_sent" }]);
    expect(rt.storage.getMemory(theirs.id)).toEqual(theirs);
    expect(await rt.memory.onIncomingImportantDraft(draft)).toEqual([]);
    expect(rt.storage.listMemories()).toHaveLength(2);
  });

  it("does not let the model attribute a counterparty's deadline or task to my response", async () => {
    vi.mocked(rt.ai.isReady).mockReturnValue(true);
    vi.spyOn(rt.ai, "extractMemoriesFromConversation").mockResolvedValue([{
      category: "commitment", title: "我提交测试包", content: "", dueText: "今天", tags: [], importance: "normal",
    }]);
    const draft = high("我今天发你测试包。");
    const [theirs] = await rt.memory.onIncomingImportantDraft(draft);
    const result = await rt.memory.onReplySent({
      ...draft, status: "sent", replyMessageId: "reply", editedReply: "我后天完成验收。",
    });
    expect(result.extractedMemories).toHaveLength(1);
    expect(result.extractedMemories[0].title).toContain("完成验收");
    expect(result.extractedMemories[0].dueText).toContain("后天");
    expect(rt.storage.getMemory(theirs.id)).toEqual(theirs);
  });

  it("keeps each real speaker and time in a high priority group draft with multiple senders", async () => {
    vi.mocked(rt.feishuUser.batchGetReadStatus).mockImplementation(async ids => new Map(ids.map(id => [id, false])));
    vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "high", suggestedReply: "收到", summary: "", reason: "",
    });
    const first = message("one", "@我 我明天下午三点发你压测报告。", { chatId: "room", mentionedMe: true });
    const second = message("two", "下午给你提供新的测试包。", {
      chatId: "room", mentionedMe: true, senderId: "lin", senderName: "小林", createdAtMs: now - 10_000,
    });
    const result = await scan([first, second]);
    expect(result.drafts).toHaveLength(1);
    expect(rt.storage.getWorkbench(true).briefing.focus).toHaveLength(1);
    expect(rt.storage.listMemories()).toMatchObject([
      { contactName: "小林", direction: "theirs", createdAt: second.createdAtIso },
      { contactName: "小王", direction: "theirs", createdAt: first.createdAtIso },
    ]);
    await scan([first, second]);
    expect(rt.storage.listMemories()).toHaveLength(2);
  });

  it("captures both sides even before drafts, only for the authorized conversation and window", async () => {
    const promise = "明天下午给你发报告。";
    const rows = [
      message("incoming", promise),
      message("reply", "我周五完成评审。", { senderId: "me", parentId: "incoming", createdAtMs: now - 15_000 }),
      message("mine", "请确认", { chatId: "room", senderId: "me", createdAtMs: now - 40_000 }),
      message("quote", promise, { chatId: "room", parentId: "mine" }),
      message("chatter", promise, { chatId: "room" }),
      message("all", promise, { chatId: "room", mentionedAll: true }),
      message("miss", promise, { chatId: "muted" }),
      message("sim_fake", promise),
      message("bot", promise, { senderType: "app" }),
      message("old", promise, { createdAtMs: now - 86_400_000 }),
      message("future", promise, { createdAtMs: now + 86_400_000 }),
      message("deleted", promise, { deleted: true }),
    ];
    await scan(rows, true);
    expect(rt.storage.listMemories()).toEqual([]);
    await scan(rows);
    await scan(rows);
    expect(rt.storage.listMemories().map(m => m.sourceRef).sort()).toEqual([
      "counterparty:incoming", "counterparty:quote", "observed:reply",
    ]);
    const item = rt.storage.getMemoryBySourceRef("counterparty:incoming")!;
    rt.storage.deleteMemory(item.id);
    await scan(rows);
    expect(rt.storage.listMemories()).toHaveLength(2);
  });

  it("does not infer promises from questions, third parties, requests, uncertainty or completed actions", async () => {
    const negatives = [
      "我明天给你测试包可以吗？", "他明天给你测试包。", "你明天帮我处理。", "我可能明天给你发。",
      "我已经发你测试包了。", "我明天不会给你发报告。", "明天你给我发报告", "我会尽量明天把报告发给你。",
      "我想请你明天确认。", "我听说他明天给你发报告。", "/ai 我明天给你发报告。",
      "我给你发个链接：https://example.org", "我刚把压测报告发给你", "他说： 我明天给你压测报告。",
      "如果测试通过，我明天给你测试包。",
    ];
    await scan(negatives.map((text, i) => message("no" + i, text)));
    expect(rt.storage.listMemories()).toEqual([]);
  });

  it("uses unique, later delivery evidence without closing, overwriting or reviving rejected evidence", async () => {
    const promise = message("promise", "我明天把压测报告发给你。");
    const after = (id: string, text: string, patch: Partial<FeishuUserMessageItem> = {}) =>
      message(id, text, { createdAtMs: now - 5_000, ...patch });
    const delivered = "压测报告已发给你，请查收。";
    await scan([
      promise, after("early", delivered, { createdAtMs: now - 30_000 }),
      after("someone", delivered, { senderId: "lin" }), after("elsewhere", delivered, { chatId: "room" }),
      after("question", "压测报告发了吗？"), after("negative", "压测报告还没发。"),
      after("other", "测试包已发。"), after("link", "https://example.org"),
    ]);
    const [item] = rt.storage.listMemories();
    expect(item.delivery).toBeUndefined();
    const evidence = after("yes", delivered);
    await scan([promise, evidence]);
    const marked = rt.storage.getMemory(item.id)!;
    expect(marked).toMatchObject({ status: "open", delivery: { messageId: "yes", text: delivered } });
    await scan([promise, evidence, after("later", delivered)]);
    expect(rt.storage.getMemory(item.id)).toEqual(marked);
    rt.storage.updateMemory(item.id, { delivery: undefined });
    await scan([promise, evidence]);
    expect(rt.storage.getMemory(item.id)?.delivery).toBeUndefined();
  });

  it("requires direct evidence when two commitments might match, including in one poll", async () => {
    const messages = [
      message("a", "下午给你测试包"), message("b", "明天给你测试包"),
      message("ambiguous", "测试包已发。", { createdAtMs: now - 15_000 }),
      message("quote", "已发，请查收。", { parentId: "a", createdAtMs: now - 5_000 }),
    ];
    await scan(messages);
    await scan(messages);
    expect(rt.storage.getMemoryBySourceRef("counterparty:a")?.delivery?.messageId).toBe("quote");
    expect(rt.storage.getMemoryBySourceRef("counterparty:b")?.delivery).toBeUndefined();
  });

  it("matches named files and delivery links without downloading their contents", async () => {
    await scan([
      message("a", "下午给你提供新的测试包。"), message("b", "我明天提供配置表。"),
      message("package", "测试包下载 https://example.org/build?id=3", { createdAtMs: now - 5_000 }),
      message("config", "[文件] 配置表.xlsx", {
        createdAtMs: now - 1_000, msgType: "file",
        files: [{ fileName: "配置表.xlsx", messageId: "config", fileKey: "file" }],
      }),
    ]);
    expect(rt.storage.getMemoryBySourceRef("counterparty:a")?.delivery?.messageId).toBe("package");
    expect(rt.storage.getMemoryBySourceRef("counterparty:b")?.delivery?.messageId).toBe("config");
  });

  it("tracks a directly mentioned external build bot only when authorized, without creating commitments", async () => {
    vi.mocked(rt.feishu.isConfigured).mockReturnValue(true);
    vi.spyOn(rt.feishu, "verifyBot").mockResolvedValue({ ok: true, botOpenId: "our-bot" });
    vi.mocked(rt.feishuUser.batchGetReadStatus).mockImplementation(async ids => new Map(ids.map(id => [id, false])));
    vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "high", suggestedReply: "收到", summary: "", reason: "",
    });
    const target = rt.storage.matters.create({ title: "客户端发版", keywords: ["测试包"] });
    const bot = { chatId: "room", senderType: "app", senderId: "ci", senderName: "构建", msgType: "interactive",
      mentionedMe: true, createdAtMs: Date.now() };
    const rows = [
      message("ci-failure", "测试包构建失败，请立即确认。我明天给你测试包。", bot),
      message("ours", "测试包失败", { ...bot, senderId: "our-bot" }),
      message("broadcast", "测试包失败", { ...bot, mentionedMe: false, mentionedAll: true }),
    ];
    rt.configManager.updateFromPatch({ feishuCopilot: { includeBotMentions: false } });
    await scan(rows);
    expect(rt.storage.matters.list()[0].events).toHaveLength(1);
    rt.configManager.updateFromPatch({ feishuCopilot: { includeBotMentions: true } });
    await scan(rows);
    await scan(rows);
    const [matter] = rt.storage.matters.list();
    expect(matter).toMatchObject({ id: target.id, signal: "blocked" });
    expect(matter.events.filter(e => e.source === "message")).toMatchObject([{ ref: "ci-failure" }]);
    expect(rt.storage.listMemories()).toEqual([]);
  });

  it("observes matter messages with extraction off, excluding dry runs, muted, ignored, command and deleted messages", async () => {
    rt.configManager.updateFromPatch({
      memory: { autoExtractCommitments: false }, feishuCopilot: { ignoredChatIds: ["room"] },
    });
    const observe = vi.spyOn(rt.storage.matters, "observeMessages");
    const rows = [
      message("my-update", "测试包已经准备好。", { senderId: "me" }),
      message("incoming", "我明天给你测试包。"),
      message("ignored", "测试包延期", { chatId: "room" }),
      message("muted", "测试包完成", { chatId: "muted" }),
      message("command", "/ai 查测试包", { senderId: "me" }),
      message("deleted", "测试包", { deleted: true }),
    ];
    await scan(rows, true);
    expect(observe).not.toHaveBeenCalled();
    await scan(rows);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0][0]).toMatchObject([
      { messageId: "my-update", senderName: "我" }, { messageId: "incoming", senderName: "小王" },
    ]);
    rt.configManager.updateFromPatch({ memory: { enabled: false, autoExtractCommitments: true } });
    await scan(rows);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(rt.storage.listMemories()).toEqual([]);
  });
});
