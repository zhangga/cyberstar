import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "../src/server/config.js";
import { AITriageClient } from "../src/server/core/ai.js";
import { EventBus } from "../src/server/core/bus.js";
import {
  extractPreviousInspectedProjectIds,
  matchProjectsFromInstruction,
  planDraftRefineAction,
} from "../src/server/core/draftRefineHelper.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { FeishuUserClient } from "../src/server/core/feishuUser.js";
import { FeishuWebSender } from "../src/server/core/feishuWebSender.js";
import { LinkResolverService, normalizeLinkCacheKey } from "../src/server/core/linkResolver.js";
import { LocalProjectIndex } from "../src/server/core/projectIndex.js";
import { ProjectInvestigator } from "../src/server/core/projectInvestigator.js";
import { FeishuCopilotPlugin } from "../src/server/plugins/feishuCopilot.js";
import { Storage } from "../src/server/storage.js";
import type { CopilotDraftRecord, LocalProjectRecord, ProjectInvestigationResult } from "../src/shared/schemas.js";

function makeProject(partial: Partial<LocalProjectRecord> & { id: number; name: string }): LocalProjectRecord {
  const now = new Date().toISOString();
  return {
    id: partial.id,
    name: partial.name,
    rootPath: partial.rootPath ?? `/work/${partial.name}`,
    description: partial.description ?? "",
    techStack: partial.techStack ?? [],
    gitBranch: partial.gitBranch ?? "main",
    aliases: partial.aliases ?? [],
    boundChats: partial.boundChats ?? [],
    fileCount: partial.fileCount ?? 10,
    lastIndexedAt: now,
    enabled: partial.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  };
}

