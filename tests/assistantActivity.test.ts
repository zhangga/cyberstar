import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { getCardCommitmentIds } from "../src/server/core/feishu.js";

function stamp(day: number, hour = 12, minutes = 0) {
  return new Date(2026, 11, day, hour, minutes);
}

describe("daily value statistics", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;
  const today = () => rt.storage.activity.report().today;
  const start = () => {
    vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_daily");
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
    app = createApp(rt);
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(stamp(1));
    rt = new CyberStarRuntime({ dataDir: mkdtempSync(join(tmpdir(), "cs-value-")), loadEnv: false });
    start();
  });
  afterEach(async () => {
    await rt.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(rt.dataDir, { recursive: true, force: true });
  });
  const message = (id: number) => ({ id, chatId: "oc_secret", feishuMessageId: "om_" + id } as CopilotDraftRecord);
  const task = (title = "事项", dueText = "今天", automatic = false) => rt.storage.insertMemory({
    category: "commitment", status: "open", importance: "normal", title, content: "不应出现在报告中",
    dueText, tags: [], chatName: "", chatId: "", contactName: "private contact",
    sourceType: automatic ? "copilot_sent" : "manual", sourceRef: automatic ? "sent:12:0" : "",
  });

  it("keeps partial periods distinct from zero, never averages percentages and survives restart", async () => {
    let log = rt.storage.activity;
    expect(log.report().week.days.map(d => d.tracked)).toEqual([false,false,false,false,false,false,true]);
    expect(today()).toMatchObject({ saved: 0, adoptionRate: null, compressionRate: null, onTimeRate: null });
    log.decided(message(1), "immediate");
    log.outcome(1, "adopted");
    log.outcome(1, "ai");
    vi.setSystemTime(stamp(31));
    log.decided(message(2), "immediate");
    log.outcome(2, "edited");
    vi.setSystemTime(stamp(32));
    for (let i = 3; i <= 5; i++) {
      log.decided(message(i), "immediate");
      log.outcome(i, "dismissed");
    }
    const dir = rt.dataDir;
    await rt.stop();
    rt = new CyberStarRuntime({dataDir: dir, loadEnv: false});
    start();
    log = rt.storage.activity;
    const report = log.report();
    expect(report.startedOn).toBe("2026-12-01");
    expect(report.today.date).toBe("2027-01-01");
    expect(report.month.days).toHaveLength(30);
    expect(report.month.days[0].date).toBe("2026-12-03");
    expect(report.week.total).toMatchObject({ handled: 4, adoptionRate: 25, saved: .5, ai: 0 });
    expect(report.month.total).toEqual(report.week.total);
    expect(report.today.adoptionRate).toBe(0);
  });

  it("counts 100 eligible messages, 20 individual cards and four batches as 76 fewer interruptions", () => {
    const log = rt.storage.activity;
    for (let id = 1; id <= 100; id++) {
      log.decided(message(id), id <= 20 ? "immediate" : "policy");
      if (id <= 20) log.pushed(id);
    }
    expect(today()).toMatchObject({ eligible: 20, deferred: 0 });
    for (let i = 0; i < 4; i++) {
      const ids = Array.from({length: 20}, (_, j) => 21 + 20 * i + j);
      log.digest(ids);
      log.digest(ids);
    }
    expect(today()).toMatchObject({ eligible: 100, immediate: 20, deferred: 80, avoided: 76, compressionRate: 76, digestCards: 4 });
  });

  it("settles a cross-midnight batch only on delivery, drops an unbilled recall and handles a slow card", () => {
    const log = rt.storage.activity;
    for (const id of [1,2,3]) log.decided(message(id), "low");
    log.decided(message(3), "recall");
    log.pushed(3);
    log.outcome(3, "manual");
    log.outcome(1, "adopted");
    expect(today()).toMatchObject({ avoided: 1, eligible: 1 });
    vi.setSystemTime(stamp(2));
    log.digest([1,2]);
    const report = log.report();
    expect(report.week.days.at(-2)?.avoided).toBe(0);
    expect(report.today).toMatchObject({ avoided: 1, handled: 0, low: 2, digestCards: 1 });
    expect(report.week.total).toMatchObject({ eligible: 2, handled: 2, saved: 1, compressionRate: 50 });
  });

  it("attributes a recall of another message in the same batch to the original filtered day", () => {
    const log = rt.storage.activity;
    log.decided(message(1), "filtered");
    rt.storage.markCopilotMessagesSeen(["om_2", "om_1"], 1);
    vi.setSystemTime(stamp(2));
    log.decided(message(2), "recall");
    log.decided(message(1), "recall");
    expect(log.report().week.days.at(-2)).toMatchObject({filtered:1,recovered:1,recoveryRate:100});
    expect(today()).toMatchObject({filtered:0,recovered:0,recoveryRate:null});
  });

  it("tracks actual reminders, explicit feedback, overdue recovery and undo separately", async () => {
    const item = task("结果", "今天", true);
    expect(today()).toMatchObject({ captured: 1, due: 1, onTime: 0 });
    await rt.memory.sendDailyRecap({dryRun:true});
    rt.memory.markCommitmentDone(item.id);
    expect(today()).toMatchObject({ afterReminder: 0, onTime: 1 });
    const reopened = rt.storage.updateMemory(item.id, {status:"open"})!;
    expect(today().onTime).toBe(0);
    const post = (rev:string) => app.request("/api/memory/items/" + item.id + "/helped", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({expectedUpdatedAt:rev}),
    });
    expect((await post(item.updatedAt)).status).toBe(409);
    expect((await post(reopened.updatedAt)).status).toBe(200);
    expect((await post(reopened.updatedAt)).status).toBe(200);
    expect(today()).toMatchObject({ helped: 1, afterReminder: 0 });
    expect(rt.storage.getMemory(item.id)).toEqual(reopened);
    await rt.memory.sendMorningBriefing();
    vi.setSystemTime(stamp(2, 11));
    rt.memory.markCommitmentDone(item.id);
    expect(today()).toMatchObject({ afterReminder: 1, rescued: 1, helped: 0 });
    expect(rt.storage.activity.report().week.total).toMatchObject({due: 1, onTimeRate: 0, helped: 1});
    rt.storage.updateMemory(item.id, {status:"open"});
    expect(today()).toMatchObject({ afterReminder: 0, rescued: 0 });
    vi.setSystemTime(stamp(2, 12, 1));
    rt.memory.markCommitmentDone(item.id);
    expect(today().afterReminder).toBe(0);
  });

  it("moves a revised deadline, counts early completions on the due date, excludes deleted commitments", () => {
    const item = task();
    rt.memory.snoozeCommitmentToTomorrow(item.id);
    rt.memory.markCommitmentDone(item.id);
    const removed = task();
    rt.storage.deleteMemory(removed.id);
    expect(today()).toMatchObject({ due: 0, onTimeRate: null });
    vi.setSystemTime(stamp(2));
    expect(today()).toMatchObject({ due: 1, onTime: 1, onTimeRate: 100 });
  });

  it("imports deadlines without claiming historical assistant actions or losing samples on cleanup", () => {
    const stored = {
      category: "commitment" as const, sourceType: "copilot_sent" as const,
      title: "报告", dueText: "2026-12-01", status: "open" as const, createdAt: stamp(-5).toISOString(),
    };
    rt.storage.importMemoryBackupData({memories: [stored]});
    expect(today()).toMatchObject({ due: 1, captured: 0, onTimeRate: 0, afterReminder: 0 });
    rt.storage.importMemoryBackupData({ memories: [stored], contactProfiles: [], replySamples: [] }, "replace");
    expect(today()).toMatchObject({ due: 1, captured: 0 });
    const [item] = rt.storage.openCommitments();
    rt.storage.activity.helped(item.id);
    rt.memory.markCommitmentDone(item.id);
    vi.setSystemTime(stamp(39));
    rt.storage.activity.prune();
    expect(rt.storage.activity.helpedIds([item.id])).toEqual([item.id]);
    expect(rt.storage.activity.report().month.total).toMatchObject({ due: 0, helped: 0, saved: 0 });
  });

  it("does not issue a delivery for an invalid, preview-only or changed-recipient request", async () => {
    const post = (body: object) => app.request("/api/memory/recap/send", {
      method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify(body),
    });
    expect((await post({})).status).toBe(400);
    expect((await post({ dryRun: true })).status).toBe(200);
    expect((await post({ dryRun: false, expectedTarget: {receiveId:"another"} })).status).toBe(409);
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
  });

  it("only attributes displayed commitments and only after confirmed sends", async () => {
    const items = Array.from({length: 15}, (_,i) => task("plan"+i));
    vi.mocked(rt.feishu.sendCard).mockRejectedValueOnce(new Error("offline"));
    await expect(rt.memory.sendDailyRecap()).rejects.toThrow("offline");
    rt.memory.markCommitmentDone(items[0].id);
    expect(today().afterReminder).toBe(0);
    const { recap } = await rt.memory.sendDailyRecap();
    expect(recap.totalOpenCommitments).toBe(14);
    const ids = getCardCommitmentIds(recap);
    expect(ids).toHaveLength(10);
    for (const t of items) rt.memory.markCommitmentDone(t.id);
    expect(today().afterReminder).toBe(10);
  });

  it("shares one anonymous report across dashboards, recap and interactive callbacks", async () => {
    const item = task("secret task", "今天", true);
    rt.configManager.updateFromPatch({feishu: {receiveId:"me", receiveIdType:"open_id"}});
    const action = (kind: string, days: string, user = "me") => rt.copilot.handleCardAction({
      operator: { open_id: user }, context: {open_message_id: "om_daily"},
      action: { value: {action:kind, days, memoryId:item.id, cardKind:"recap",expectedUpdatedAt:item.updatedAt} },
    });
    const board = await (await app.request("/api/workbench")).json() as {valueReport:unknown};
    const report = await (await app.request("/api/memory/value-report")).json();
    expect(board.valueReport).toEqual(report);
    expect(JSON.stringify(report)).not.toMatch(/secret|private contact|不应出现在报告中/);
    expect((await rt.memory.sendDailyRecap({dryRun:true})).recap.valueReport).toEqual(report);
    expect((await action("value_trend","7","other")).card).toBeUndefined();
    expect((await action("value_trend","5")).card).toBeUndefined();
    const switched = await action("value_trend","30");
    expect(JSON.stringify(switched.card)).toContain("近 30 天");
    expect(rt.feishu.sendCard).not.toHaveBeenCalled();
    await action("memory_helped","7","other");
    expect(today().helped).toBe(0);
    const feedback = await action("memory_helped","7");
    expect(JSON.stringify(feedback.card)).toContain("近 7 天");
    expect(today().helped).toBe(1);
    expect(rt.storage.getMemory(item.id)?.status).toBe("open");
    await action("memory_mark_done","7");
    expect(today().afterReminder).toBe(0);
  });

  it("runs the recap once per day even with no morning schedule and a simultaneous second tick", async () => {
    rt.configManager.updateFromPatch({memory:{dailyRecapEnabled:true, dailyRecapTime:"12:00", morningBriefingEnabled:false}});
    const run = () => rt.memory.maybeRunScheduledDailyRecap();
    expect(await Promise.all([run(),run()])).toEqual([true,false]);
    expect(await run()).toBe(false);
    expect(rt.feishu.sendCard).toHaveBeenCalledTimes(1);
  });
});
