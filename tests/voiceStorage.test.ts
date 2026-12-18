import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReplySampleRecord } from "../src/shared/schemas.js";
import { Storage } from "../src/server/storage.js";

describe("conversation-specific voice samples", () => {
  let storage: Storage;
  beforeEach(() => { storage = new Storage(":memory:"); });
  afterEach(() => { storage.close(); });

  function add(finalReply: string, overrides: Partial<ReplySampleRecord> = {}) {
    return storage.insertReplySample({
      chatId: "a", chatName: "同名", chatType: "p2p", contactName: "同名",
      incomingText: "有进展么", finalReply, draftId: 0, aiDraft: "", wasEdited: false,
      ...overrides,
    });
  }

  it("never fills a short sample list with another contact's replies or resolves an ambiguous name", () => {
    add("私聊回复");
    add("群里回复", { chatId: "g", chatType: "group" });
    const byName = { contactName: "同名", chatType: "p2p" } as const;
    expect(storage.findReplySamplesForContext({ ...byName, chatId: "new" })).toEqual([]);
    expect(storage.findReplySamplesForContext(byName).map(s => s.finalReply)).toEqual(["私聊回复"]);
    expect(storage.listReplySamplesForChat({ contactName: "同名" })).toEqual([]);
    add("另一个人的回复", { chatId: "b" });
    expect(storage.findReplySamplesForContext(byName)).toEqual([]);
    expect(storage.listReplySamplesForChat({ chatId: "a" }).map(s => s.finalReply)).toEqual(["私聊回复"]);
    expect(storage.findReplySamplesForContext({ chatType: "p2p" })).toEqual([]);
  });

  it("keeps names from overriding known profile identities and manual tone settings", () => {
    storage.upsertContactProfile({ chatId: "a", openId: "oa", contactName: "同名", tonePreference: "非常正式" });
    storage.upsertContactProfile({ chatId: "b", openId: "ob", contactName: "同名", notes: "同事" });
    expect(storage.findContactProfile({ chatId: "a", contactName: "同名" })?.notes).toBe("");
    expect(storage.findContactProfile({ chatId: "b", contactName: "同名" })?.tonePreference).toBe("");
    expect(storage.findContactProfile({ chatId: "c", contactName: "同名" })).toBeNull();
    expect(storage.findSpeakerProfile({ senderId: "oc", senderName: "同名" })).toBeNull();
  });

  it("filters AI, superficial edits, legacy copies and command noise while retaining manual changes", () => {
    add("我看过了", { draftId: 1, aiDraft: "我看过了" });
    add("我看过了。", { sourceMessageId: "old_import" });
    add("收到 ！", { draftId: 2, aiDraft: "收到。", wasEdited: true });
    add("人工补充细节", { draftId: 3, aiDraft: "好的", wasEdited: true });
    add("自己的说法 [AI 生成]");
    add("/AI 发消息");
    add("/助手\n发消息");
    add("已处理");
    add("已处理。");
    const opts = { chatId: "a", commandPrefix: "/助手" };
    expect(storage.listReplySamplesForChat(opts).map(s => s.finalReply)).toEqual(["已处理。", "人工补充细节"]);
    expect(storage.findReplySamplesForContext(opts)).toEqual(storage.listReplySamplesForChat(opts));
    expect(storage.listReplySamples()).toHaveLength(9);
  });

  it("matches actual IDs and web send / fill text, including custom tags, without matching other chats", () => {
    const now = new Date().toISOString();
    const draft = {
      feishuMessageId: "original", chatId: "a", chatName: "", chatType: "p2p",
      senderId: "person", senderName: "同名", originalText: "在吗", messageCreatedAt: now,
      urgency: "normal", aiSummary: "", aiReason: "", cardMessageId: "", errorMessage: "",
      suggestedReply: "我在的", editedReply: "正在处理\n[自动生成]", replyMessageId: "reply",
      status: "sent", createdAt: now, updatedAt: now,
    } as const;
    storage.insertCopilotDraft(draft);
    storage.insertCopilotDraft({
      ...draft, feishuMessageId: "filled", status: "pending", replyMessageId: "web_fill_click_1",
      suggestedReply: "已经填入", editedReply: "",
    });
    storage.insertCopilotDraft({
      ...draft, feishuMessageId: "reaction", replyMessageId: "reaction_OK_1",
      suggestedReply: "仅点了表情", reactionSent: "OK",
    });
    const match = storage.copilotReplyMatcher("a", "[自动生成]");
    expect(match("reply", "未读原文")).toBe(true);
    expect(match("new", "我在的！")).toBe(true);
    expect(match("new", "我在的！", Date.parse(now) - 60_000)).toBe(false);
    expect(match("new", "正在 处理")).toBe(true);
    expect(match("new", "已经填入")).toBe(true);
    expect(match("new", "仅点了表情")).toBe(false);
    expect(match("new", "我不在的")).toBe(false);
    expect(storage.copilotReplyMatcher("b")("reply", "我在的")).toBe(false);
  });

  it("uses actual message time for the 60 latest samples and prefers reply pairs for drafting", () => {
    for (let i = 1; i <= 65; i++) {
      add("主动发言" + i, { incomingText: "", createdAt: new Date(i * 1000).toISOString() });
    }
    add("较早的回复", { createdAt: new Date(9000).toISOString() });
    const rows = storage.listReplySamplesForChat({ chatId: "a", limit: 60 });
    expect(rows).toHaveLength(60);
    expect(rows[0].finalReply).toBe("主动发言65");
    expect(storage.findReplySamplesForContext({ chatId: "a" }).map(s => s.finalReply))
      .toEqual(["较早的回复", "主动发言65", "主动发言64"]);
  });

  it("does not re-import a deleted message on the next scan", () => {
    const sample = add("不再使用", { sourceMessageId: "deleted" });
    expect(storage.deleteReplySample(sample.id)).toBe(true);
    expect(storage.deleteReplySample(sample.id)).toBe(false);
    expect(storage.listReplySamples()).toEqual([]);
    expect(storage.hasReplySampleBySourceMessageId("deleted")).toBe(true);
    expect(storage.hasReplySampleBySourceMessageId("different")).toBe(false);
  });
});
