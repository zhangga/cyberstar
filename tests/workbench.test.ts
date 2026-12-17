import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import type { Workbench } from "../src/shared/workbench.js";

const hidden = "DO_NOT_EXPOSE_BODY";

function seed(rt: CyberStarRuntime) {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 48 * 3600_000).toISOString();
  for (const status of ["pending", "failed", "sent"] as const) {
    rt.storage.insertCopilotDraft({
      feishuMessageId: "om_" + status, chatId: "oc_example", chatName: "项目群", chatType: "group",
      senderId: "ou_sample", senderName: "同事", originalText: hidden, messageCreatedAt: now,
      urgency: "normal", aiSummary: status === "failed" ? "待重新发送" : "", aiReason: hidden,
      suggestedReply: hidden, editedReply: hidden, cardMessageId: "", replyMessageId: "",
      status, errorMessage: "", createdAt: status === "sent" ? old : now, updatedAt: now,
    });
  }
  for (const status of ["open", "done"] as const) {
    rt.storage.insertMemory({
      category: "commitment", title: "准备评审", content: hidden, contactName: "产品",
      chatId: "", chatName: "", sourceType: "manual", sourceRef: "", dueText: "明天",
      status, importance: "high", tags: [],
    });
  }
  for (const status of ["awaiting_confirm", "completed"] as const) {
    rt.storage.insertAiCommand({
      feishuMessageId: "cmd_" + status, sourceChannel: "console", chatId: "", chatName: "控制台",
      chatType: "p2p", isBotDm: false, parentMessageId: "", linkedDraftId: 0, linkedChatId: "",
      linkedChatName: "", linkedChatType: "p2p", linkedSenderName: "", rawText: hidden,
      instruction: "检查工程", engine: "codex_cli", commitMode: "confirm_before_commit",
      directCommitRequested: false, projectId: 1, projectName: "demo", projectRootPath: hidden,
      vcsType: "git", vcsBranch: "main", status, summary: "", analysis: hidden, verification: "",
      commitMessage: "", suggestedChatReply: hidden, changedFiles: [], diffPreview: hidden,
      commitHash: "", pushed: false, replySent: false, cardMessageId: "", errorMessage: "", durationMs: 0,
    });
  }
  rt.storage.insertMeegoProposal({
    projectKey: "example", projectName: "示例", projectSimpleName: "example", workItemId: "12",
    workItemType: "issue", workItemTypeName: "缺陷", workItemName: "检查表单", workItemStatus: "OPEN",
    workItemUrl: "", relation: "watched", nodeNames: [], priority: "P1", sourceFingerprint: "example",
    confidence: "medium", hasClearConclusion: true, riskFlags: [], summary: hidden, analysis: hidden,
    evidences: [], suggestedComment: hidden, editedComment: hidden, status: "pending", cardMessageId: "",
    publishedCommentId: "", publishedAt: null, notifiedAt: null, engineUsed: "", durationMs: 0, errorMessage: "",
  });
}

