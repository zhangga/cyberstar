import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { Storage } from "../src/server/storage.js";
import type { Matter } from "../src/shared/matters.js";
import type { MemoryRecord } from "../src/shared/schemas.js";

describe("matter tracking", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    rt = new CyberStarRuntime({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-matters-")), loadEnv: false });
    app = createApp(rt);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await rt.stop();
    fs.rmSync(rt.dataDir, { recursive: true, force: true });
  });

  const send = (url: string, data: unknown, method = "POST") => app.request(url, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  async function create(data: unknown): Promise<Matter> {
    const res = await send("/api/matters", data);
    expect(res.status).toBe(200);
    return (await res.json()).item;
  }
  const edit = (row: Matter, data: object, method = "PATCH") =>
    send("/api/matters/" + row.id, { ...data, expectedUpdatedAt: row.updatedAt }, method);
  const message = (at: string, text: string, messageId = "one") =>
    ({ at, text, messageId, chatId: "oc_test", senderName: "小周", chatName: "发布群" });
  const latest = async (): Promise<Matter> => (await (await app.request("/api/matters")).json()).items[0];

  it("watches new matching messages, deduplicates, guards concurrent changes and keeps completion manual", async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    const tick = (sec: number) => {
      vi.setSystemTime(start + sec * 1000);
      return new Date().toISOString();
    };
    const before = tick(-1);
    tick(0);
    const row = await create({ title: "帮我盯一下这次客户端发版，直到正式上线。" });
    expect(row).toMatchObject({ title: "客户端发版", goal: "正式上线", keywords: ["客户端发版"], attention: "" });
    const store = rt.storage.matters;
    expect(store.observeMessages([message(before, "客户端发版失败"), message(tick(1), "服务端发版失败")])).toBe(false);
    const progress = message(tick(2), "客户端发版预计明天上线，尚未完成。");
    expect(store.observeMessages([progress, progress])).toBe(true);
    expect(store.observeMessages([progress])).toBe(false);
    expect(await latest()).toMatchObject({ signal: "progress", attention: "" });
    expect((await edit(row, { status: "done" })).status).toBe(409);
    const risk = message(tick(3), "客户端发版构建失败，PASSWORD=TestExampleValue", "two");
    store.observeMessages([risk]);
    const blocked = await latest();
    expect(blocked).toMatchObject({ status: "active", signal: "blocked", attention: "有阻塞" });
    expect(blocked.events).toHaveLength(3);
    expect(JSON.stringify(blocked)).not.toContain("TestExampleValue");
    const board = await (await app.request("/api/workbench")).json();
    expect(board.matters).toMatchObject({ active: 1, attention: 1, highlights: [{ title: row.title }] });
    expect(JSON.stringify(board)).not.toContain("构建失败");
    tick(4);
    expect((await edit(blocked, { note: "问题已修复", signal: "progress" })).status).toBe(200);
    expect(store.observeMessages([risk])).toBe(false);
    store.observeMessages([message(tick(5), "客户端发版已正式上线。", "three")]);
    expect(await latest()).toMatchObject({ signal: "review", status: "active" });
    tick(6);
    await edit(await latest(), { status: "done" });
    const stale = message(tick(7), "客户端发版失败", "four");
    expect(store.observeMessages([stale])).toBe(false);
    expect(store.summary().active).toBe(0);
    tick(8);
    await edit(await latest(), { status: "active" });
    expect(store.observeMessages([stale])).toBe(false);
    const active = await latest();
    expect(active).toMatchObject({ status: "active", signal: "progress", attention: "" });
    expect(store.summary(new Date(start + 4 * 86_400_000)).attention).toBe(1);
    expect((await edit(active, { status: "paused" })).status).toBe(200);
    expect(store.observeMessages([message(tick(9), "客户端发版延期", "five")])).toBe(false);
    expect((await edit(active, {}, "DELETE")).status).toBe(409);
    expect((await edit(await latest(), {}, "DELETE")).status).toBe(200);
    expect(await latest()).toBeUndefined();
    expect((await edit(active, { status: "active" })).status).toBe(404);
  });

  it("filters by owner before limiting, follows actual linked records and keeps evidence off the dashboard", async () => {
    const createTask = async (data: object): Promise<MemoryRecord> => (await (await send("/api/memory/items",
      { category: "commitment", ...data })).json()).item;
    const task = await createTask({ title: "发测试包", contactName: "小周", direction: "theirs", dueText: "下周三" });
    const mine = await createTask({ title: "测试包验收", dueText: "今天" });
    expect(mine.direction).toBe("mine");
    for (const direction of ["mine", "theirs"]) {
      const res = await app.request("/api/memory/items?category=commitment&status=open&limit=1&direction=" + direction);
      expect((await res.json()).items).toMatchObject([{ direction }]);
    }
    const row = await create({ title: "发布准备", commitmentIds: [mine.id, task.id, task.id] });
    expect(row.commitments).toHaveLength(2);
    const delivery = { at: new Date().toISOString(), messageId: "handoff", text: "临时下载链接" };
    const updated = rt.storage.updateMemory(task.id, { delivery })!;
    expect((await latest()).attention).toContain("待验收");
    const board = await (await app.request("/api/workbench")).json();
    expect(board.briefing).toMatchObject({ open: 2, waitingForOthers: 1, deliveries: 1 });
    const morning = rt.memory.buildMorningBriefing();
    const recap = rt.memory.buildDailyRecap();
    expect(JSON.stringify(FeishuClient.buildMorningBriefingCard(morning))).not.toContain(task.title);
    expect(JSON.stringify(FeishuClient.buildMemoryRecapCard(recap))).not.toContain(task.title);
    expect(JSON.stringify(FeishuClient.buildMorningBriefingCard(morning, { privateTarget: true }))).toContain(task.title);
    expect(board.briefing.focus[0]).toMatchObject({ id: task.id, reason: "待验收" });
    expect(JSON.stringify(board)).not.toContain(delivery.text);
    const dismiss = (expectedUpdatedAt: string) =>
      send("/api/memory/items/" + task.id, { delivery: null, expectedUpdatedAt }, "PATCH");
    expect((await dismiss(task.updatedAt)).status).toBe(409);
    expect((await dismiss(updated.updatedAt)).status).toBe(200);
    expect(rt.storage.getMemory(task.id)?.delivery).toBeUndefined();
    expect((await latest()).attention).toBe("");
    rt.storage.updateMemory(task.id, { dueText: "2020-01-01" });
    expect((await latest()).attention).toContain("逾期");
    rt.memory.markCommitmentDone(task.id);
    rt.memory.markCommitmentDone(mine.id);
    expect(await latest()).toMatchObject({ status: "active", attention: "待确认结果" });
    expect((await latest()).events[0].text).toContain("已完成");
    await edit(await latest(), { status: "done" });
    rt.storage.updateMemory(mine.id, { status: "open" });
    expect((await latest()).events[0].text).toBe("已确认完成");
    expect(rt.storage.getMemory(mine.id)?.status).toBe("open");
  });

  it("limits collection of task and work item events by mode and only stores short status updates", async () => {
    const initial = await create({ title: "提交活动配置", keywords: ["活动配置"] });
    const command = { id: 22, status: "committed", projectName: "游戏", instruction: "活动配置 private instructions",
      feishuMessageId: "local", commitHash: "abcdef1234567", updatedAt: initial.updatedAt };
    const proposal = { id: 26, workItemName: "活动配置", workItemStatus: "延期", summary: "private analysis", updatedAt: initial.updatedAt };
    function publish() {
      rt.bus.emit({ type: "ai_command", data: { event: "updated", command } });
      rt.bus.emit({ type: "meego", data: { action: "analyzed", proposal } });
    }
    rt.configManager.updateFromPatch({ extensions: { bytedance: false }, ui: { mode: "standard" } });
    publish();
    expect((await latest()).events).toHaveLength(1);
    rt.configManager.updateFromPatch({ extensions: { bytedance: true }, ui: { mode: "developer" } });
    publish();
    publish();
    const result = await latest();
    expect(result.events).toHaveLength(3);
    expect(result.signal).toBe("blocked");
    expect(JSON.stringify(result)).toContain("abcdef1234");
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("only follows explicitly selected, enabled local Git projects and never runs builds", async () => {
    const rootPath = fs.mkdtempSync(path.join(rt.dataDir, "project-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: rootPath, windowsHide: true });
    git("init", "-q");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "更新客户端发版配置");
    const project = rt.storage.upsertLocalProject({ name: "本地工程", rootPath });
    const history = await rt.projects.recentGitCommits(project);
    expect(history).toMatchObject([{ subject: "更新客户端发版配置" }]);
    rt.configManager.updateFromPatch({ ui: { mode: "developer" } });
    const selected = await create({ title: "客户端发版", projectId: project.id });
    await create({ title: "客户端发版" });
    const read = vi.spyOn(rt.projects, "recentGitCommits").mockResolvedValue([{ ...history[0], at: selected.createdAt }]);
    await rt.checkMatterProjects();
    await rt.checkMatterProjects();
    const rows = rt.storage.matters.list();
    expect(rows.find(r => r.id === selected.id)?.events.filter(e => e.source === "git")).toHaveLength(1);
    expect(rows.find(r => r.id !== selected.id)?.events).toHaveLength(1);
    rt.storage.updateLocalProject(project.id, { enabled: false });
    await rt.checkMatterProjects();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("migrates legacy databases without changing the ownership of old commitments", () => {
    const dbPath = path.join(rt.dataDir, "legacy.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT, title TEXT, content TEXT, contact_name TEXT,
      chat_id TEXT, chat_name TEXT, source_type TEXT, source_ref TEXT, due_text TEXT, status TEXT,
      importance TEXT, tags TEXT, created_at TEXT, updated_at TEXT);
      INSERT INTO memories(category,title,status,source_type,created_at,updated_at)
        VALUES ('commitment','核对需求','open','copilot_incoming','2026-01-01','2026-01-01')`);
    db.close();
    const storage = new Storage(dbPath);
    try {
      expect(storage.openCommitments()).toMatchObject([{ title: "核对需求", direction: "mine" }]);
      storage.matters.create({ title: "评审准备", commitmentIds: [1] });
    } finally { storage.close(); }
    const reopened = new Storage(dbPath);
    try { expect(reopened.matters.list()[0].commitments[0].title).toBe("核对需求"); }
    finally { reopened.close(); }
  });

  it("remaps links in backups, does not resume imported monitoring, and rejects broken links atomically", async () => {
    const task = rt.storage.insertMemory({
      category: "commitment", title: "图纸", content: "请查收", contactName: "同事", chatId: "chat", chatName: "",
      sourceType: "copilot_incoming", sourceRef: "counterparty:test", dueText: "", direction: "theirs",
      counterpartyId: "colleague", status: "open", importance: "normal", tags: [],
    });
    const row = await create({ title: "设计评审", commitmentIds: [task.id] });
    rt.storage.updateMemory(task.id, { delivery: { messageId: "delivery", text: "图纸已发", at: new Date().toISOString() } });
    const backup = await (await app.request("/api/system/backup")).json();
    expect(backup.matters[0].commitmentIndexes).toEqual([0]);
    const bad = structuredClone(backup);
    bad.matters[0].commitmentIndexes = [80];
    expect((await send("/api/system/restore", { backup: bad, mode: "replace" })).status).toBe(400);
    expect((await latest()).id).toEqual(row.id);
    for (const mode of ["replace", "merge"]) {
      expect((await send("/api/system/restore", { backup, mode, restoreConfig: false })).status).toBe(200);
      expect(rt.storage.matters.list()).toHaveLength(1);
      const restored = await latest();
      expect(restored).toMatchObject({ status: "paused", commitments: [{ direction: "theirs",
        counterpartyId: "colleague", delivery: { text: "图纸已发" } }] });
      expect(restored.commitments[0].id).not.toBe(task.id);
      expect(restored.events[0].ref).toBe(String(restored.commitments[0].id));
    }
  });

  it("only includes watch titles in private morning cards, never the source or a follow-up draft", async () => {
    const row = await create({ title: "内部项目评审" });
    await edit(row, { note: "未公开的讨论细节", signal: "blocked" });
    const morning = rt.memory.buildMorningBriefing();
    const card = (privateTarget: boolean) => JSON.stringify(FeishuClient.buildMorningBriefingCard(morning, { privateTarget }));
    expect(card(true)).toContain(row.title);
    expect(card(false)).not.toContain(row.title);
    expect(card(true)).not.toContain("未公开的讨论细节");
  });

  it("rejects bad input without changing records", async () => {
    for (const data of [{ title: "  " }, { title: "托管", keywords: ["x"] }, { title: "托管测试", projectId: 9999 },
      { title: "托管测试", commitmentIds: [900] }, { title: "托管测试", events: [] }]) {
      expect((await send("/api/matters", data)).status).toBe(400);
    }
    const item = await create({ title: "新功能评审", dueText: "昨天" });
    expect(item.attention).toContain("逾期");
    expect((await edit(item, { status: "bogus" })).status).toBe(400);
    expect((await edit(item, { commitmentIds: [-1] })).status).toBe(400);
    expect(await latest()).toEqual(item);
  });
});
