import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeishuUserMessageItem } from "../src/server/core/feishuUser.js";
import { CyberStarRuntime } from "../src/server/runtime.js";

describe("assistant value through the Feishu workflow", () => {
  let rt: CyberStarRuntime;
  let rows: FeishuUserMessageItem[];
  let sequence: number;
  const normal = {
    shouldNotify: true, urgency: "normal", summary: "确认进展", reason: "需要答复", suggestedReply: "明天给你回复。",
  } as const;
  const today = () => rt.storage.activity.report().today;

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected external request"));
    rt = new CyberStarRuntime({ dataDir: mkdtempSync(join(tmpdir(), "cyberstar-value-")), loadEnv: false });
    rt.configManager.updateFromPatch({
      feishuCopilot: {
        replyDeliveryMode: "openapi", wsCallbacksEnabled: false, reactionRecallEnabled: false,
        lowUrgencyDigestEnabled: false, appendAiGeneratedTag: true, aiGeneratedTagText: "[测试标记]",
      },
      aiCommand: { enabled: false }, memory: { autoExtractCommitments: false },
    });
    rows = [];
    sequence = 0;
    const user = rt.feishuUser;
    vi.spyOn(user, "getSafeStatus").mockReturnValue({ ...user.getSafeStatus(), authorized: true, openId: "me", userName: "小林" });
    vi.spyOn(user, "listUserChats").mockResolvedValue([
      { chatId: "dm", chatType: "p2p", name: "小王", p2pTargetId: "colleague", external: false },
      { chatId: "room", chatType: "group", name: "讨论群", p2pTargetId: "", external: false },
    ]);
    vi.spyOn(user, "listChatMessages").mockImplementation(async id => rows.filter(row => row.chatId === id));
    vi.spyOn(user, "batchGetReadStatus").mockImplementation(async ids => new Map(ids.map(id => [id, false])));
    vi.spyOn(user, "replyMessageAsUser").mockImplementation(async id => "reply_" + id);
    vi.spyOn(user, "sendChatMessageAsUser").mockResolvedValue("om_delivered");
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

  async function incoming({ chatId = "dm", dryRun = false } = {}) {
    const createdAtMs = Date.now() - 20_000;
    rows = [{
      chatId, messageId: "om_" + ++sequence, msgType: "text", text: "进展如何？", createdAtMs,
      createdAtIso: new Date(createdAtMs).toISOString(), senderType: "user", senderName: "小王",
      senderId: "colleague", deleted: false, threadId: "",
    }];
    const result = await rt.copilot.scanUnreadMessages({ dryRun });
    expect(result.ok).toBe(true);
    expect(result.drafts).toHaveLength(1);
    return result.drafts[0];
  }

  it("excludes simulations, dry runs, failed delivery and browser fill-only", async () => {
    const capture = vi.spyOn(rt.memory, "onIncomingImportantDraft");
    const sim = await rt.copilot.simulateIncomingMessage({ sendCard: true });
    await rt.copilot.approveAndSendDraft(sim.id);
    vi.mocked(rt.ai.draftFeishuReply).mockResolvedValueOnce({ ...normal, urgency: "high" });
    const dry = await incoming({ dryRun: true });
    expect(capture).not.toHaveBeenCalled();
    await rt.copilot.dismissDraft(dry.id);
    vi.mocked(rt.feishu.sendCard).mockRejectedValueOnce(new Error("offline"));
    const failed = await incoming();
    vi.mocked(rt.feishuUser.replyMessageAsUser).mockRejectedValueOnce(new Error("offline"));
    await expect(rt.copilot.approveAndSendDraft(failed.id)).rejects.toThrow("offline");
    expect(today()).toMatchObject({ handled: 0, saved: 0, eligible: 0, filtered: 0 });

    rt.configManager.updateFromPatch({ feishuCopilot: { replyDeliveryMode: "web_browser", webAutoFillOnly: true } });
    vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockResolvedValue({
      filledOnly: true, delivered: false, strategy: "test", resolvedChatTitle: "测试", currentUrl: "",
    });
    vi.mocked(rt.ai.draftFeishuReply).mockResolvedValueOnce({ ...normal, urgency: "high" });
    const filled = await incoming();
    expect(capture).toHaveBeenCalledTimes(1);
    await rt.copilot.approveAndSendDraft(filled.id);
    expect(today()).toMatchObject({ immediate: 1, handled: 0, saved: 0 });
    await rt.copilot.setDraftResolution(filled.id, "manual");
    expect(today()).toMatchObject({ immediate: 1, handled: 1, saved: 0 });
  });

  it("counts delivered text without the AI marker, edits, reactions and single dismissals once", async () => {
    const accepted = await incoming();
    await rt.copilot.approveAndSendDraft(accepted.id);
    await rt.copilot.approveAndSendDraft(accepted.id);
    await rt.copilot.approveAndSendDraft((await incoming()).id, "下午同步。");
    await rt.copilot.reactToDraft((await incoming()).id, "Get");
    const ignored = await incoming();
    await rt.copilot.dismissDraft(ignored.id);
    await rt.copilot.dismissDraft(ignored.id);
    expect(today()).toMatchObject({
      handled: 4, saved: 1.8, adopted: 1, edited: 1, reactions: 1, adoptionRate: 50, immediate: 4,
    });
  });

  it("reverses both manual and observed resolution without conflating them with adopted replies", async () => {
    const draft = await incoming();
    const createdAtMs = Date.now() - 1_000;
    rows.push({
      ...rows[0], messageId: "om_self", senderId: "me", senderName: "小林", text: "已经完成了。",
      createdAtMs, createdAtIso: new Date(createdAtMs).toISOString(),
    });
    expect((await rt.copilot.scanUnreadMessages()).resolvedByReply).toBe(1);
    expect(today()).toMatchObject({ handled: 1, saved: 0, adoptionRate: 0 });
    await rt.copilot.setDraftResolution(draft.id, "");
    expect(today()).toMatchObject({ handled: 0, adoptionRate: null });
    await rt.copilot.setDraftResolution(draft.id, "manual");
    expect(today()).toMatchObject({ handled: 1, saved: 0 });
    await rt.copilot.setDraftResolution(draft.id, "");
    expect(today()).toMatchObject({ handled: 0, immediate: 1 });
  });

  it("settles grouped notifications only on delivery or action and handles repeated batch dismissal", async () => {
    rt.configManager.updateFromPatch({ feishuCopilot: { notificationMode: "priority", lowUrgencyDigestEnabled: true } });
    vi.mocked(rt.ai.draftFeishuReply).mockResolvedValueOnce({ ...normal, urgency: "low" });
    const low = await incoming();
    const policy = await incoming();
    rt.copilot.setFocusMute(30);
    const focus = await incoming();
    const handled = await incoming();
    await rt.copilot.dismissDraft(handled.id);
    await rt.copilot.simulateIncomingMessage({ sendCard: true, respectDigest: true });
    await incoming({ dryRun: true });
    expect(await rt.copilot.flushLowUrgencyDigest({ dryRun: true })).toMatchObject({ count: 5 });
    vi.mocked(rt.feishu.sendCard).mockRejectedValueOnce(new Error("offline"));
    await expect(rt.copilot.flushLowUrgencyDigest()).rejects.toThrow("offline");
    expect(today()).toMatchObject({ eligible: 1, focus: 1, deferred: 1, digestCards: 0, handled: 1 });
    const digest = await rt.copilot.flushLowUrgencyDigest();
    expect(today()).toMatchObject({
      eligible: 4, deferred: 4, low: 1, focus: 2, policy: 1, digestCards: 1, avoided: 3, compressionRate: 75,
    });
    const action = {
      operator: { open_id: "me" }, context: { open_message_id: digest.cardMessageId },
      action: { value: { action: "dismiss_digest", draftIds: [low.id, low.id, policy.id, focus.id].join(",") } },
    };
    await rt.copilot.handleCardAction(action);
    await rt.copilot.handleCardAction(action);
    expect(today()).toMatchObject({ handled: 4, saved: 0, digestCards: 1 });
  });

  it("attributes habit routing separately from notification policy", async () => {
    for (let i = 0; i < 5; i++) await rt.copilot.dismissDraft((await incoming({ chatId: "room" })).id);
    const quiet = await incoming({ chatId: "room" });
    expect(quiet.digestState).toBe("queued");
    await rt.copilot.approveAndSendDraft(quiet.id);
    expect(today()).toMatchObject({ immediate: 5, deferred: 1, habit: 1, policy: 0, adopted: 1, handled: 6 });
  });

  it("charges a late digest once even when its drafts were handled while the card was in flight", async () => {
    rt.copilot.setFocusMute(30);
    const first = await incoming();
    const second = await incoming();
    let finish!: (id: string) => void;
    vi.mocked(rt.feishu.sendCard).mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    const flush = rt.copilot.flushLowUrgencyDigest();
    const duplicate = rt.copilot.flushLowUrgencyDigest();
    await rt.copilot.approveAndSendDraft(first.id);
    await rt.copilot.dismissDraft(second.id);
    expect(today()).toMatchObject({ deferred: 2, digestCards: 0, avoided: 2, handled: 2 });
    finish("om_late_digest");
    await Promise.all([flush, duplicate]);
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(today()).toMatchObject({ deferred: 2, digestCards: 1, avoided: 1, handled: 2, adopted: 1 });
  });

  it("credits only actual recovery of a filtered message and clears a later manual outcome on reactivation", async () => {
    vi.mocked(rt.ai.draftFeishuReply).mockResolvedValueOnce({ ...normal, shouldNotify: false });
    const draft = await incoming();
    expect(today()).toMatchObject({ filtered: 1, handled: 0, recovered: 0, eligible: 0 });
    rt.configManager.updateFromPatch({ feishuCopilot: { reactionRecallEnabled: true } });
    const reaction = vi.spyOn(rt.feishuUser, "batchQueryMessageReactions");
    const recall = async (reactionId: string) => {
      reaction.mockResolvedValue(new Map([[draft.feishuMessageId, [{
        operatorId: "me", operatorType: "user", reactionId, emojiType: "Typing", actionTimeMs: Date.now() + 1,
      }]]]));
      expect((await rt.copilot.scanUnreadMessages()).reactionRecalled).toBe(1);
      expect((await rt.copilot.scanUnreadMessages()).reactionRecalled).toBe(0);
    };
    await recall("first");
    await rt.copilot.setDraftResolution(draft.id, "manual");
    expect(today()).toMatchObject({ filtered: 1, recovered: 1, recoveryRate: 100, handled: 1 });
    await recall("second");
    expect(today()).toMatchObject({ filtered: 1, recovered: 1, handled: 0 });
    await rt.copilot.approveAndSendDraft(draft.id);
    expect(today()).toMatchObject({ adopted: 1, handled: 1 });
  });

  it("counts standalone and explicitly matched AI deliveries once, even when automatic resolution is off", async () => {
    const draft = await incoming();
    rt.configManager.updateFromPatch({ feishuCopilot: { autoResolveReplies: false } });
    const sync = async (rawText: string, linkedDraftId = draft.id, linkedChatId = "dm") => {
      const cmd = rt.storage.insertAiCommand({
        feishuMessageId: "cmd" + ++sequence, sourceChannel: "polling", chatId: "dm", chatName: "", chatType: "p2p",
        isBotDm: false, parentMessageId: "", linkedDraftId, linkedChatId,
        linkedChatName: "", linkedChatType: "p2p", linkedSenderName: "", rawText, instruction: "回复",
        engine: "codex_cli", commitMode: "confirm_before_commit", directCommitRequested: false,
        projectId: 0, projectName: "", projectRootPath: "", vcsType: "none", vcsBranch: "",
        status: "completed", summary: "完成", analysis: "", verification: "", commitMessage: "",
        suggestedChatReply: "", changedFiles: [], diffPreview: "", commitHash: "", pushed: false,
        replySent: false, cardMessageId: "", errorMessage: "", durationMs: 0,
      });
      return rt.aiCommands.notifyLinkedChat(cmd.id, undefined, { skipPatchCard: true });
    };
    const explicit = "/ai #" + draft.id + " 回复";
    vi.mocked(rt.feishuUser.sendChatMessageAsUser).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("web_fill_test").mockResolvedValueOnce("web_fill_test");
    await expect(sync(explicit)).rejects.toThrow("offline");
    await sync(explicit);
    await sync("/ai 回复", 0);
    await sync("/ai 回复");
    await sync(explicit, draft.id, "other");
    expect(today()).toMatchObject({ ai: 0, handled: 0 });
    await sync(explicit);
    await sync(explicit);
    expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("pending");
    expect(today()).toMatchObject({ ai: 1, handled: 1, saved: 1 });
    await rt.copilot.approveAndSendDraft(draft.id);
    await sync("/ai 回复", 0);
    expect(today()).toMatchObject({ ai: 2, handled: 1, adopted: 0, saved: 2 });

    rt.configManager.updateFromPatch({ feishuCopilot: { autoResolveReplies: true } });
    const next = await incoming();
    await sync("/ai #" + next.id + " 回复", next.id);
    expect(rt.storage.getCopilotDraft(next.id)?.resolution).toBe("task");
    await rt.copilot.setDraftResolution(next.id, "");
    expect(today()).toMatchObject({ ai: 3, handled: 2, saved: 3 });
  });
});