describe("Workbench", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-workbench-"));
    rt = new CyberStarRuntime({ dataDir, loadEnv: false });
    app = createApp(rt);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rt.stop();
    fs.rmSync(rt.dataDir, { recursive: true, force: true });
  });

  it("summarizes four queues, prioritizes failures and high urgency, and hides message bodies", async () => {
    seed(rt);
    rt.configManager.updateFromPatch({ extensions: { bytedance: true } });
    const response = await app.request("/api/workbench");
    expect(response.status).toBe(200);
    const board = (await response.json()) as Workbench;
    expect(board.counts).toEqual({ reply: 2, task: 1, command: 1, proposal: 1 });
    expect(board.today).toEqual({ drafts: 2, memories: 2, completed: 1 });
    expect(board.queue).toHaveLength(5);
    expect(board.queue[0]).toMatchObject({ kind: "reply", state: "failed", title: "待重新发送" });
    expect(board.queue[1]).toMatchObject({ kind: "task", priority: "high" });
    expect(board.queue).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "proposal", title: "检查表单" }),
      expect.objectContaining({ kind: "command", title: "检查工程" }),
      expect.objectContaining({ kind: "reply", state: "pending", title: expect.stringMatching(/\S/) }),
    ]));
    expect(board.recent).toHaveLength(5);
    expect(JSON.stringify(board)).not.toContain(hidden);
  });

  it("keeps old proposals out of queues, recent activity and briefings until the extension is enabled", async () => {
    seed(rt);
    const board = await (await app.request("/api/workbench")).json() as Workbench;
    expect(board.counts).toEqual({ reply: 2, task: 1, command: 1, proposal: 0 });
    expect([...board.queue, ...board.recent].some(item => item.kind === "proposal")).toBe(false);
    expect(JSON.stringify(rt.memory.buildMorningBriefing())).not.toContain("检查表单");
    rt.configManager.updateFromPatch({ extensions: { bytedance: true } });
    const restored = await (await app.request("/api/workbench")).json() as Workbench;
    expect(restored.queue.find(item => item.kind === "proposal")?.title).toBe("检查表单");
  });

  it("keeps older failures visible and opens linked records outside the latest page", async () => {
    seed(rt);
    const [sample] = rt.storage.listCopilotDrafts({ status: "pending" });
    for (let i = 0; i < 13; i++) {
      rt.storage.insertCopilotDraft({ ...sample, feishuMessageId: "om_burst_" + i });
    }
    const board = rt.storage.getWorkbench(true);
    expect(board.counts.reply).toBe(15);
    expect(board.queue[0]).toMatchObject({ kind: "reply", state: "failed" });
    const drafts = await (await app.request("/api/copilot/drafts?limit=1&focusId=" + board.queue[0].id)).json();
    expect(drafts.items).toMatchObject([{ status: "failed" }]);
    const memoryId = board.queue.find(item => item.kind === "task")!.id;
    const memories = await (await app.request("/api/memory/items?limit=1&focusId=" + memoryId)).json();
    expect(memories.items).toMatchObject([{ id: memoryId }]);
  });

  it("matches today's links to their totals, and can open an older event by id", async () => {
    seed(rt);
    const old = new Date(Date.now() - 48 * 3600_000).toISOString();
    const now = new Date().toISOString();
    rt.storage.insertMemory({ ...rt.storage.listMemories()[0], createdAt: old });
    rt.storage.insertCopilotDraft({
      ...rt.storage.listCopilotDrafts({ status: "failed" })[0], feishuMessageId: "om_old_failed", createdAt: old,
    });
    rt.storage.insertCopilotDraft({
      ...rt.storage.listCopilotDrafts()[0], status: "sending", feishuMessageId: "om_in_flight", createdAt: now,
    });
    const [past, current] = [old, now].map(createdAt => rt.storage.insertEvent({
      externalId: createdAt, source: "simulator", appBundle: "", sender: "测试", subtitle: "", body: hidden,
      maskedBody: "", receivedAt: createdAt, status: "forwarded", urgency: "normal", reason: "", aiSummary: "",
      feishuMessageId: "", errorMessage: "", createdAt,
    }));
    const board = rt.storage.getWorkbench(true);
    const list = async (url: string) => {
      const res = await app.request("/api/" + url);
      expect(res.status).toBe(200);
      return (await res.json()).items;
    };
    expect(await list("copilot/drafts?status=outstanding")).toHaveLength(board.counts.reply);
    expect(board.counts.reply).toBe(3);
    expect(await list("copilot/drafts?status=inbox")).toHaveLength(rt.storage.getCopilotDraftCounts().pending);
    expect(await list("copilot/drafts?status=pending")).toHaveLength(1);
    expect(await list("copilot/drafts?status=today_drafts")).toHaveLength(board.today.drafts);
    expect(await list("memory/items?todayOnly=1&status=all")).toHaveLength(board.today.memories);
    expect(await list("events?todayOnly=1&status=forwarded")).toMatchObject([{ id: current.id }]);
    expect(await list("events?id=" + past.id)).toMatchObject([{ id: past.id }]);
  });

  it("counts completion once even when an older task is synced, reopened or reverted", async () => {
    seed(rt);
    const old = new Date(Date.now() - 48 * 3600_000).toISOString();
    const task = rt.storage.insertAiCommand({
      ...rt.storage.listAiCommands({ status: "completed" })[0],
      feishuMessageId: "cmd_old", createdAt: old, updatedAt: old,
    });
    const check = async (count: number) => {
      const res = await app.request("/api/ai-commands?status=today_completed");
      const { counts, items } = await res.json();
      expect(items).toHaveLength(count);
      expect(counts.todayCompleted).toBe(count);
      expect(rt.storage.getWorkbench(true).today.completed).toBe(count);
    };
    rt.storage.updateAiCommand(task.id, { replySent: true });
    await check(1);
    rt.storage.updateAiCommand(task.id, { status: "awaiting_confirm" });
    rt.storage.updateAiCommand(task.id, { status: "completed" });
    await check(2);
    rt.storage.updateAiCommand(task.id, { status: "committed" });
    await check(2);
    rt.storage.updateAiCommand(task.id, { status: "reverted" });
    await check(1);
  });

  it("backfills completion dates once when upgrading an older database", async () => {
    seed(rt);
    const { dataDir } = rt;
    const old = new Date(Date.now() - 48 * 3600_000).toISOString();
    const earlier = rt.storage.insertAiCommand({
      ...rt.storage.listAiCommands({ status: "completed" })[0],
      feishuMessageId: "cmd_earlier", status: "committed", createdAt: old, updatedAt: old,
    });
    await rt.stop();
    const legacy = new DatabaseSync(path.join(dataDir, "cyberstar.db"));
    try {
      legacy.exec("ALTER TABLE ai_commands DROP COLUMN completed_at");
    } finally {
      legacy.close();
    }
    rt = new CyberStarRuntime({ dataDir, loadEnv: false });
    expect(rt.storage.getAiCommandCounts().todayCompleted).toBe(1);
    rt.storage.updateAiCommand(earlier.id, { replySent: true });
    await rt.stop();
    rt = new CyberStarRuntime({ dataDir, loadEnv: false });
    expect(rt.storage.getAiCommandCounts().todayCompleted).toBe(1);
    expect(rt.storage.getAiCommand(earlier.id)?.replySent).toBe(true);
  });

  it("rejects obsolete browser confirmations before invoking delivery or execution", async () => {
    const send = vi.spyOn(rt.copilot, "approveAndSendDraft");
    const execute = vi.spyOn(rt.aiCommands, "executeConfirmedAction");
    const notify = vi.spyOn(rt.aiCommands, "notifyLinkedChat");
    const post = (url: string, body = {}) => app.request("/api/" + url, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify(body),
    });
    expect((await post("copilot/drafts/1/send")).status).toBe(400);
    expect((await post("ai-commands/1/notify-chat")).status).toBe(400);
    expect((await post("ai-commands/1/execute-action")).status).toBe(400);
    expect((await post("ai-commands/1/execute-action", { expectedTurn: 1.5 })).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("hides developer work and counts in office mode without dropping other queues", async () => {
    seed(rt);
    rt.configManager.updateFromPatch({ ui: { mode: "standard" }, extensions: { bytedance: true } });
    const board = (await (await app.request("/api/workbench")).json()) as Workbench;
    expect(board.counts).toEqual({ reply: 2, task: 1, command: 0, proposal: 1 });
    expect(board.today.completed).toBe(0);
    expect([...board.queue, ...board.recent].some((item) => item.kind === "command")).toBe(false);
    expect(JSON.stringify(board)).not.toContain("检查工程");
  });

  it("requires confirmation for office actions and rejects stale linked items", async () => {
    seed(rt);
    rt.configManager.updateFromPatch({ ui: { mode: "standard" },
      aiCommand: { enabled: true, allowExternalActionExecution: true, executionPolicy: "autonomous" } });
    const draft = rt.storage.listCopilotDrafts({ status: "pending" })[0];
    const run = (body: Record<string, unknown>) => app.request("/api/ai-commands/run", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawText: "拟定表格更新方案", taskMode: "action", sendCard: false, dryRun: true, ...body }),
    });
    const rejected = await run({ linkedDraftId: draft.id });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: expect.stringContaining("写入前确认") });
    rt.configManager.updateFromPatch({ aiCommand: { executionPolicy: "confirm_before_write" } });
    expect((await run({ linkedDraftId: 123456 })).status).toBe(400);
    expect((await run({ taskMode: "code", projectId: 123456 })).status).toBe(400);
    expect((await run({ linkedDraftId: draft.id })).status).toBe(200);
  });

  it("does not forward simulated notifications unless explicitly requested", async () => {
    const sender = vi.spyOn(rt.feishu, "sendNotification").mockResolvedValue("fake_id");
    const simulate = async (options: Record<string, unknown>) => {
      const response = await app.request("/api/simulate/wechat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sender: "同事", body: "紧急评审", ...options }),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await simulate({})).toMatchObject({ status: "dry_run" });
    expect(await simulate({ dryRun: "false" })).toMatchObject({ status: "dry_run" });
    expect(sender).not.toHaveBeenCalled();
    expect(await simulate({ dryRun: false })).toMatchObject({ status: "forwarded" });
    expect(sender).toHaveBeenCalledOnce();
  });
});