describe("Draft multi-turn refinement routing (draftRefineHelper)", () => {
  const projects: LocalProjectRecord[] = [
    makeProject({ id: 1, name: "demo-worker", aliases: ["ds-agent"] }),
    makeProject({ id: 2, name: "demo-server", aliases: ["服务端"] }),
    makeProject({ id: 3, name: "Client_Demo", aliases: ["客户端", "UE客户端"] }),
  ];

  it("matches explicit target project, negated project, and normalized names", () => {
    const m1 = matchProjectsFromInstruction(
      "不是 demo-server，帮我去查 client demo 里的 LayoutOptions",
      projects,
    );
    expect(m1.explicitIds).toEqual([3]);
    expect(m1.excludedIds).toEqual([2]);

    const prevIds = extractPreviousInspectedProjectIds(
      "🔍 已自动查本地工程 demo-worker、demo-server（2步）",
      projects,
    );
    expect(prevIds).toEqual([1, 2]);

    const m2 = matchProjectsFromInstruction(
      "找错工程了，换个工程再查下",
      projects,
      "🔍 已自动查本地工程 demo-worker、demo-server",
    );
    expect(m2.explicitIds).toEqual([]);
    expect(m2.excludedIds).toEqual([1, 2]);
  });

  const priorCheck = {
    draftOriginalText: "旧版本整理时会改动道具数据吗？",
    draftAiReason: "💬 已按指示重查工程 demo-server、Client_Demo（24步） · 定位：Client_Demo/StorageView.ts:251",
    projects,
  };

  it.each([
    "你来根据代码确认下",
    "结合源码核实一下",
    "从代码里看一下有没有写入",
    "别问对方，自己往下推进",
    "别直接问对方，你自己查一下",
    "继续沿调用链查",
    "你自己确认下",
  ])("continues the previous investigation for %s", (instruction) => {
    const plan = planDraftRefineAction({ ...priorCheck, instruction });
    expect(plan.action).toBe("investigate");
    expect(plan.projectIds).toEqual([2, 3]);
  });

  it("checks code without a prior search, while keeping rewrites and project changes explicit", () => {
    const plan = (instruction: string, draftAiReason = priorCheck.draftAiReason) =>
      planDraftRefineAction({ ...priorCheck, instruction, draftAiReason });
    expect(plan("根据代码确认下", "")).toMatchObject({ action: "investigate", projectIds: [] });
    expect(plan("自己往下推进", "单聊")).toMatchObject({ action: "rewrite" });
    expect(plan("不要再查代码，只改语气")).toMatchObject({ action: "rewrite" });
    expect(plan("只改措辞，保留客户端这几个字")).toMatchObject({ action: "rewrite" });
    expect(plan("帮我问下对方客户端的协议名")).toMatchObject({ action: "rewrite" });
    expect(plan("把代码入口这几个字删掉")).toMatchObject({ action: "rewrite" });
    expect(plan("去 demo-worker 核实一下")).toMatchObject({ action: "investigate", projectIds: [1] });
    expect(plan("别查 demo-server，继续往下查").excludeProjectIds).toEqual([2]);
    expect(planDraftRefineAction({ ...priorCheck, instruction: "你来根据代码确认下", mode: "rewrite" }).action)
      .toBe("rewrite");
  });

  it("routes follow-up instructions accurately across investigate / resolve_links / net_probe / rewrite", () => {
    // 1. Explicit project -> investigate
    const p1 = planDraftRefineAction({
      instruction: "去查下 Client_Demo 的布局配置表",
      draftOriginalText: "layoutOptions的分模式处理辛苦看下",
      draftAiReason: "🔍 已自动查本地工程 demo-server",
      projects,
    });
    expect(p1.action).toBe("investigate");
    expect(p1.projectIds).toEqual([3]);

    // 2. Wrong project without naming replacement -> investigate with excludedIds
    const p2 = planDraftRefineAction({
      instruction: "找错工程了，换别的工程查",
      draftOriginalText: "layoutOptions的分模式处理辛苦看下",
      draftAiReason: "🔍 已自动查本地工程 demo-worker、demo-server",
      projects,
    });
    expect(p2.action).toBe("investigate");
    expect(p2.excludeProjectIds).toEqual([1, 2]);

    // 3. Explicit "don't search repo" -> rewrite
    const p3 = planDraftRefineAction({
      instruction: "别去查工程，直接回复他我已经在 Windows 跑完没丢包",
      draftOriginalText: "[文件] demo-ping.bat\n同学，你运行一下脚本",
      draftAiReason: "🔍 已自动查本地工程 demo-worker、demo-server",
      projects,
    });
    expect(p3.action).toBe("rewrite");

    // 4. Link resolution request -> resolve_links
    const p4 = planDraftRefineAction({
      instruction: "顺便帮我解析链接看下需求详情",
      draftOriginalText: "https://project.feishu.cn/demo-space/story/detail/1001 辛苦看下",
      draftAiReason: "群聊同步",
      projects,
    });
    expect(p4.action).toBe("resolve_links");

    // 5. Network probe request -> net_probe
    const p5 = planDraftRefineAction({
      instruction: "帮我 ping 一下 192.0.2.42 看下丢包",
      draftOriginalText: "同学测下连通性",
      draftAiReason: "单聊",
      projects,
    });
    expect(p5.action).toBe("net_probe");

    // 6. Plain steering -> rewrite
    const p6 = planDraftRefineAction({
      instruction: "语气再委婉点，顺便说明明天下午两点前给结论",
      draftOriginalText: "这个需求能今天给方案吗？",
      draftAiReason: "单聊",
      projects,
    });
    expect(p6.action).toBe("rewrite");
  });
});

