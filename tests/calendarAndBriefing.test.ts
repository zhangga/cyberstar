import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDayFreeBusy,
  detectSchedulingIntent,
  formatBriefingEventLines,
  formatCalendarPromptBlock,
} from "../src/server/core/calendarHelper.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import type { FeishuCalendarEventItem } from "../src/shared/schemas.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-cal-brief-"));
  tmpDirs.push(dir);
  return dir;
}

function makeLocalTime(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Calendar Helper & Scheduling Intent", () => {
  it("detects scheduling intent accurately while ignoring casual time mentions", () => {
    const q1 = detectSchedulingIntent("下午 3 点有空一起过一下版本评审吗？");
    expect(q1.needed).toBe(true);
    expect(q1.lookaheadDays).toBeGreaterThanOrEqual(2);

    const q2 = detectSchedulingIntent("下周咱们约个会同步一下排期");
    expect(q2.needed).toBe(true);
    expect(q2.lookaheadDays).toBe(7);

    const q3 = detectSchedulingIntent("Can we schedule a 1on1 tomorrow?");
    expect(q3.needed).toBe(true);
    expect(q3.lookaheadDays).toBeGreaterThanOrEqual(3);

    const casual1 = detectSchedulingIntent("今天天气真不错，刚吃完午饭");
    expect(casual1.needed).toBe(false);

    const casual2 = detectSchedulingIntent("收到，感谢帮忙排查线上日志");
    expect(casual2.needed).toBe(false);
  });

  it("merges overlapping busy slots, skips cancelled events, and clips today's free slots to now", () => {
    const now = new Date(2026, 4, 15, 11, 12, 0, 0); // 2026-05-15 11:12 (rounds up to 11:20)
    const events: FeishuCalendarEventItem[] = [
      {
        eventId: "ev_allday",
        summary: "公司团建日",
        startMs: makeLocalTime(2026, 5, 15, 0, 0),
        endMs: makeLocalTime(2026, 5, 16, 0, 0),
        isAllDay: true,
        location: "",
        status: "confirmed",
      },
      {
        eventId: "ev_1",
        summary: "产品评审",
        startMs: makeLocalTime(2026, 5, 15, 10, 0),
        endMs: makeLocalTime(2026, 5, 15, 11, 0),
        isAllDay: false,
        location: "",
        status: "confirmed",
      },
      {
        eventId: "ev_2",
        summary: "架构对齐",
        startMs: makeLocalTime(2026, 5, 15, 14, 0),
        endMs: makeLocalTime(2026, 5, 15, 15, 0),
        isAllDay: false,
        location: "",
        status: "confirmed",
      },
      {
        eventId: "ev_3",
        summary: "重叠测试评审",
        startMs: makeLocalTime(2026, 5, 15, 14, 30),
        endMs: makeLocalTime(2026, 5, 15, 16, 0),
        isAllDay: false,
        location: "",
        status: "confirmed",
      },
      {
        eventId: "ev_cancelled",
        summary: "已取消会议",
        startMs: makeLocalTime(2026, 5, 15, 16, 30),
        endMs: makeLocalTime(2026, 5, 15, 18, 0),
        isAllDay: false,
        location: "",
        status: "cancelled",
      },
    ];

    const today = computeDayFreeBusy(events, now, {
      now,
      workStart: "09:30",
      workEnd: "19:00",
    });
    expect(today.relativeLabel).toBe("今日");
    expect(today.allDay).toEqual(["公司团建日"]);
    expect(today.busy).toHaveLength(3);
    // Past 09:30-10:00 must NOT be proposed; free starts at rounded 11:20 -> 14:00, then 16:00 -> 19:00
    expect(today.free).toEqual([
      { start: "11:20", end: "14:00" },
      { start: "16:00", end: "19:00" },
    ]);

    const block = formatCalendarPromptBlock(events, {
      now,
      lookaheadDays: 2,
      workStart: "09:30",
      workEnd: "19:00",
    });
    expect(block).toContain("公司团建日");
    expect(block).toContain("14:00-15:00 架构对齐");
    expect(block).toContain("11:20-14:00");
    expect(block).toContain("16:00-19:00");
    expect(block).not.toContain("已取消会议");

    const briefingLines = formatBriefingEventLines(events, now);
    expect(briefingLines.some((l) => l.includes("全天") && l.includes("公司团建日"))).toBe(true);
    expect(briefingLines.some((l) => l.includes("14:00–15:00") && l.includes("架构对齐"))).toBe(
      true,
    );
  });
});

