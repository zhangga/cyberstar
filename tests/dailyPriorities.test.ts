import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { getCommitmentTiming } from "../src/shared/commitments.js";
import type { MemoryRecord } from "../src/shared/schemas.js";

describe("morning priorities", () => {
  let rt: CyberStarRuntime;
  const now = new Date(2026, 11, 17, 9, 45);
  beforeEach(() => {
    rt = new CyberStarRuntime({ dataDir: mkdtempSync(join(tmpdir(), "cs-day-")), loadEnv: false });
    rt.configManager.updateFromPatch({ memory: { morningBriefingEnabled: true, morningBriefingTime: "09:30" } });
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
    vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_brief");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rt.stop();
    rmSync(rt.dataDir, { force: true, recursive: true });
  });

  function task(title: string, dueText: string, sourceRef = "") {
    return rt.storage.insertMemory({
      category: "commitment", title, content: "private details", contactName: "同事", chatId: "", chatName: "",
      status: "open", sourceType: sourceRef ? "copilot_incoming" : "manual", sourceRef, dueText,
      importance: "normal", tags: [],
    });
  }
  function draft() {
    return rt.storage.insertCopilotDraft({
      feishuMessageId: "om_real", chatId: "oc_private", chatName: "private", chatType: "p2p",
      senderId: "ou_test", senderName: "同事", originalText: "private message", messageCreatedAt: now.toISOString(),
      urgency: "high", aiSummary: "private summary", aiReason: "", suggestedReply: "draft text",
      editedReply: "", cardMessageId: "", replyMessageId: "", status: "pending", errorMessage: "",
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    });
  }

  it("ranks all commitments before truncating, deduplicates linked drafts and excludes tomorrow", () => {
    const linked = draft();
    const oldest = task("交付校验结果", "2026-12-14", "incoming:" + linked.id + ":0");
    task("约定今天答复", "2026-12-17");
    for (let i = 0; i < 30; i++) task("明天再办" + i, "2026-12-18");
    const board = rt.storage.getWorkbench(true, now);
    expect(board.briefing).toMatchObject({ dateLabel: "2026-12-17", overdue: 1, today: 1, open: 32, tomorrow: 30 });
    expect(board.briefing.focus.map(item => item.title)).toEqual(["交付校验结果", "约定今天答复"]);
    expect(board.queue.filter(item => item.kind === "task")).toHaveLength(12);
    expect(board.queue[0]).toMatchObject({ id: oldest.id, dueBucket: "overdue" });
    expect(JSON.stringify(board)).not.toContain("private details");
    const briefing = rt.memory.buildMorningBriefing({ now });
    expect(briefing.priorities).toEqual(board.briefing);
    expect(briefing.openCommitments[0].id).toBe(oldest.id);
    expect(JSON.stringify(FeishuClient.buildMorningBriefingCard(briefing))).toContain("32 项待办");
    rt.memory.markCommitmentDone(oldest.id);
    expect(rt.storage.getWorkbench(true, now).briefing.overdue).toBe(0);
  });

  it("caps the list at three and keeps private conversations and command instructions off group cards", () => {
    draft();
    for (let i = 0; i < 4; i++) task("今天处理" + i, "2026-12-17");
    const briefing = rt.memory.buildMorningBriefing({ now });
    expect(briefing.priorities!.focus).toHaveLength(3);
    briefing.priorities!.focus[1] = { ...briefing.priorities!.focus[1], kind: "command", title: "local instruction" };
    const group = JSON.stringify(FeishuClient.buildMorningBriefingCard(briefing, { privateTarget: false }));
    const personal = JSON.stringify(FeishuClient.buildMorningBriefingCard(briefing, { privateTarget: true }));
    expect(group).not.toContain("private summary");
    expect(group).toContain("飞书回复 #");
    expect(personal).toContain("private summary");
    expect(personal + group).not.toMatch(/private message|draft text|local instruction/);
  });

  it("suppresses concurrent sends, skips stale mornings and retries a failed delivery", async () => {
    const run = () => rt.memory.maybeRunScheduledMorningBriefing({ now });
    expect(await rt.memory.maybeRunScheduledMorningBriefing({ now: new Date(2026, 11, 17, 12, 30) })).toBe(false);
    vi.mocked(rt.feishu.sendCard).mockRejectedValueOnce(new Error("offline"));
    await expect(run()).rejects.toThrow("offline");
    expect(await Promise.all([run(), run()])).toEqual([true, false]);
    expect(await run()).toBe(false);
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(2);
  });

  it("does not send if the user paused while loading the calendar", async () => {
    expect(await rt.memory.maybeRunScheduledMorningBriefing({ now, loadTodayEvents: async () => {
      rt.configManager.updateFromPatch({ memory: { morningBriefingEnabled: false } });
      return { connected: true, events: [] };
    } })).toBe(false);
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
  });

  it("will not send an ambiguous request or use a receiver changed during calendar lookup", async () => {
    const app = createApp(rt);
    const send = (body: unknown) => app.request("/api/memory/morning-briefing", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await send({})).status).toBe(400);
    const expectedTarget = { ...rt.configManager.config.feishu };
    vi.spyOn(rt.copilot, "loadUpcomingCalendarEventsSafe").mockImplementation(async () => {
      rt.configManager.updateFromPatch({feishu: { receiveId: "oc_changed", receiveIdType: "chat_id" }});
      return { events: [], connected: true };
    });
    expect((await send({ dryRun: false, expectedTarget })).status).toBe(409);
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
  });

  it("does not send twice when a scheduled delivery coincides with the manual send button", async () => {
    const deliveries = await Promise.all([
      rt.memory.maybeRunScheduledMorningBriefing({ now }),
      rt.memory.sendMorningBriefing({ now, dryRun: false }),
    ]);
    expect(deliveries[0]).toBe(true);
    expect(deliveries[1].ok).toBe(false);
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1);
  });

  it("anchors relative due dates and supports due filters before limiting results", async () => {
    const app = createApp(rt);
    const save = async (path: string, method: string, data: unknown) => {
      const res = await app.request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
      expect(res.status).toBe(200);
      return ((await res.json()) as {item: MemoryRecord}).item;
    };
    const entry = await save("/api/memory/items", "POST", { category: "commitment", title: "还原数据", dueText: "今天" });
    expect(entry.dueText).toMatch(/^\d{4}-\d\d-\d\d/);
    const revised = await save("/api/memory/items/" + entry.id, "PATCH", { dueText: "明天下午 3 点", expectedUpdatedAt: entry.updatedAt });
    expect(getCommitmentTiming(revised).bucket).toBe("tomorrow");
    expect(getCommitmentTiming(revised, new Date(Date.now() + 3*86400000)).bucket).toBe("overdue");
    task("未定事项", "");
    const response = await app.request("/api/memory/items?category=commitment&status=open&dueBucket=tomorrow&limit=1");
    expect(await response.json()).toMatchObject({ items: [{id: entry.id}] });
  });
});
