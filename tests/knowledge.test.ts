import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { parseBackup } from "../src/shared/backup.js";
import { searchSettings } from "../src/web/lib/settingsSearch.js";

const url = "https://example.com/service-info";
const remember = "记住：StarPort 指的是：测试团队的 API 服务，访问入口 " + url;
let rt: CyberStarRuntime;
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-terms-"));
  rt = new CyberStarRuntime({ dataDir: dir });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rt.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const command = (text: string, dryRun = false) => rt.memory.runKnowledgeCommand(text, { dryRun });
const draft = (messageText: string) => rt.memory.buildDraftMemoryContext({
  chatName: "测试部门", senderName: "同事", chatType: "group", messageText,
});

const rulesText = "记住：客户端及UE相关的问题，优先定位Client工程。策划配置表相关问题定位Client下的DataSrc目录";

function registerProjects() {
  const rootPath = path.join(dir, "Client");
  for (const folder of ["App", "DataSrc", "DataSrcOld"]) {
    fs.mkdirSync(path.join(rootPath, folder), { recursive: true });
    fs.writeFileSync(path.join(rootPath, folder, "Rewards.ts"), "export const RewardAmount = 10;\n");
  }
  fs.writeFileSync(path.join(rootPath, "App", "Fallback.ts"), "export const OtherValue = 5;\n");
  const client = rt.projects.addAndIndexProject({ rootPath, name: "Client" });
  const other = path.join(dir, "Other");
  fs.mkdirSync(other);
  const server = rt.projects.addAndIndexProject({
    rootPath: other, name: "Other", aliases: ["客户端", "UE", "策划配置表"], boundChats: ["测试部门"],
  });
  return { client, server };
}

