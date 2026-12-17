import { describe, expect, it } from "vitest";
import { FeishuClient, getCardCommitmentIds } from "../src/server/core/feishu.js";
import type { MemoryRecapPayload, MemoryRecord, MorningBriefingPayload } from "../src/shared/schemas.js";
import type { ValueDay, ValueMetrics, ValueReport } from "../src/shared/valueReport.js";

const metrics: ValueMetrics = {
  saved: 0.8, adopted: 0, edited: 1, reactions: 1, ai: 0, handled: 3, adoptionRate: 33.3,
  avoided: 2, eligible: 5, immediate: 2, deferred: 3, low: 3, focus: 0, habit: 0, policy: 0,
  digestCards: 1, compressionRate: 40, filtered: 0, recovered: 0, recoveryRate: null,
  captured: 2, due: 2, onTime: 0, onTimeRate: 0, afterReminder: 1, rescued: 1, helped: 1,
};
const days: ValueDay[] = Array.from({ length: 30 }, (_, i) => ({
  date: "2026-11-" + String(i + 1).padStart(2, "0"), tracked: true, ...metrics,
}));
const today = days[29];
const valueReport: ValueReport = {
  startedOn: days[0].date, today,
  week: { days: days.slice(-7), total: { ...metrics, saved: 5.6, avoided: 14, afterReminder: 7 } },
  month: { days, total: { ...metrics, saved: 24, avoided: 60, afterReminder: 30 } },
};
const updatedAt = today.date + "T10:40:00.001Z";
const openCommitments: MemoryRecord[] = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1, category: "commitment", title: `检查第${i + 1}条`, content: "", contactName: "", chatId: "",
  chatName: "", sourceType: "manual", sourceRef: "", dueText: today.date, status: "open",
  importance: "normal", tags: [], createdAt: updatedAt, updatedAt,
}));
const recap: MemoryRecapPayload = {
  dateLabel: today.date, todaySentReplies: 3, todayDraftsCreated: 8, pendingDrafts: 1,
  todayMemoriesAdded: 1, todaySamplesLearned: 0, recentContacts: [], openCommitments, valueReport,
};
const morning: MorningBriefingPayload = {
  dateLabel: today.date, weekdayLabel: "周一", pendingDrafts: 1, openCommitments, todayEvents: [], calendarConnected: false,
};

function read(card: unknown) {
  const callbacks: Record<string, string>[] = [];
  const links: string[] = [];
  const texts: string[] = [];
  JSON.stringify(card, (_key, value) => {
    if (value?.type === "callback") callbacks.push(value.value);
    if (value?.type === "open_url") links.push(value.default_url);
    if (value?.tag === "markdown") texts.push(value.content);
    return value;
  });
  return { callbacks, links, texts, trends: callbacks.filter(c => c.action === "value_trend").map(c => c.days) };
}

