import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetReplyHabit, getReplyHabits, recordReplyHabit, replyHabitPrompt,
  resetReplyHabits, setHabitGroupExempt, shouldDigestByHabit,
} from "../src/server/core/replyHabits.js";
import { Storage } from "../src/server/storage.js";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";

const now = Date.parse("2026-12-17T10:00:00+08:00");
const day = 86_400_000;
const group = {
  chatId: "oc_tech", chatType: "group", urgency: "normal", addressed: false, forceMention: false,
} as const;
function draft(id: number, patch: Partial<CopilotDraftRecord> = {}): CopilotDraftRecord {
  const iso = new Date(now).toISOString();
  return {
    ...group, id, chatName: "研发群", feishuMessageId: "om_source_" + id,
    senderId: "ou_name", senderName: "private-sender", originalText: "private-incoming",
    aiReason: "普通消息", aiSummary: "private-summary", suggestedReply: "private-suggestion",
    suggestedReaction: "", reactionSent: "", editedReply: "", replyMessageId: "", cardMessageId: "om_card",
    status: "dismissed", digestState: "none", errorMessage: "", createdAt: iso, messageCreatedAt: iso, updatedAt: iso,
    ...patch,
  };
}

describe("local reply habits", () => {
  let store: Storage;
  beforeEach(() => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    store = new Storage(":memory:");
  });
  afterEach(() => {
    store.close();
    vi.useRealTimers();
  });

  it("learns explainable style from confirmed text, distinguishing edits and reactions without storing content", () => {
    const write = vi.spyOn(store, "setKv");
    for (let i = 1; i <= 4; i++) {
      const sent = draft(i, {
        status: "sent", replyMessageId: "om_accepted_" + i, editedReply: "谢谢 🌟\n[自定义]",
        suggestedReply: i === 4 ? "谢谢 🌟" : "private-suggestion",
      });
      recordReplyHabit(store, sent, "send", { aiTag: "[自定义]" });
      recordReplyHabit(store, sent, "send", { aiTag: "[自定义]" });
    }
    recordReplyHabit(store, draft(5, {
      status: "sent", reactionSent: "OK", replyMessageId: "reaction_OK_1",
    }), "reaction");
    expect(getReplyHabits(store, true)).toMatchObject({ total: 5, sent: 4, edited: 3, reactions: 1, styleSamples: 3 });
    expect(replyHabitPrompt(getReplyHabits(store, true))).toBe("");
    recordReplyHabit(store, draft(7, { status: "resolved", resolution: "reply" }), "reply", { text: "谢谢 🌟" });
    recordReplyHabit(store, draft(6, {
      status: "resolved", resolution: "reply", chatType: "p2p", chatName: "private-name",
    }), "reply", { text: "private-text" });
    const view = getReplyHabits(store, true);
    expect(view).toMatchObject({ total: 7, replied: 2, edited: 3, styleSamples: 5 });
    expect(replyHabitPrompt(view)).toContain("3 次把草稿缩短");
    expect(replyHabitPrompt(view)).toContain("4 条使用了表情");
    expect(JSON.stringify(write.mock.calls)).not.toMatch(/private-|🌟|自定义|ou_name|om_source/);
    expect(replyHabitPrompt(getReplyHabits(store, false))).toBe("");
    forgetReplyHabit(store, 6);
    expect(getReplyHabits(store, true)).toMatchObject({ styleSamples: 4, replied: 1, preferences: [] });
  });

  it("requires five decisions and an 80% dismissal rate in the same group, and protects direct questions", () => {
    for (let i = 1; i <= 4; i++) recordReplyHabit(store, draft(i), "dismiss");
    for (const [idx, patch] of [
      { chatType: "p2p" }, { chatId: "oc_other" }, { addressed: true }, { addressed: undefined },
      { urgency: "high" },
    ].entries()) recordReplyHabit(store, draft(idx + 10, patch as Partial<CopilotDraftRecord>), "dismiss");
    expect(shouldDigestByHabit(getReplyHabits(store, true), group)).toBe(false);
    recordReplyHabit(store, draft(5, { status: "resolved", resolution: "reply" }), "reply", { text: "好的" });
    const view = getReplyHabits(store, true);
    expect(view.groups[0]).toMatchObject({ chatId: "oc_tech", total: 5, dismissed: 4, digest: true });
    expect(shouldDigestByHabit(view, group)).toBe(true);
    expect(shouldDigestByHabit(getReplyHabits(store, false), group)).toBe(false);
    expect(shouldDigestByHabit(view, { ...group, chatType: "p2p" })).toBe(false);
    expect(shouldDigestByHabit(view, { ...group, chatId: "oc_other" })).toBe(false);
    expect(shouldDigestByHabit(view, { ...group, addressed: true })).toBe(false);
    expect(shouldDigestByHabit(view, { ...group, forceMention: true })).toBe(false);
    expect(shouldDigestByHabit(view, { ...group, urgency: "high" })).toBe(false);
    recordReplyHabit(store, draft(6, { status: "sent", reactionSent: "Get", replyMessageId: "reaction_Get_3" }), "reaction");
    expect(shouldDigestByHabit(getReplyHabits(store, true), group)).toBe(false);
  });

  it("never infers feedback from old drafts, simulations, bulk ignores, errors, manual closure or browser fill", () => {
    store.insertCopilotDraft(draft(1));
    recordReplyHabit(store, draft(2, { feishuMessageId: "sim_1" }), "dismiss");
    recordReplyHabit(store, draft(3, { status: "resolved", resolution: "manual" }), "reply", { text: "好的" });
    recordReplyHabit(store, draft(4, { status: "sent", replyMessageId: "web_fill_selector_1" }), "send");
    recordReplyHabit(store, draft(5, { status: "failed", replyMessageId: "om_failure" }), "send");
    recordReplyHabit(store, draft(6, { aiReason: "AI 判定无需回复：公告" }), "dismiss");
    recordReplyHabit(store, draft(7, { digestState: "sent" }), "dismiss");
    recordReplyHabit(store, draft(8, { status: "resolved", resolution: "reply" }), "reply", { text: "/ai 分析" });
    expect(getReplyHabits(store, true)).toMatchObject({ total: 0, groups: [], preferences: [] });
  });

  it("can exempt one group, keeps the opt-out through reset and never replays older feedback", () => {
    for (let i = 1; i <= 5; i++) recordReplyHabit(store, draft(i), "dismiss");
    setHabitGroupExempt(store, group.chatId, true);
    recordReplyHabit(store, draft(6), "dismiss");
    recordReplyHabit(store, draft(7, { chatId: "oc_other" }), "dismiss");
    expect(getReplyHabits(store, true)).toMatchObject({
      total: 6, groups: [{ exempt: true, digest: false, total: 5 }, { exempt: false, total: 1 }],
    });
    vi.setSystemTime(now + 1000);
    resetReplyHabits(store);
    recordReplyHabit(store, draft(8), "dismiss");
    expect(getReplyHabits(store, true)).toMatchObject({ total: 0, groups: [{ exempt: true, total: 0 }] });
    setHabitGroupExempt(store, group.chatId, false);
    recordReplyHabit(store, draft(9, { status: "resolved", resolution: "reply" }), "reply", { text: "好的", at: now });
    expect(getReplyHabits(store, true)).toMatchObject({ total: 0, groups: [] });
    recordReplyHabit(store, draft(10), "dismiss");
    expect(getReplyHabits(store, true).total).toBe(1);
  });

  it("expires old behavior, prevents duplicate weighting and replaces a recalled dismissal", () => {
    recordReplyHabit(store, draft(1), "dismiss", { at: now - 29 * day });
    recordReplyHabit(store, draft(1), "dismiss");
    recordReplyHabit(store, draft(2), "dismiss");
    recordReplyHabit(store, draft(2, { status: "sent", replyMessageId: "om_2", editedReply: "好" }), "send");
    expect(getReplyHabits(store, true)).toMatchObject({ total: 2, sent: 1, dismissed: 1 });
    vi.setSystemTime(now + day);
    expect(getReplyHabits(store, true)).toMatchObject({ total: 1, sent: 1, dismissed: 0 });
    vi.setSystemTime(now + 30 * day);
    expect(getReplyHabits(store, true)).toMatchObject({ total: 0, groups: [] });
  });
});