describe("自然语言记忆和工程定位", () => {
  it("classifies a mixed command, previews it without writes and rejects partial or conflicting saves", () => {
    const text = "记住：星桥 是发布平台。星桥项目使用 UE5；我喜欢回复先说结论\n策划配置表问题优先查 Client/DataSrc";
    expect(command(text, true)).toMatchObject({ status: "preview" });
    expect(command(text + "。只有标题")?.status).toBe("error");
    expect(command(text + "。项目事实：API_KEY=example-test-only")?.status).toBe("error");
    expect(rt.storage.listMemories()).toHaveLength(0);
    const result = command(text)!;
    expect(result.items?.map(m => m.category)).toEqual(["term", "fact", "preference", "project_rule"]);
    expect(result.message).toContain("待生效");
    expect(command(text)?.status).toBe("unchanged");
    expect(command("记住：我喜欢长回复。策划配置表问题优先查 Other 工程")?.status).toBe("error");
    expect(rt.storage.listMemories()).toHaveLength(4);
    expect(draft("星桥项目使用什么引擎？").promptBlock).toContain("星桥项目使用 UE5");
    expect(draft("你好").promptBlock).toContain("我喜欢回复先说结论");
    expect(draft("策划配置表").promptBlock).not.toContain("Client/DataSrc");
    expect(command("记住：发布分支是 main")?.item?.category).toBe("fact");
    expect(command("记住：以后回复时先给结论")?.item?.category).toBe("preference");
    expect(command("记住：术语：分支 是开发线")?.item?.category).toBe("term");
    expect(command("记住：项目事实：代码评审日为周五")?.item?.category).toBe("fact");
    expect(command("记住：偏好：简洁明了")?.item?.category).toBe("preference");
    expect(command("记住：我希望以后回答时优先查看资料")?.item?.category).toBe("preference");
    expect(command("记住：我习惯先看 Client 工程")?.item?.category).toBe("preference");
    expect(command("记住：客户端与 UE 的问题，优先在 Client 工程中排查")?.item)
      .toMatchObject({ category: "project_rule", title: "客户端、UE", content: "Client" });
    expect(command("记住：遇到客户端问题，优先去 Client 工程查")?.item)
      .toMatchObject({ category: "project_rule", title: "客户端", content: "Client" });
  });

  it("applies both original rules to project selection, indexed hits, real filename and content searches", async () => {
    const { client, server } = registerProjects();
    const result = command(rulesText)!;
    expect(result.message).toContain("已记住 2 条工程定位规则");
    expect(result.message).not.toContain("待生效");
    expect(result.items).toMatchObject([
      { title: "客户端、UE", content: "Client", category: "project_rule" },
      { title: "策划配置表", content: "Client/DataSrc", category: "project_rule" },
    ]);
    for (const message of ["客户端崩溃", "ue 报错", "UE怎么打包", "UE5.4 怎么打包"]) {
      expect(draft(message).matchedProjects[0].project.id).toBe(client.id);
    }
    expect(draft("queue 为空").matchedProjects.some(p => p.project.lookupRule)).toBe(false);
    const instruction = "客户端的策划配置表里 Rewards.ts 有哪些奖励？";
    const ctx = draft(instruction);
    expect(ctx.matchedProjects[0].matchedFiles[0].relPath).toBe("DataSrc/Rewards.ts");
    expect(ctx.projectHint).toContain("Client/DataSrc");
    expect(ctx.promptBlock).toContain("优先查找 Client/DataSrc");
    const [project] = rt.aiCommands.resolveCandidateProjects({ instruction, chatName: "测试部门" });
    expect(project).toMatchObject({ id: client.id, rootPath: client.rootPath, lookupRule: { directory: "DataSrc" } });
    expect(rt.aiCommands.resolveCandidateProjects({ instruction, explicitProjectId: server.id })[0].id).toBe(server.id);
    expect((await rt.projects.findFilesInProject(project, "Rewards", "", 1))).toEqual(["DataSrc/Rewards.ts"]);
    const hits = await rt.projects.searchInProject(project, "RewardAmount");
    expect(hits[0].relPath).toBe("DataSrc/Rewards.ts");
    expect(hits).toHaveLength(3);
    expect((await rt.projects.searchInProject(project, "OtherValue"))[0].relPath).toBe("App/Fallback.ts");
    expect(await rt.projects.findFilesInProject(project, "Rewards", "App")).toEqual(["App/Rewards.ts"]);
    expect((await rt.projects.searchInProject(project, "RewardAmount", { subPath: "App" }))[0].relPath).toBe("App/Rewards.ts");
    expect(rt.storage.getLocalProject(client.id)?.lookupRule).toBeUndefined();
    expect(draft("客户端崩溃").matchedProjects[0].project.lookupRule?.directory).toBe("");
  });

  it("keeps the preferred folder in a draft investigation with preselected IDs and in AI tasks", async () => {
    const { client } = registerProjects();
    command(rulesText);
    rt.configManager.updateFromPatch({
      ai: { enabled: true, provider: "openai", baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "mock" },
      aiCommand: { engine: "codex_cli" },
    });
    const question = "帮我排查策划配置表里的奖励数量";
    const response = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }));
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response({ content: null, tool_calls: [{
        id: "find", type: "function", function: { name: "search_code", arguments: JSON.stringify({ project: "Client", query: "RewardAmount" }) },
      }] }))
      .mockResolvedValueOnce(response({ content: JSON.stringify({ summary: "已核实", analysis: "ok", locations: [] }) }));
    const investigation = await rt.investigator.investigate({ question, projectIds: [client.id], engine: "openai_tools" });
    expect(investigation.ok).toBe(true);
    expect(String(fetchSpy.mock.calls[0][1]?.body)).toContain("优先查找 Client/DataSrc");
    const evidence = String(fetchSpy.mock.calls[1][1]?.body);
    expect(evidence).toContain("DataSrc/Rewards.ts:1");
    expect(evidence.indexOf("DataSrc/Rewards.ts:1")).toBeLessThan(evidence.indexOf("App/Rewards.ts:1"));
    const run = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue({
      sessionId: "mock", text: JSON.stringify({ summary: "已核实", analysis: "ok", verification: "", changed_files: [] }),
    });
    const task = await rt.aiCommands.enqueueCommand({
      feishuMessageId: "code-rule", sourceChannel: "console", chatId: "console", chatName: "测试部门",
      chatType: "p2p", isBotDm: true, rawText: "/ai " + question, sendCard: false,
    });
    await rt.aiCommands.waitForIdle();
    expect(task).toMatchObject({ taskMode: "code", projectId: client.id });
    expect(run.mock.calls[0][0]).toMatchObject({ cwd: client.rootPath, prompt: expect.stringContaining("优先查找 Client/DataSrc") });
  }, 20000);

  it("returns a private rule receipt from the bot, without executing a task, and reports inactive targets in the UI", async () => {
    rt.configManager.updateFromPatch({ aiCommand: { enabled: true, allowBareBotDm: true } });
    vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
      ...rt.feishuUser.getSafeStatus(), authorized: true, tokenValid: true, openId: "ou_me",
    });
    const send = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_rule");
    const enqueue = vi.spyOn(rt.aiCommands, "enqueueCommand").mockResolvedValue(null);
    const deliver = (message_id: string, chat_type = "p2p", open_id = "ou_me") => rt.copilot.handleWsMessageReceive({
      sender: { sender_id: { open_id }, sender_type: "user" },
      message: { message_id, chat_id: "oc_dm", chat_type, message_type: "text", content: JSON.stringify({ text: rulesText }) },
    });
    await deliver("group", "group");
    await deliver("foreign", "p2p", "ou_other");
    expect(rt.storage.activeProjectRules()).toHaveLength(0);
    await deliver("owner");
    await deliver("owner");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ receiveId: "ou_me", receiveIdType: "open_id" });
    expect(JSON.stringify(send.mock.calls[0][0])).toContain("已记住 2 条工程定位规则");
    expect(enqueue).not.toHaveBeenCalled();
    const app = createApp(rt);
    const list = async () => (await app.request("/api/memory/items?category=project_rule")).json();
    expect(await list()).toMatchObject({ inactiveRuleIds: expect.arrayContaining(rt.storage.activeProjectRules().map(m => m.id)) });
    registerProjects();
    expect(await list()).toMatchObject({ inactiveRuleIds: [] });
  });

  it("keeps rules scoped to live, uniquely registered targets and survives restart, edits and backup", async () => {
    expect(command(rulesText)?.message).toContain("待生效");
    const { client } = registerProjects();
    const snapshot = parseBackup({ schemaVersion: 1, ...rt.storage.exportMemoryBackupData() }, "replace");
    await rt.stop();
    rt = new CyberStarRuntime({ dataDir: dir });
    const route = () => draft("策划配置表").matchedProjects[0]?.project.lookupRule?.directory;
    expect(route()).toBe("DataSrc");
    const rule = rt.storage.activeProjectRules().find(r => r.title === "策划配置表")!;
    rt.storage.updateMemory(rule.id, { content: "Client/App" });
    expect(route()).toBe("App");
    rt.storage.updateMemory(rule.id, { status: "archived" });
    expect(route()).toBeUndefined();
    rt.storage.updateMemory(rule.id, { status: "open" });
    expect(route()).toBe("App");
    rt.storage.deleteMemory(rule.id);
    expect(route()).toBeUndefined();
    rt.storage.importMemoryBackupData(snapshot, "merge");
    expect(route()).toBe("DataSrc");
    rt.storage.updateLocalProject(client.id, { enabled: false });
    expect(route()).toBeUndefined();
    rt.storage.updateLocalProject(client.id, { enabled: true });
    rt.configManager.updateFromPatch({ memory: { injectIntoTasks: false } });
    expect(rt.aiCommands.resolveCandidateProjects({ instruction: "策划配置表" })[0].lookupRule).toBeUndefined();
    expect(route()).toBe("DataSrc");
    rt.configManager.updateFromPatch({ memory: { enabled: false } });
    expect(rt.projects.matchProjectsForMessage({ messageText: "策划配置表" })[0].project.lookupRule).toBeUndefined();
  });

  it("blocks unsafe and ambiguous destinations without persisting unrelated rules or reading new roots", () => {
    const { client, server } = registerProjects();
    for (const path of ["Client/../Other", "D:\\Client\\DataSrc", "Client/.git", "/etc", "Client/.env"]) {
      expect(command("记住：客户端问题定位Client工程。配置表问题优先查 " + path)?.status).toBe("error");
    }
    expect(rt.storage.activeProjectRules()).toHaveLength(0);
    expect(command("记住：配置表问题优先查 Client/Missing")?.message).toContain("待生效");
    expect(draft("配置表").matchedProjects.some(p => p.project.lookupRule)).toBe(false);
    rt.storage.updateLocalProject(server.id, { name: client.name });
    expect(command("记住：客户端问题优先查 Client 工程")?.message).toContain("待生效");
    expect(draft("客户端").matchedProjects.some(p => p.project.lookupRule)).toBe(false);
  });
});

