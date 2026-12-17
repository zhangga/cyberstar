import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heuristicExtractCommitment } from "../src/server/core/memory.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { compareCommitments, getCommitmentTiming, normalizeCommitmentDueText } from "../src/shared/commitments.js";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";

const created = new Date(2026, 11, 31, 23, 58);
const replied = new Date(2027, 0, 1, 0, 5);
const later = new Date(2027, 0, 2, 9);
const createdAt = created.toISOString();

describe("commitment calendar days", () => {
  it.each([
    ["今天下班前", "2026-12-31"], ["明天下午三点前", "2027-01-01"], ["明早 9:30", "2027-01-01"],
    ["后天", "2027-01-02"], ["大后天", "2027-01-03"], ["两天内", "2027-01-02"],
    ["周五", "2027-01-01"], ["周一", "2027-01-04"], ["本周一", "2026-12-28"],
    ["周日", "2027-01-03"], ["下周一", "2027-01-04"], ["下个星期五", "2027-01-08"],
    ["月底前", "2026-12-31"], ["下个月底", "2027-01-31"], ["1月2日", "2027-01-02"],
    ["2号前", "2027-01-02"], ["本月30日", "2026-12-30"], ["下个月10号", "2027-01-10"],
    ["2028年2月29日", "2028-02-29"], ["2026/12/30", "2026-12-30"], ["2027-02-29", null],
    ["待定", null], ["", null],
  ])("anchors %s to the local agreement day, even when edited", (dueText, date) => {
    const input = { dueText, createdAt, updatedAt: later.toISOString() };
    expect(getCommitmentTiming(input, later).date).toBe(date);
    const anchored = normalizeCommitmentDueText(dueText, created);
    expect(normalizeCommitmentDueText(anchored, later)).toBe(anchored);
    expect(getCommitmentTiming({ dueText: anchored, createdAt: later.toISOString() }, later).date).toBe(date);
  });

  it("changes the display bucket, keeping the original date and time", () => {
    const input = { dueText: "明天下午三点前", createdAt };
    expect(getCommitmentTiming(input, created)).toMatchObject({ bucket: "tomorrow", label: "明天 · 下午三点前" });
    expect(getCommitmentTiming(input, replied)).toMatchObject({ bucket: "today", label: "今天 · 下午三点前" });
    expect(getCommitmentTiming(input, later)).toEqual({
      bucket: "overdue", date: "2027-01-01", label: "逾期 1 天 · 下午三点前",
    });
    expect(getCommitmentTiming({ dueText: "明天（01/01，已顺延）", createdAt: "2026-03-01", updatedAt: createdAt }, later))
      .toMatchObject({ bucket: "overdue", date: "2027-01-01" });
  });
});