describe("daily value recap card", () => {
  it("leads with today's estimates, distinct feedback and actual rates, with in-card and workbench controls", () => {
    const result = read(FeishuClient.buildMemoryRecapCard(recap, { consoleUrl: "http://localhost:8787/" }));
    const first = result.texts[0];
    expect(first).toContain("估算省下 **0.8** 次操作 · 少打扰 **2** 次");
    expect(first).toContain("提醒后 24 小时内完成 **1** 项 · 差点忘了 **1** 项");
    expect(first).toContain("草稿采纳率 33.3% · 提醒压缩率 40% · 按时完成率 0%");
    expect(result.trends).toEqual(["7", "30"]);
    expect(result.links).toEqual(["http://localhost:8787/#value-7", "http://localhost:8787/#value-30"]);
  });

  it("shows each recorded day in the week without inventing activity before tracking started", () => {
    const week = {
      days: valueReport.week.days.map((d, i) => ({ ...d, tracked: i >= 4 })),
      total: { ...metrics, saved: 2.4, afterReminder: 3, avoided: 6, adoptionRate: null },
    };
    const partial = { ...valueReport, startedOn: "2026-11-28", week };
    const result = read(FeishuClient.buildMemoryRecapCard({ ...recap, valueReport: partial }, { trendDays: 7 }));
    const first = result.texts[0];
    expect(first).toContain("近 7 天趋势 · 已记录 3 天");
    expect(first).toContain("估算省下 **2.4** 次操作 · 少打扰 **6** 次");
    expect(first).toContain("采纳率 —");
    expect(first).toContain("首日数据可能不完整");
    expect(first).not.toContain("11/27");
    expect(first).toContain("11/28");
    expect(first).toContain("11/30");
    expect(result.trends).toEqual(["1", "30"]);
    expect(result.links).toEqual([]);
  });

  it("shows six ordered five-day totals and carries the selected period across feedback", () => {
    const result = read(FeishuClient.buildMemoryRecapCard(recap, { trendDays: 30 }));
    const first = result.texts[0];
    expect(first).toContain("近 30 天趋势 · 已记录 30 天");
    expect(first).toContain("估算省下 **24** 次操作 · 少打扰 **60** 次");
    expect(first.match(/4 次 \/ 10 次 \/ 5 项/g)).toHaveLength(6);
    expect(first).toContain("11/01–11/05");
    expect(first).toContain("11/26–11/30");
    expect(result.trends).toEqual(["1", "7"]);
    expect(result.callbacks.filter(c => c.memoryId).every(c => c.days === "30")).toBe(true);
  });

  it("retains the legacy recap when the report is unavailable", () => {
    const card = FeishuClient.buildMemoryRecapCard({ ...recap, valueReport: undefined }, { trendDays: 7 });
    const result = read(card);
    expect(result.trends).toEqual([]);
    expect(result.texts[0]).toContain("今日数字足迹");
    expect(result.callbacks.some(c => c.days)).toBe(false);
  });
});

describe("commitment reminder feedback", () => {
  it.each(["morning", "recap"] as const)("offers feedback independently from task actions on %s", cardKind => {
    const build = (helpedIds: number[]) => read(cardKind === "morning"
      ? FeishuClient.buildMorningBriefingCard({ ...morning, helpedIds })
      : FeishuClient.buildMemoryRecapCard({ ...recap, helpedIds }));
    const initial = build([]);
    const target = { memoryId: "1", expectedUpdatedAt: updatedAt, cardKind };
    expect(initial.callbacks).toContainEqual({ action: "memory_helped", ...target });
    expect(initial.callbacks.filter(c => c.action === "memory_helped")).toHaveLength(cardKind === "morning" ? 4 : 6);
    const recorded = build([1]);
    expect(recorded.texts.join("\n")).toContain("「差点忘了」已记录");
    expect(recorded.callbacks.filter(c => c.memoryId === "1")).toEqual([
      { action: "memory_mark_done", ...target }, { action: "memory_snooze_tomorrow", ...target },
    ]);
    expect(recorded.callbacks).toContainEqual({ action: "memory_helped", ...target, memoryId: "2" });
  });

  it("counts named rows and unique morning task priorities, excluding omitted rows and reply IDs", () => {
    const payload: MorningBriefingPayload = {
      ...morning,
      priorities: {
        dateLabel: today.date, open: 12, overdue: 3, today: 1, tomorrow: 0,
        focus: [
          { kind: "task", id: 2, title: "检查第2条", reason: "今天到期", updatedAt },
          { kind: "task", id: 11, title: "检查第11条", reason: "重要待办", updatedAt },
          { kind: "reply", id: 12, title: "待回复", reason: "高优", updatedAt },
        ],
      },
    };
    expect(getCardCommitmentIds(payload)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 11]);
    expect(getCardCommitmentIds(recap)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const full = JSON.stringify(FeishuClient.buildMemoryRecapCard({ ...recap, totalOpenCommitments: 31 }));
    expect(full).toContain("31 项待闭环");
    expect(full).toContain("另有 21 项");
    const card = JSON.stringify(FeishuClient.buildMorningBriefingCard(payload));
    expect(card).toContain("检查第11条");
    expect(card).not.toContain("检查第9条");
  });
});