describe("Card 2.0 refine form, Bot DM quote-reply, and FeishuCopilotPlugin.refineDraft", () => {
  const tmpDirs: string[] = [];
  const storages: Storage[] = [];

  function setupHarness() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-refine-test-"));
    tmpDirs.push(dataDir);
    const storage = new Storage(path.join(dataDir, "cyberstar.db"));
    storages.push(storage);

    const configManager = new ConfigManager(storage);
    configManager.updateFromPatch({
      feishu: {
        appId: "cli_test",
        appSecret: "sec_test",
        domain: "feishu",
        receiveIdType: "open_id",
        receiveId: "ou_owner_1",
      },
      ai: {
        provider: "openai",
        enabled: true,
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
        model: "m",
      },
      aiCommand: { engine: "codex_cli", enabled: true },
      feishuCopilot: { enableLinkResolution: true, enableQuickNetworkProbe: true },
    });

    const projA = path.join(dataDir, "demo-server");
    const projB = path.join(dataDir, "Client_Demo");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    const recA = storage.upsertLocalProject({
      name: "demo-server",
      rootPath: projA,
      description: "Server repo",
      techStack: ["Go"],
      gitBranch: "main",
      aliases: ["服务端"],
      boundChats: [],
      enabled: true,
    });
    const recB = storage.upsertLocalProject({
      name: "Client_Demo",
      rootPath: projB,
      description: "Client repo",
      techStack: ["C++"],
      gitBranch: "main",
      aliases: ["客户端"],
      boundChats: [],
      enabled: true,
    });

    const feishu = new FeishuClient(() => configManager.config.feishu);
    const patchCardSpy = vi.spyOn(feishu, "patchCard").mockResolvedValue(undefined);
    const feishuUser = new FeishuUserClient(() => configManager.config.feishu, storage);
    const webSender = new FeishuWebSender(
      dataDir,
      () => configManager.config.feishuCopilot,
      () => configManager.config.feishu.domain,
    );
    const ai = new AITriageClient(() => configManager.config.ai);
    const bus = new EventBus(configManager, storage, feishu, ai);
    const projectIndex = new LocalProjectIndex(storage, bus);
    const investigator = new ProjectInvestigator(configManager, storage, projectIndex);
    const linkResolver = new LinkResolverService(
      () => configManager.config.ai,
      () => configManager.config.aiCommand,
      storage,
    );
    const copilot = new FeishuCopilotPlugin(
      configManager,
      storage,
      bus,
      feishu,
      feishuUser,
      webSender,
      ai,
      undefined,
      investigator,
      undefined,
      linkResolver,
    );

    const nowIso = new Date().toISOString();
    const draft: CopilotDraftRecord = storage.insertCopilotDraft({
      feishuMessageId: "om_orig_20",
      chatId: "oc_it_oncall",
      chatName: "示例布局方案讨论",
      chatType: "group",
      senderId: "ou_sender_2",
      senderName: "示例同事乙",
      originalText: "layoutOptions的分模式处理，辛苦看下代码里现在是怎么读表的",
      messageCreatedAt: nowIso,
      urgency: "normal",
      aiSummary: "demo-server 里未找到 layoutOptions 读取逻辑",
      aiReason: "🔍 已自动查本地工程 demo-server（2步）",
      suggestedReply: "我在 demo-server 里没找到 layoutOptions，麻烦确认下在哪？",
      suggestedReaction: "",
      editedReply: "",
      cardMessageId: "om_card_20",
      replyMessageId: "",
      reactionSent: "",
      status: "pending",
      digestState: "none",
      errorMessage: "",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      storage,
      copilot,
      investigator,
      linkResolver,
      ai,
      patchCardSpy,
      draft,
      recA,
      recB,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const s of storages.splice(0)) {
      try {
        s.close();
      } catch {
        // ignore
      }
    }
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("supports Card 2.0 open_refine -> close_refine -> submit_refine switching project and patching card", async () => {
    const { copilot, investigator, patchCardSpy, draft, recB } = setupHarness();

    // Default card is compact (no refine form yet)
    const compactCard = FeishuClient.buildCopilotDraftCard(draft, "feishu");
    expect(JSON.stringify(compactCard)).toContain('"action":"open_refine"');
    expect(JSON.stringify(compactCard)).not.toContain("copilot_refine_form_");

    // Clicking open_refine returns top-level refine form with available projects (no collapsible_panel nesting)
    const openRes = await copilot.handleCardAction({
      operator: { open_id: "ou_owner_1" },
      action: { value: { action: "open_refine", draftId: String(draft.id) } },
      context: { open_message_id: "om_card_20" },
    });
    const expandedCard = (openRes.card as { data?: { body?: { elements?: Array<{ tag?: string; name?: string }> } } })?.data;
    const expandedJson = JSON.stringify(expandedCard);
    expect(expandedJson).toContain("copilot_refine_form_");
    expect(expandedJson).toContain(`project:${recB.id}`);
    expect(expandedJson).not.toContain('"tag":"collapsible_panel"');

    // Empty submit warns cleanly
    const emptySubmit = await copilot.handleCardAction({
      operator: { open_id: "ou_owner_1" },
      action: {
        name: `btn_refine_${draft.id}`,
        form_value: { refine_project: "auto", refine_instruction: "   " },
      },
      context: { open_message_id: "om_card_20" },
    });
    expect((emptySubmit.toast as { type?: string } | undefined)?.type).toBe("warning");

    // Submit with explicit project Client_Demo + follow-up instruction
    const invSpy = vi.spyOn(investigator, "investigate").mockResolvedValue({
      ok: true,
      engineUsed: "openai_tools",
      projectsInspected: [{ id: recB.id, name: recB.name, rootPath: recB.rootPath }],
      summary: "Client_Demo 的 LayoutOptionsManager 按全局表读取，加 layout_type 字段即可兼容",
      analysis: "定位到 LayoutOptionsManager.cpp:88",
      locations: [
        {
          project: recB.name,
          relPath: "Source/LayoutOptionsManager.cpp",
          absPath: path.join(recB.rootPath, "Source/LayoutOptionsManager.cpp"),
          line: 88,
          reason: "读取配表",
        },
      ],
      suggestedReply: "查了下 Client_Demo 的 LayoutOptionsManager，加 layout_type 字段不拆表没问题，默认 0 兼容旧数据。",
      steps: [{ tool: "search_code", argsSummary: "LayoutOptions", resultSummary: "命中 3 处" }],
      durationMs: 120,
    });

    const submitRes = await copilot.handleCardAction({
      operator: { open_id: "ou_owner_1" },
      action: {
        name: `btn_refine_${draft.id}`,
        form_value: {
          refine_project: `project:${recB.id}`,
          refine_instruction: "找错工程了，查下 Client_Demo 里怎么读 LayoutOptions 的",
        },
      },
      context: { open_message_id: "om_card_20" },
    });
    expect((submitRes.toast as { type?: string } | undefined)?.type).toBe("info");
    expect(JSON.stringify(submitRes.card)).not.toContain("copilot_refine_form_");

    await new Promise((r) => setTimeout(r, 30));
    expect(invSpy).toHaveBeenCalledTimes(1);
    expect(invSpy.mock.calls[0][0].projectIds).toEqual([recB.id]);
    expect(invSpy.mock.calls[0][0].userGuidance).toContain("找错工程了");
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
  });

  const partialResult: ProjectInvestigationResult = {
    ok: true,
    engineUsed: "openai_tools",
    projectsInspected: [{ id: 2, name: "Client_Demo", rootPath: "/work/Client_Demo" }],
    hasClearAnswer: false,
    summary: "已找到布局配置表，尚未核实表内是否有数据。",
    analysis: "已定位配置文件，未读取到数据行。",
    locations: [],
    suggestedReply: "",
    steps: [],
    durationMs: 10,
  };

  it("resumes from the previous location and follows a request across projects instead of asking for its entry point", async () => {
    const { storage, copilot, ai, draft, recA, recB, patchCardSpy } = setupHarness();
    const request = "营地按 R 对应的协议名或代码入口发我下。我对一下旧端发包和服务端处理。";
    storage.updateCopilotDraft(draft.id, {
      originalText: "旧版本在营地按 R 自动整理，会改动服务端的道具数据吗？",
      aiSummary: "已找到按键，写入情况待核实",
      aiReason: "💬 已按指示重查工程 demo-server、Client_Demo（24步） · 定位：Client_Demo/StorageView.ts:1",
      suggestedReply: request,
    });
    fs.writeFileSync(path.join(recB.rootPath, "StorageView.ts"), "onSort = () => send(SortItems);");
    fs.writeFileSync(path.join(recA.rootPath, "inventory.go"), "func SortItems() { saveItemOrder() }");
    const reply = "按 R 会发整理请求，服务端收到后会保存道具顺序。";
    const read = (project: string, file: string) => Response.json({
      choices: [{ message: { tool_calls: [{
        id: file, type: "function", function: { name: "read_file", arguments: JSON.stringify({ project, rel_path: file }) },
      }] } }],
    });
    const result = (data: object) => Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"))
      .mockResolvedValueOnce(read(recB.name, "StorageView.ts"))
      .mockResolvedValueOnce(result({
        has_clear_answer: true, suggested_reply: request, summary: "按键发送 SortItems，写入待核实",
        locations: [{ project: recB.name, rel_path: "StorageView.ts", line: 1 }],
      }))
      .mockResolvedValueOnce(read(recA.name, "inventory.go"))
      .mockResolvedValueOnce(result({
        has_clear_answer: true, suggested_reply: reply, summary: "服务端会保存道具顺序",
        locations: [{ project: recA.name, rel_path: "inventory.go", line: 1 }],
      }));
    const rewrite = vi.spyOn(ai, "draftFeishuReply");
    const refined = await copilot.refineDraft(draft.id, { instruction: "你来根据代码确认下", source: "card" });

    expect(refined.action).toBe("investigate");
    expect(fetch).toHaveBeenCalledTimes(4);
    const messages = (index: number) => JSON.parse(String(fetch.mock.calls[index][1]?.body)).messages;
    expect(messages(0)[1].content).toContain("Client_Demo/StorageView.ts:1");
    expect(messages(0)[1].content).not.toContain(request);
    expect(messages(1).at(-1).content).toContain("send(SortItems)");
    expect(messages(2)[1].content).toContain("按键发送 SortItems");
    expect(messages(3).at(-1).content).toContain("saveItemOrder()");
    expect(refined.draft.suggestedReply).toBe(reply);
    expect(refined.draft.aiReason).toContain("2步");
    expect(refined.draft.aiReason).toContain("demo-server/inventory.go:1");
    expect(refined.draft.aiReason).toContain("Client_Demo/StorageView.ts:1");
    expect(rewrite).not.toHaveBeenCalled();
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
  });

  it("limits automatic continuation to one scoped pass and permits a necessary external question", async () => {
    const { copilot, investigator, draft, recB } = setupHarness();
    const respond = (body: object) => Response.json({ choices: [{ message: { content: JSON.stringify(body) } }] });
    const reply = "两版的处理逻辑不同，出问题时实际运行的是哪个版本？";
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"))
      .mockResolvedValueOnce(respond({
        has_clear_answer: false, summary: "找到配置表入口", next_lookup: "查 LayoutOptions 的版本分支",
      }))
      .mockResolvedValueOnce(respond({
        has_clear_answer: false, summary: "两版处理不同，现场运行版本未知", next_lookup: "再看一下版本分支",
      }))
      .mockResolvedValueOnce(respond({ suggested_reply: reply }));
    const investigate = vi.spyOn(investigator, "investigate");
    const result = await copilot.refineDraft(draft.id, { instruction: "结合源码核实一下", projectIds: [recB.id] });
    expect(investigate).toHaveBeenCalledTimes(2);
    expect(investigate.mock.calls[1][0].projectIds).toEqual([recB.id]);
    expect(investigate.mock.calls[1][0].question).toContain("查 LayoutOptions 的版本分支");
    expect(result.draft.suggestedReply).toBe(reply);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("takes over a lookup introduced by the summary rewrite, without publishing the intermediate draft", async () => {
    const { copilot, investigator, ai, draft, patchCardSpy, recB } = setupHarness();
    const reply = "读表时会按模式筛选，有两行生效。";
    const lookup = "麻烦发下配置表名，我再确认下。";
    const investigate = vi.spyOn(investigator, "investigate")
      .mockResolvedValueOnce({ ...partialResult, projectsInspected: [recB] })
      .mockResolvedValueOnce({ ...partialResult, summary: "两行生效", hasClearAnswer: true, suggestedReply: reply });
    const rewrite = vi.spyOn(ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "normal", summary: "", suggestedReply: lookup, reason: "",
    });

    const result = await copilot.investigateAndPatchDraft(draft.id);
    expect(investigate).toHaveBeenCalledTimes(2);
    expect(investigate.mock.calls[1][0].question).toContain(lookup);
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(result?.suggestedReply).toBe(reply);
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(patchCardSpy.mock.calls[0][1])).not.toContain(lookup);
  });

  it("keeps manual edits when a second pass still asks for the entry point", async () => {
    const { copilot, storage, investigator, ai, draft, recB } = setupHarness();
    storage.updateCopilotDraft(draft.id, { editedReply: "保留这一版" });
    const investigate = vi.spyOn(investigator, "investigate").mockResolvedValue({
      ...partialResult, projectsInspected: [recB], nextLookup: "继续查读表入口",
    });
    vi.spyOn(ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "normal", summary: "", suggestedReply: "请把代码入口发给我", reason: "",
    });
    const result = await copilot.refineDraft(draft.id, { instruction: "根据代码核实", source: "web" });
    expect(investigate).toHaveBeenCalledTimes(2);
    expect(result.error).toContain("已保留原稿");
    expect(result.draft.editedReply).toBe("保留这一版");
  });

  it("does not restore an old handoff if the extra lookup fails and the writer repeats it", async () => {
    const { copilot, storage, investigator, ai, draft, recB } = setupHarness();
    const request = "把协议名或代码入口发我下。";
    storage.updateCopilotDraft(draft.id, { suggestedReply: request });
    const investigate = vi.spyOn(investigator, "investigate")
      .mockResolvedValueOnce({ ...partialResult, projectsInspected: [recB], nextLookup: "核对写入逻辑" })
      .mockResolvedValueOnce({ ...partialResult, ok: false, error: "timeout" });
    vi.spyOn(ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "normal", summary: "", suggestedReply: request, reason: "",
    });
    const result = await copilot.refineDraft(draft.id, { instruction: "你来根据代码确认下", source: "web" });
    expect(investigate).toHaveBeenCalledTimes(2);
    expect(result.draft.suggestedReply).toContain("还不能确认");
    expect(result.draft.aiSummary).toBe(partialResult.summary);
  });

  it("stops if the owner edits the draft while the additional lookup is running", async () => {
    const { copilot, storage, investigator, ai, draft, recB, patchCardSpy } = setupHarness();
    vi.spyOn(investigator, "investigate")
      .mockResolvedValueOnce({ ...partialResult, projectsInspected: [recB], nextLookup: "查读表入口" })
      .mockImplementationOnce(async () => {
        storage.updateCopilotDraft(draft.id, { editedReply: "刚输入的内容" });
        return partialResult;
      });
    const rewrite = vi.spyOn(ai, "draftFeishuReply");
    await expect(copilot.investigateAndPatchDraft(draft.id)).rejects.toThrow("未覆盖原稿");
    expect(storage.getCopilotDraft(draft.id)?.editedReply).toBe("刚输入的内容");
    expect(patchCardSpy).not.toHaveBeenCalled();
    expect(rewrite).not.toHaveBeenCalled();
  });

  it("refreshes the reply on the card when a follow-up only partially answers the question", async () => {
    const { copilot, storage, patchCardSpy, draft, recB } = setupHarness();
    const { summary } = partialResult;
    const instruction = "查下布局配置表里有没有数据";
    const reply = "布局配置表找到了，里面有没有数据还没确认。";
    const respond = (body: object) => Response.json({ choices: [{ message: { content: JSON.stringify(body) } }] });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"))
      .mockResolvedValueOnce(respond({
        has_clear_answer: false, summary, analysis: partialResult.analysis, suggested_reply: "",
      }))
      .mockResolvedValueOnce(respond({ should_notify: false, suggested_reply: reply }));
    const refine = vi.spyOn(copilot, "refineDraft");
    await copilot.handleCardAction({
      operator: { open_id: "ou_owner_1" },
      action: {
        name: `btn_refine_${draft.id}`,
        form_value: { refine_project: `project:${recB.id}`, refine_instruction: instruction },
      },
      context: { open_message_id: draft.cardMessageId },
    });
    await refine.mock.results[0].value;

    const updated = storage.getCopilotDraft(draft.id)!;
    expect(updated.aiSummary).toBe(summary);
    expect(updated.suggestedReply).not.toBe(draft.suggestedReply);
    expect(updated.suggestedReply).toBe(reply);
    expect(fetch).toHaveBeenCalledTimes(2);
    const rewrite = JSON.parse(String(fetch.mock.calls[1][1]?.body)).messages[1].content;
    expect(rewrite).toContain(instruction);
    expect(rewrite).toContain(draft.originalText);
    expect(rewrite).toContain(summary);
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
    expect(patchCardSpy.mock.calls[0][1].body).toMatchObject({
      elements: expect.arrayContaining([expect.objectContaining({
        tag: "form",
        elements: expect.arrayContaining([expect.objectContaining({ name: "reply_text", default_value: reply })]),
      })]),
    });
  });

  it("also rewrites a repeated suggestion from the standalone project check", async () => {
    const { copilot, investigator, ai, draft, patchCardSpy } = setupHarness();
    vi.spyOn(investigator, "investigate").mockResolvedValue({
      ...partialResult, hasClearAnswer: true, suggestedReply: ` ${draft.suggestedReply} `,
    });
    const reply = "布局配置表已定位，数据还需核实。";
    vi.spyOn(ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true, urgency: "normal", summary: "", suggestedReply: reply, reason: "",
    });
    const updated = await copilot.investigateAndPatchDraft(draft.id);
    expect(updated?.suggestedReply).toBe(reply);
    expect(updated?.aiSummary).toBe(partialResult.summary);
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["offline", "empty", "unchanged", "disabled"])("flags a failed follow-up rewrite (%s) without losing edits", async (mode) => {
    const { copilot, storage, investigator, ai, draft, patchCardSpy } = setupHarness();
    const editedReply = "我手动改过的内容";
    storage.updateCopilotDraft(draft.id, { editedReply, status: "failed", errorMessage: "上次发送失败" });
    vi.spyOn(investigator, "investigate").mockResolvedValue(partialResult);
    const rewrite = vi.spyOn(ai, "draftFeishuReply").mockRejectedValue(new Error("offline"));
    if (mode === "disabled") vi.spyOn(ai, "isReady").mockReturnValue(false);
    if (mode === "empty" || mode === "unchanged") {
      rewrite.mockResolvedValue({
        shouldNotify: true, urgency: "normal", summary: "", reason: "",
        suggestedReply: mode === "empty" ? "  " : draft.suggestedReply,
      });
    }
    const result = await copilot.refineDraft(draft.id, { instruction: "查下配置表", source: "web" });
    expect(result.error).toContain("已保留原稿");
    expect(result.draft).toMatchObject({
      aiSummary: partialResult.summary, suggestedReply: draft.suggestedReply, editedReply,
      status: "failed", errorMessage: "上次发送失败",
    });
    expect(JSON.stringify(patchCardSpy.mock.calls[0][1])).toContain("已保留原稿");
    if (mode === "disabled") expect(rewrite).not.toHaveBeenCalled();
  });

  it("discards a late investigation rewrite after the owner handles the draft", async () => {
    const { copilot, storage, investigator, ai, draft, patchCardSpy } = setupHarness();
    vi.spyOn(investigator, "investigate").mockResolvedValue(partialResult);
    vi.spyOn(ai, "draftFeishuReply").mockImplementation(async () => {
      await copilot.dismissDraft(draft.id);
      return { shouldNotify: true, urgency: "normal", summary: "", reason: "", suggestedReply: "迟到的回复" };
    });
    await expect(copilot.refineDraft(draft.id, { instruction: "查下配置表", source: "card" }))
      .rejects.toThrow("未覆盖原稿");
    expect(storage.getCopilotDraft(draft.id)).toMatchObject({ status: "dismissed", suggestedReply: draft.suggestedReply });
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
  });

  it("handles Bot DM direct quote-reply to a draft card with owner guard and deduplication", async () => {
    const { storage, copilot, investigator, ai, patchCardSpy, draft, recB } = setupHarness();
    const rewrite = vi.spyOn(ai, "draftFeishuReply").mockRejectedValue(new Error("unexpected rewrite"));
    const invSpy = vi.spyOn(investigator, "investigate").mockResolvedValue({
      ok: true,
      engineUsed: "openai_tools",
      projectsInspected: [{ id: recB.id, name: recB.name, rootPath: recB.rootPath }],
      summary: "已改查 Client_Demo：LayoutOptions 在客户端表管理器读取",
      analysis: "找到读取逻辑",
      locations: [],
      suggestedReply: "刚改查了下客户端代码，LayoutOptions 不拆表加字段的方案可以，我们这边配合改下读取。",
      steps: [{ tool: "find_files", argsSummary: "LayoutOptions", resultSummary: "命中 1 个文件" }],
      durationMs: 80,
    });

    // Non-owner quote-reply must be ignored
    await copilot.handleWsMessageReceive({
      sender: { sender_id: { open_id: "ou_stranger" }, sender_type: "user" },
      message: {
        message_id: "om_followup_bad",
        chat_id: "oc_bot_dm",
        chat_type: "p2p",
        parent_id: "om_card_20",
        message_type: "text",
        content: JSON.stringify({ text: "帮我查 Client_Demo" }),
      },
    });
    expect(invSpy).not.toHaveBeenCalled();

    // Owner quote-reply to the draft card -> refines draft in-place
    const ownerEvent = {
      sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
      message: {
        message_id: "om_followup_ok_1",
        chat_id: "oc_bot_dm",
        chat_type: "p2p",
        parent_id: "om_card_20",
        message_type: "text",
        content: JSON.stringify({ text: "找错了，查下 Client_Demo 工程的 LayoutOptions" }),
      },
    };
    await copilot.handleWsMessageReceive(ownerEvent);
    expect(invSpy).toHaveBeenCalledTimes(1);
    expect(invSpy.mock.calls[0][0].projectIds).toEqual([recB.id]);
    expect(patchCardSpy).toHaveBeenCalledTimes(1);
    expect(rewrite).not.toHaveBeenCalled();

    const updated = storage.getCopilotDraft(draft.id)!;
    expect(updated.suggestedReply).toContain("客户端代码");
    expect(updated.aiReason).toContain("💬 已按指示重查工程 Client_Demo");

    // Duplicate delivery (e.g. polling fallback seeing same message_id) is cleanly deduplicated
    await copilot.handleWsMessageReceive(ownerEvent);
    expect(invSpy).toHaveBeenCalledTimes(1);
  });

  it("supports contextual AI rewrite and follow-up link resolution in refineDraft", async () => {
    const { copilot, ai, linkResolver, draft } = setupHarness();
    const draftSpy = vi.spyOn(ai, "draftFeishuReply").mockResolvedValue({
      shouldNotify: true,
      urgency: "normal",
      summary: "已按用户指示直接回复测试通过",
      suggestedReply: "刚在 Windows 跑完脚本了，1000 个包 0 丢包，平均延迟 21ms。",
      suggestedReaction: "",
      reason: "改写完成",
    });

    const rewriteRes = await copilot.refineDraft(draft.id, {
      instruction: "不用查工程，直接回复他我已经在 Windows 跑完 0 丢包",
      source: "web",
    });
    expect(rewriteRes.action).toBe("rewrite");
    expect(draftSpy).toHaveBeenCalledTimes(1);
    expect(draftSpy.mock.calls[0][0].extraInstruction).toContain("上一版草稿回复");
    expect(rewriteRes.draft.suggestedReply).toContain("0 丢包");

    const linkSpy = vi.spyOn(linkResolver, "resolveLinks").mockResolvedValue({
      engineUsed: "codex_cli",
      fromCacheCount: 0,
      resolvedCount: 1,
      failedCount: 0,
      results: [
        {
          url: "https://acme.feishu.cn/docx/FollowupDoc1",
          normalizedUrl: normalizeLinkCacheKey("https://acme.feishu.cn/docx/FollowupDoc1"),
          title: "列表 LayoutOptions 字段方案",
          sourceType: "飞书云文档",
          summary: "明确新增 layout_type=1 表示 列表 模式。",
          keyPoints: ["layout_type=1 为 列表"],
          actionItems: [],
          toolUsed: "lark-cli",
          engine: "codex_cli",
          cached: false,
          ok: true,
          resolvedAt: new Date().toISOString(),
        },
      ],
    });

    const linkRes = await copilot.refineDraft(draft.id, {
      instruction: "顺便看下这个文档 https://acme.feishu.cn/docx/FollowupDoc1 再回答",
      source: "web",
    });
    expect(linkRes.action).toBe("resolve_links");
    expect(linkSpy).toHaveBeenCalledTimes(1);
    expect(linkRes.draft.aiReason).toContain("列表 LayoutOptions 字段方案");
  });
});