describe("commitments in real replies", () => {
  let rt: CyberStarRuntime;
  let draft: CopilotDraftRecord;
  let observed: CopilotDraftRecord;
  let sent: CopilotDraftRecord;
  beforeEach(() => {
    rt = new CyberStarRuntime({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-commitments-")), loadEnv: false,
    });
    vi.spyOn(rt.ai, "isReady").mockReturnValue(false);
    draft = rt.storage.insertCopilotDraft({
      feishuMessageId: "om_request", chatId: "chat", chatName: "同事", chatType: "p2p",
      senderId: "you", senderName: "同事", originalText: "今天能把压测报告发我吗？", messageCreatedAt: createdAt,
      urgency: "high", aiSummary: "", aiReason: "", suggestedReply: "我今天处理。", editedReply: "",
      cardMessageId: "", replyMessageId: "", status: "pending", errorMessage: "", createdAt, updatedAt: createdAt,
    });
    observed = { ...draft, status: "resolved", resolution: "reply", updatedAt: later.toISOString() };
    sent = { ...draft, status: "sent", editedReply: "我明天下午三点前发你。", replyMessageId: "om_sent", updatedAt: replied.toISOString() };
  });
  afterEach(async () => {
    await rt.stop();
    vi.restoreAllMocks();
    fs.rmSync(rt.dataDir, { recursive: true, force: true });
  });

  it("upgrades an earlier request with the actual promise and survives duplicate callbacks", async () => {
    const [request] = await rt.memory.onIncomingImportantDraft(draft);
    expect(request.dueText).toContain("2026-12-31");
    const result = await rt.memory.onReplySent(sent);
    expect(result.extractedMemories).toMatchObject([{
      id: request.id, sourceType: "copilot_sent", dueText: "2027-01-02（明天下午三点前）",
    }]);
    expect((await rt.memory.onReplySent(sent)).extractedMemories).toEqual([]);
    expect(await rt.memory.onIncomingImportantDraft(draft)).toEqual([]);
    expect(rt.storage.listMemories()).toHaveLength(1);
  });

  it("extracts only what was actually said in Feishu, at the time it was said", async () => {
    vi.mocked(rt.ai.isReady).mockReturnValue(true);
    const ai = vi.spyOn(rt.ai, "extractMemoriesFromConversation").mockResolvedValue([]);
    const reply = "好的。明早 9 点半前把 v1.2 报告发您。";
    const rows = await rt.memory.onObservedReply(observed, reply, replied);
    expect(rows).toHaveLength(1);
    expect(getCommitmentTiming(rows[0], later)).toMatchObject({ bucket: "today", date: "2027-01-02" });
    expect(rows[0].content).toContain("v1.2 报告");
    expect(rows[0].content).not.toContain(draft.suggestedReply);
    expect(await rt.memory.onObservedReply(observed, reply, replied)).toEqual([]);
    expect(rt.storage.listReplySamples()).toEqual([]);
    expect(ai).not.toHaveBeenCalled();
  });

  it("rejects pending, simulated, manual, stale, disabled or unconfirmed replies", async () => {
    expect((await rt.memory.onReplySent(draft)).learnedSample).toBe(false);
    expect(await rt.memory.onObservedReply(draft, sent.editedReply, replied)).toEqual([]);
    expect(await rt.memory.onObservedReply({ ...observed, resolution: "manual" }, sent.editedReply, replied)).toEqual([]);
    expect(await rt.memory.onObservedReply({ ...observed, feishuMessageId: "sim_fake" }, sent.editedReply, replied)).toEqual([]);
    expect(await rt.memory.onObservedReply(observed, sent.editedReply, created)).toEqual([]);
    rt.configManager.updateFromPatch({ memory: { autoExtractCommitments: false } });
    expect(await rt.memory.onObservedReply(observed, sent.editedReply, replied)).toEqual([]);
    expect(rt.storage.listMemories()).toEqual([]);
    expect(rt.storage.listReplySamples()).toEqual([]);
  });

  it("ignores questions, third-party requests, uncertainty and completed actions even if AI mislabels them", async () => {
    vi.mocked(rt.ai.isReady).mockReturnValue(true);
    vi.spyOn(rt.ai, "extractMemoriesFromConversation").mockResolvedValue([{
      category: "commitment", title: "发报告", dueText: "今天", content: "", tags: [], importance: "high",
    }]);
    const questions = ["明天能发我吗？", "你明天帮我看下", "明天你发我", "明天发我", "我已经提交了。", "收到", "可能明天修复。", "我明天不提交。"];
    for (const text of questions) {
      expect(await rt.memory.onObservedReply(observed, text, replied)).toEqual([]);
      expect((await rt.memory.onReplySent({ ...sent, editedReply: text })).extractedMemories).toEqual([]);
    }
    expect(heuristicExtractCommitment({ direction: "incoming", originalText: "上线了吗？", contactName: "同事" })).toBeNull();
    expect(await rt.memory.onIncomingImportantDraft({ ...draft, originalText: "上线了吗？" })).toEqual([]);
    expect(rt.storage.listMemories()).toEqual([]);
  });

  it("prefers the deadline of the actual reply to an AI estimate based on the request", async () => {
    const [request] = await rt.memory.onIncomingImportantDraft(draft);
    vi.mocked(rt.ai.isReady).mockReturnValue(true);
    vi.spyOn(rt.ai, "extractMemoriesFromConversation").mockResolvedValue([{
      category: "commitment", title: "发报告", dueText: "今天", content: "", tags: [], importance: "high",
    }]);
    const result = await rt.memory.onReplySent({ ...sent, editedReply: "我明天给你发报告。" });
    expect(result.extractedMemories).toMatchObject([{ id: request.id, dueText: "2027-01-02（明天）" }]);
  });

  it("keeps the promise when late AI results from the incoming request arrive after it", async () => {
    vi.mocked(rt.ai.isReady).mockReturnValue(true);
    vi.spyOn(rt.ai, "extractMemoriesFromConversation").mockResolvedValue([{
      category: "commitment", title: "发报告", dueText: "今天", content: "", tags: [], importance: "high",
    }]);
    const pending = rt.memory.onIncomingImportantDraft(draft);
    const [agreement] = await rt.memory.onObservedReply(observed, sent.editedReply, replied);
    expect(await pending).toEqual([]);
    expect(rt.storage.listMemories()).toEqual([agreement]);
  });

  it("protects manual edits and never reopens a closed commitment through stale card actions", async () => {
    const [request] = await rt.memory.onIncomingImportantDraft(draft);
    const snoozed = rt.memory.snoozeCommitmentToTomorrow(request.id, created)!;
    expect(getCommitmentTiming(snoozed, later)).toMatchObject({ date: "2027-01-01", bucket: "overdue" });
    expect((await rt.memory.onReplySent(sent)).extractedMemories).toEqual([]);
    expect(rt.storage.getMemory(request.id)).toEqual(snoozed);
    expect(rt.memory.markCommitmentDone(request.id)?.status).toBe("done");
    expect(rt.memory.snoozeCommitmentToTomorrow(request.id, later)).toBeNull();
    expect(rt.storage.getMemory(request.id)?.status).toBe("done");
    rt.storage.updateMemory(request.id, { status: "archived" });
    expect(rt.memory.markCommitmentDone(request.id)).toBeNull();
    expect(rt.memory.snoozeCommitmentToTomorrow(request.id)).toBeNull();
    expect(rt.storage.getMemory(request.id)?.status).toBe("archived");
  });

  it("orders overdue commitments before today's, then future and unscheduled items", async () => {
    const [row] = await rt.memory.onIncomingImportantDraft(draft);
    const rows = [
      { ...row, id: 1, dueText: "" }, { ...row, id: 2, dueText: "2027-01-05" },
      { ...row, id: 3, dueText: "2027-01-02" }, { ...row, id: 4, dueText: "2027-01-02", importance: "high" as const },
      { ...row, id: 5, dueText: "2027-01-01" }, { ...row, id: 6, dueText: "2027-01-03" },
    ];
    expect(rows.sort((a, b) => compareCommitments(a, b, later)).map(r => r.id)).toEqual([5, 4, 3, 6, 2, 1]);
  });
});