describe("术语库", () => {
  it("persists definitions and updates just the URL, with exact case-insensitive name matching", async () => {
    const first = command(remember);
    expect(first).toMatchObject({ status: "created", item: { title: "StarPort", category: "term" } });
    expect(command("记住：starport 是另一个服务")?.status).toBe("error");
    expect(command(remember.replace("StarPort", "starport"))?.status).toBe("unchanged");
    expect(command("记住：StarPort SDK 是接入组件")?.status).toBe("created");
    expect(command("更新：StarPort 的地址改成 javascript:bad")?.status).toBe("error");
    expect(command("忘记：Star")?.status).toBe("error");
    expect(command("查询：STARPORT 是什么？")?.message).toContain(url);
    expect(command("查询：starport 的地址是什么？")?.message).toContain(url);
    expect(command("starport 的地址是什么？")?.status).toBe("found");
    expect(command("starport 的地址发我一下")?.status).toBe("found");
    expect(command("更新：starport 的地址改成 https://new.example.com/key?a=1&b=2")?.item).toMatchObject({
      id: first!.item!.id, title: "StarPort", content: "测试团队的 API 服务，访问入口 https://new.example.com/key?a=1&b=2",
    });
    await rt.stop();
    rt = new CyberStarRuntime({ dataDir: dir });
    expect(command("starport 是什么")?.message).toContain("new.example.com");
    expect(command("更新：starport 改为 服务门户")?.item?.content).toBe("服务门户");
    expect(command("忘记：starport", true)?.status).toBe("preview");
    expect(command("忘记：starport")?.status).toBe("forgotten");
    expect(command("查询：starport")?.status).toBe("error");
    expect(rt.storage.listMemories().map(m => m.title)).toEqual(["StarPort SDK"]);
    expect(draft("starport 地址在哪").usedMemories).toBe(0);
  });

  it("keeps ordinary tasks and unrelated records out of changes, rejects ambiguous links and invalid input", () => {
    expect(command("请更新发布文档")).toBeNull();
    expect(command("转发给我「忘记：星桥」")).toBeNull();
    expect(command("查询：")).toMatchObject({ status: "error" });
    expect(command("记住：只有标题")).toMatchObject({ status: "error" });
    expect(command("更新：不存在 改为 文档")).toMatchObject({ status: "error" });
    expect(command("记住：星桥 是 " + "a".repeat(1001))).toMatchObject({ status: "error" });
    expect(command("记住：星桥 是 https://login:password@example.com")?.status).toBe("error");
    expect(command("记住：星桥 是 API_KEY=example-test-only")?.status).toBe("error");
    expect(command("请帮我记住一条长期知识。星桥 是入口 https\\://a.example.com 和 https://b.example.com")?.item?.content)
      .toBe("入口 https://a.example.com 和 https://b.example.com");
    expect(command("更新：星桥的地址改成 https://example.com")?.message).toContain("多个链接");
    expect(command("忘记：星桥 和 其他")?.status).toBe("error");
    expect(rt.storage.getActiveTerm("星桥")).toBeTruthy();
  });

  it("accepts a pasted definition only in the dedicated glossary, preserving the service URL", async () => {
    const text = "starport指的是：测试团队的api服务https\\://example.com/service-info";
    expect(command(text)).toBeNull();
    const app = createApp(rt);
    const response = await app.request("/api/memory/command", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
    });
    expect(await response.json()).toMatchObject({ knowledge: {
      status: "created", item: { title: "starport", content: "测试团队的api服务 " + url },
    } });
    expect(draft("StarPort 的地址发我一下").promptBlock).toContain(url);
  });

  it("uses title boundaries and the original message for draft recall and skips archived or disabled records", () => {
    const entry = command(remember)!.item!;
    command("记住：星桥 是团队发布平台");
    expect(draft("请确认下星桥的入口").promptBlock).toContain("团队发布平台");
    expect(draft("another_starport2 或者其他 API 服务").usedMemories).toBe(0);
    rt.configManager.updateFromPatch({ memory: { maxRecalledMemories: 1 } });
    expect(draft("foo bar aa ab ac ad ae af ag ah ai aj STARPORT地址发我").promptBlock).toContain(url);
    rt.storage.updateMemory(entry.id, { status: "archived" });
    expect(draft("StarPort 地址").usedMemories).toBe(0);
    expect(command("忘记：starport")?.status).toBe("error");
    expect(rt.storage.getMemory(entry.id)?.status).toBe("archived");
    rt.configManager.updateFromPatch({ memory: { injectIntoDrafts: false } });
    expect(draft("星桥").usedMemories).toBe(0);
    rt.configManager.updateFromPatch({ memory: { enabled: false } });
    expect(command("查询：星桥")?.status).toBe("error");
    expect(command("忘记：星桥")?.status).toBe("error");
    expect(rt.storage.getActiveTerm("星桥")).toBeTruthy();
  });

  it("shares the console and memory API without running tools, creating task history or sending cards", async () => {
    const app = createApp(rt);
    const post = (route: string, input: object) => app.request(route, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    const send = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("unused");
    const enqueue = vi.spyOn(rt.aiCommands, "enqueueCommand").mockResolvedValue(null);
    const endpoint = "/api/ai-commands/run";
    expect(await (await post(endpoint, { rawText: remember, dryRun: true })).json()).toMatchObject({ knowledge: { status: "preview" } });
    expect(rt.storage.listMemories()).toHaveLength(0);
    expect(await (await post(endpoint, { rawText: "/ai " + remember })).json()).toMatchObject({ knowledge: { status: "created" } });
    expect(await (await post("/api/memory/command", { text: "查询：starport 是什么" })).json())
      .toMatchObject({ knowledge: { status: "found", item: { title: "StarPort" } } });
    expect((await post("/api/memory/command", { text: "普通任务" })).status).toBe(400);
    expect((await post("/api/memory/items", { category: "term", title: "STARPORT", content: "同名" })).status).toBe(400);
    expect((await post("/api/memory/items", { category: "term", title: "空白" })).status).toBe(400);
    expect((await post("/api/memory/items", { category: "term", title: "星桥", content: "发布平台" })).status).toBe(200);
    expect(command("查询：星桥")?.message).toContain("发布平台");
    expect(rt.storage.listAiCommands()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(searchSettings("术语库", "standard")[0]?.target).toBe("/memory#terms");
  });

  it("shares relevant terms and project facts with real task prompts and follow-ups, honoring scope and settings", async () => {
    command(remember);
    command("记住：星桥 是团队发布平台");
    const fact = { category: "fact" as const, title: "StarPort", content: "关联说明", contactName: "", chatId: "",
      chatName: "", sourceType: "manual" as const, sourceRef: "", dueText: "", status: "open" as const,
      importance: "normal" as const, tags: [] };
    rt.storage.insertMemory(fact);
    rt.storage.insertMemory({ ...fact, content: "其他会话私有信息", chatId: "other-chat" });
    rt.storage.insertMemory({ ...fact, content: "私人待办", category: "commitment" });
    rt.storage.insertMemory({ ...fact, content: "已归档信息", status: "archived" });
    const run = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue({
      sessionId: "agent-test", text: JSON.stringify({ summary: "ok", analysis: "ok", needs_write_confirmation: false }),
    });
    const invoke = async (id: string) => {
      const task = await rt.aiCommands.enqueueCommand({
        feishuMessageId: id, sourceChannel: "console", chatId: "console_workbench", chatName: "工作台",
        chatType: "p2p", isBotDm: true, rawText: "/ai 核对 StarPort 服务", explicitTaskMode: "action", sendCard: false,
      });
      await rt.aiCommands.waitForIdle();
      return task!.id;
    };
    const id = await invoke("task-one");
    const prompt = run.mock.calls[0][0].prompt;
    expect(prompt).toContain(url);
    expect(prompt).toContain("关联说明");
    expect(prompt).not.toMatch(/其他会话私有信息|私人待办|已归档信息|团队发布平台/);
    await rt.aiCommands.continueCommand(id, "也看看星桥的入口");
    await rt.aiCommands.waitForIdle();
    expect(run.mock.calls[1][0].prompt).toContain("团队发布平台");
    rt.configManager.updateFromPatch({ memory: { injectIntoTasks: false } });
    await invoke("task-two");
    expect(run.mock.calls.at(-1)![0].prompt).not.toContain(url);
    expect(draft("StarPort").promptBlock).toContain(url);
    expect(command("忘记：StarPort")?.status).toBe("forgotten");
    expect(rt.storage.listMemories({ category: "fact" })).toHaveLength(3);
  });

  it("accepts only the owner's direct bot messages, deduplicates polling and WS, and keeps results private", async () => {
    rt.configManager.updateFromPatch({
      feishu: { receiveId: "oc_public", receiveIdType: "chat_id" },
      aiCommand: { enabled: true, allowBareBotDm: true, prefix: "/bot" },
    });
    vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
      ...rt.feishuUser.getSafeStatus(), authorized: true, tokenValid: true, openId: "ou_me",
    });
    vi.spyOn(rt.feishu, "isConfigured").mockReturnValue(true);
    vi.spyOn(rt.feishu, "verifyBot").mockResolvedValue({ ok: true, botOpenId: "ou_bot" });
    const send = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_reply");
    const enqueue = vi.spyOn(rt.aiCommands, "enqueueCommand").mockResolvedValue(null);
    const msg = (id: string, text: string, owner = "ou_me", chat = "p2p") => rt.copilot.handleWsMessageReceive({
      sender: { sender_id: { open_id: owner }, sender_type: "user" },
      message: { message_id: id, chat_id: "oc_dm", chat_type: chat, message_type: "text", content: JSON.stringify({ text }) },
    });
    await msg("m1", remember, "ou_other");
    await msg("m2", "/bot " + remember, "ou_me", "group");
    expect(rt.storage.listMemories()).toHaveLength(0);
    await msg("m3", remember);
    await msg("m4", "/bot 查询：starport");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toEqual({ receiveId: "ou_me", receiveIdType: "open_id" });
    expect(JSON.stringify(send.mock.calls[1][0])).toContain(url);
    vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([{
      chatId: "oc_dm", chatType: "p2p", name: "CyberStar", p2pTargetId: "ou_bot", external: false, isMuted: false,
    }]);
    vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([remember, "忘记：StarPort"].map((text, i) => ({
      chatId: "oc_dm", messageId: i ? "m5" : "m3", msgType: "text", senderId: "ou_me", senderName: "本人",
      text, parentId: "", threadId: "", senderType: "user", deleted: false, createdAtMs: Date.now(), createdAtIso: new Date().toISOString(),
    })));
    vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(new Map());
    await rt.copilot.scanUnreadMessages({ dryRun: true });
    expect(rt.storage.getActiveTerm("StarPort")).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);
    await rt.copilot.scanUnreadMessages();
    await msg("m3", remember);
    expect(rt.storage.getActiveTerm("StarPort")).toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
    expect(enqueue).not.toHaveBeenCalled();
    vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([
      { messageId: "m3", senderId: "ou_me", text: remember, msgType: "text" },
      { messageId: "om_reply", senderId: "ou_bot", text: "已记住 " + url, msgType: "interactive" },
      { messageId: "m_next", senderId: "ou_me", text: "看看最近的文档", msgType: "text" },
    ].map((msg, i) => ({
      ...msg, chatId: "oc_dm", senderName: "", parentId: "", threadId: "", senderType: "user", deleted: false,
      createdAtMs: Date.now() - 1000 + i, createdAtIso: new Date().toISOString(),
    })));
    await rt.copilot.scanUnreadMessages();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].recentMessages).toEqual([]);
    rt.configManager.updateFromPatch({ aiCommand: { allowBareBotDm: false } });
    await msg("m6", remember);
    expect(rt.storage.getActiveTerm("StarPort")).toBeNull();
    await msg("m7", "/bot " + remember);
    expect(rt.storage.getActiveTerm("StarPort")).toBeTruthy();
  });

  it("retains terms in backups and skips conflicting definitions on merge", () => {
    command(remember);
    const snapshot = parseBackup({ schemaVersion: 1, ...rt.storage.exportMemoryBackupData() }, "replace");
    command("忘记：StarPort");
    rt.storage.importMemoryBackupData(snapshot, "replace");
    expect(command("查询：StarPort")?.message).toContain(url);
    rt.storage.importMemoryBackupData({ memories: [{ category: "term", title: "starport", content: "另一解释" }] }, "merge");
    expect(rt.storage.listMemories({ category: "term" })).toHaveLength(1);
    expect(command("查询：StarPort")?.message).toContain(url);
  });
});
