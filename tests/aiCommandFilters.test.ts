import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { AI_COMMAND_FILTERS } from "../src/shared/aiCommandFilters.js";
import { AiCommandStatusSchema, type AiCommandCounts, type AiCommandRecord } from "../src/shared/schemas.js";

describe("AI command status filters", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-ai-filters-"));
    rt = new CyberStarRuntime({ dataDir, loadEnv: false });
    app = createApp(rt);
    for (const status of AiCommandStatusSchema.options) {
      rt.storage.insertAiCommand({
        feishuMessageId: "cmd_" + status, sourceChannel: "console", chatId: "", chatName: "控制台",
        chatType: "p2p", isBotDm: false, parentMessageId: "", linkedDraftId: 0, linkedChatId: "",
        linkedChatName: "", linkedChatType: "p2p", linkedSenderName: "", rawText: "",
        instruction: status === "queued" ? "修复 10%_2" : "修复 10002", engine: "codex_cli",
        commitMode: "confirm_before_commit", directCommitRequested: false, projectId: 1,
        projectName: "demo", projectRootPath: "", vcsType: "git", vcsBranch: "main", status,
        summary: status === "failed" ? "10%_2" : "", analysis: "", verification: "",
        commitMessage: "", suggestedChatReply: "", changedFiles: [], diffPreview: "",
        commitHash: "", pushed: false, replySent: false, cardMessageId: "", errorMessage: "", durationMs: 0,
      });
    }
  });
  afterEach(async () => {
    await rt.stop();
    fs.rmSync(rt.dataDir, { recursive: true, force: true });
  });

  async function list(params: Record<string, string> = {}) {
    const res = await app.request("/api/ai-commands?" + new URLSearchParams(params));
    expect(res.status).toBe(200);
    return res.json() as Promise<{ items: AiCommandRecord[]; counts: AiCommandCounts; totalAll: number }>;
  }

  it("partitions all statuses and preserves every exact status query", async () => {
    const { counts } = await list();
    expect(counts).toEqual({
      total: 10, todayCompleted: 2, running: 4, awaitingConfirm: 1, completed: 1, committed: 1, cancelled: 1, reverted: 1, failed: 1,
    });
    const statuses: string[] = [];
    for (const filter of AI_COMMAND_FILTERS) {
      const group = await list({ status: filter.status });
      expect(group.items).toHaveLength(counts[filter.count]);
      statuses.push(...group.items.map(item => item.status));
    }
    expect(statuses.sort()).toEqual([...AiCommandStatusSchema.options].sort());
    for (const status of AiCommandStatusSchema.options) {
      expect((await list({ status })).items.map(item => item.status)).toEqual([status]);
    }
  });

  it("counts search matches across all statuses before limiting and keeps the clear-all scope", async () => {
    const search = " 10%_2 ";
    const limited = await list({ search, limit: "1" });
    expect(limited.items).toHaveLength(1);
    expect(limited.totalAll).toBe(10);
    expect(limited.counts).toEqual({
      total: 2, todayCompleted: 0, running: 1, awaitingConfirm: 0, completed: 0, committed: 0, cancelled: 0, reverted: 0, failed: 1,
    });
    const active = await list({ search, status: "active" });
    expect(active.counts).toEqual(limited.counts);
    expect(active.items.map(item => item.status)).toEqual(["queued"]);
    expect((await list({ search: "无匹配" })).counts.total).toBe(0);
    expect((await list({ search: "DEMO" })).counts.total).toBe(10);
  });
});