describe("Calendar-Aware Drafting, Morning Briefing, and Interactive Card Closure", () => {
  it("injects calendar context into copilot drafting when scheduling intent + calendar scope are present", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      const today = new Date();
      const sampleEvents: FeishuCalendarEventItem[] = [
        {
          eventId: "cal_ev_1",
          summary: "核心架构周会",
          startMs: new Date(
            today.getFullYear(),
            today.getMonth(),
            today.getDate(),
            14,
            0,
            0,
            0,
          ).getTime(),
          endMs: new Date(
            today.getFullYear(),
            today.getMonth(),
            today.getDate(),
            15,
            30,
            0,
            0,
          ).getTime(),
          isAllDay: false,
          location: "3楼会议室",
          status: "confirmed",
        },
      ];

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        openId: "ou_owner_test",
        userName: "测试本人",
        email: "me@example.com",
        scopes: ["im:message:readonly", "calendar:calendar.event:read"],
        requiredScopes: ["im:message:readonly"],
        missingScopes: [],
        canSendViaOpenApi: false,
        canReactViaOpenApi: false,
        canReadCalendarViaOpenApi: true,
        tokenValid: true,
        hasRefreshToken: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const listCalSpy = vi
        .spyOn(rt.feishuUser, "listCalendarEvents")
        .mockResolvedValue(sampleEvents);

      // 1) HTTP endpoint GET /api/copilot/calendar/upcoming returns live upcoming events
      const calRes = await app.request("/api/copilot/calendar/upcoming?days=3");
      expect(calRes.status).toBe(200);
      const calJson = (await calRes.json()) as {
        ok: boolean;
        connected: boolean;
        events: FeishuCalendarEventItem[];
      };
      expect(calJson.ok).toBe(true);
      expect(calJson.connected).toBe(true);
      expect(calJson.events).toHaveLength(1);
      expect(calJson.events[0].summary).toBe("核心架构周会");

      // 2) Scheduling message injects calendarContext into AI draftFeishuReply and stamps aiReason
      const draftSpy = vi.spyOn(rt.ai, "draftFeishuReply");
      const draft = await rt.copilot.simulateIncomingMessage({
        chatType: "p2p",
        senderName: "产品小王",
        messageText: "今天下午 2 点有空一起评审接口吗？",
        sendCard: false,
      });
      expect(draftSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarContext: expect.stringContaining("核心架构周会"),
        }),
      );
      expect(draft.aiReason).toContain("已结合飞书日程");

      // 3) Non-scheduling message does NOT inject calendarContext
      draftSpy.mockClear();
      await rt.copilot.simulateIncomingMessage({
        chatType: "p2p",
        senderName: "产品小王",
        messageText: "刚合并的 PR 没问题了，辛苦！",
        sendCard: false,
      });
      expect(draftSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarContext: undefined,
        }),
      );

      // 4) Disabling calendarAwareDrafts skips calendar lookup even for scheduling queries
      rt.configManager.updateFromPatch({ feishuCopilot: { calendarAwareDrafts: false } });
      draftSpy.mockClear();
      await rt.copilot.simulateIncomingMessage({
        chatType: "p2p",
        senderName: "产品小王",
        messageText: "明天上午什么时候方便开会？",
        sendCard: false,
      });
      expect(draftSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarContext: undefined,
        }),
      );
      expect(listCalSpy).toHaveBeenCalledTimes(1); // served from 2-min cache
    } finally {
      await rt.stop();
    }
  });

  it("builds Morning Briefing + Recap interactive cards, deduplicates daily schedule, and closes/snoozes commitments via owner-guarded callbacks", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // Seed 2 open commitments
      const m1 = rt.storage.insertMemory({
        category: "commitment",
        title: "提交版本发布检查清单",
        content: "",
        contactName: "张总",
        chatId: "oc_1",
        chatName: "张总",
        sourceType: "manual",
        sourceRef: "",
        dueText: "今天下午",
        status: "open",
        importance: "high",
        tags: ["发布"],
      });
      const m2 = rt.storage.insertMemory({
        category: "commitment",
        title: "回复测试同学环境配置",
        content: "",
        contactName: "测试小李",
        chatId: "oc_2",
        chatName: "测试小李",
        sourceType: "manual",
        sourceRef: "",
        dueText: "今晚前",
        status: "open",
        importance: "normal",
        tags: [],
      });

      // Configure Feishu owner & mock sendCard
      rt.configManager.updateFromPatch({
        feishu: { receiveIdType: "open_id", receiveId: "ou_owner_real" },
        memory: { morningBriefingEnabled: true, morningBriefingTime: "09:30" },
      });
      vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
      const sendCardSpy = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_card_briefing_1");

      // 1) Scheduled morning briefing does NOT fire before 09:30
      const earlyMorning = new Date(2026, 4, 18, 8, 45, 0, 0);
      const ranEarly = await rt.memory.maybeRunScheduledMorningBriefing({ now: earlyMorning });
      expect(ranEarly).toBe(false);
      expect(sendCardSpy).not.toHaveBeenCalled();

      // 2) Fires once at/after 09:30 and deduplicates for the rest of the day
      const atBriefing = new Date(2026, 4, 18, 9, 35, 0, 0);
      const ranFirst = await rt.memory.maybeRunScheduledMorningBriefing({
        now: atBriefing,
        loadTodayEvents: async () => ({
          connected: true,
          events: [
            {
              eventId: "ev_standup",
              summary: "研发晨会",
              startMs: makeLocalTime(2026, 5, 18, 10, 0),
              endMs: makeLocalTime(2026, 5, 18, 10, 30),
              isAllDay: false,
              location: "",
              status: "confirmed",
            },
          ],
        }),
      });
      expect(ranFirst).toBe(true);
      expect(sendCardSpy).toHaveBeenCalledTimes(1);

      const sentCard = sendCardSpy.mock.calls[0][0] as {
        schema: string;
        config: { update_multi: boolean };
        header: { title: { content: string } };
      };
      expect(sentCard.schema).toBe("2.0");
      expect(sentCard.config.update_multi).toBe(true);
      expect(sentCard.header.title.content).toContain("今日待办晨报");
      const sentCardJson = JSON.stringify(sentCard);
      expect(sentCardJson).toContain("研发晨会");
      expect(sentCardJson).toContain("10:00–10:30");
      expect(sentCardJson).toContain("memory_mark_done");
      expect(sentCardJson).toContain("memory_snooze_tomorrow");
      expect(sentCardJson).toContain("提交版本发布检查清单");

      // Second run same day is deduplicated
      const ranSecond = await rt.memory.maybeRunScheduledMorningBriefing({
        now: new Date(2026, 4, 18, 11, 0, 0, 0),
      });
      expect(ranSecond).toBe(false);
      expect(sendCardSpy).toHaveBeenCalledTimes(1);

      // 3) POST /api/memory/morning-briefing (dryRun) works cleanly
      const apiRes = await app.request("/api/memory/morning-briefing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(apiRes.status).toBe(200);
      const apiJson = (await apiRes.json()) as {
        ok: boolean;
        briefing: { openCommitments: Array<{ id: number }> };
      };
      expect(apiJson.ok).toBe(true);
      expect(apiJson.briefing.openCommitments).toHaveLength(2);

      // 4) Recap card also includes interactive closure buttons
      const recapCard = FeishuClient.buildMemoryRecapCard(rt.memory.buildDailyRecap());
      expect(JSON.stringify(recapCard)).toContain("memory_mark_done");
      expect(JSON.stringify(recapCard)).toContain("memory_snooze_tomorrow");

      // 5) Fail-closed owner guard rejects non-owner clicking commitment button
      const rejected = (await rt.copilot.handleCardAction({
        event: {
          operator: { open_id: "ou_intruder_999" },
          action: {
            value: { action: "memory_mark_done", memoryId: String(m1.id), cardKind: "morning" },
          },
        },
      })) as { toast: { type: string; content: string }; card?: unknown };
      expect(rejected.toast.type).toBe("warning");
      expect(rejected.card).toBeUndefined();
      expect(rt.storage.listMemories({ status: "open" })).toHaveLength(2);

      // 6) Owner clicks "✅ 标记已完成" -> closes commitment #1 and returns refreshed Morning card
      const doneResp = (await rt.copilot.handleCardAction({
        event: {
          operator: { open_id: "ou_owner_real" },
          action: {
            value: { action: "memory_mark_done", memoryId: String(m1.id), cardKind: "morning" },
          },
        },
      })) as {
        toast: { type: string; content: string };
        card: { type: string; data: { header: { title: { content: string } } } };
      };
      expect(doneResp.toast.type).toBe("success");
      expect(doneResp.toast.content).toContain("已闭环待办");
      expect(doneResp.card.type).toBe("raw");
      expect(doneResp.card.data.header.title.content).toContain("今日待办晨报");
      expect(JSON.stringify(doneResp.card.data)).not.toContain("提交版本发布检查清单");
      expect(JSON.stringify(doneResp.card.data)).toContain("回复测试同学环境配置");

      const m1After = rt.storage.listMemories({ status: "done" }).find((m) => m.id === m1.id);
      expect(m1After?.status).toBe("done");

      // 7) Owner clicks "⏰ 明天再提醒" on Recap card -> updates dueText and returns refreshed Recap card
      const snoozeResp = (await rt.copilot.handleCardAction({
        event: {
          operator: { open_id: "ou_owner_real" },
          action: {
            value: { action: "memory_snooze_tomorrow", memoryId: String(m2.id), cardKind: "recap" },
          },
        },
      })) as {
        toast: { type: string; content: string };
        card: { type: string; data: { header: { title: { content: string } } } };
      };
      expect(snoozeResp.toast.type).toBe("info");
      expect(snoozeResp.toast.content).toContain("顺延至明天");
      expect(snoozeResp.card.data.header.title.content).toContain("今日星图复盘");

      const m2After = rt.storage.listMemories({ status: "open" }).find((m) => m.id === m2.id);
      expect(m2After?.dueText).toContain("明天");
      expect(m2After?.dueText).toContain("已顺延");
    } finally {
      await rt.stop();
    }
  });
});
