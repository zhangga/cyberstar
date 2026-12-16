import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeishuClient } from "../src/server/core/feishu.js";
import { splitDescriptiveAliases } from "../src/server/core/projectIndex.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-memory-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Digital Memory Core", () => {
  it("supports memory CRUD, multi-term CJK search, contact profiles, and recall preview APIs", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // Create a commitment and a global preference via HTTP API
      const c1 = await app.request("/api/memory/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "commitment",
          title: "明早 9:30 前把接口评审意见发给产品小王",
          content: "重点确认支付回调字段是否向后兼容",
          contactName: "产品小王",
          dueText: "明早 9:30 前",
          importance: "high",
          tags: ["评审", "支付"],
        }),
      });
      expect(c1.status).toBe(200);
      const j1 = (await c1.json()) as { ok: boolean; item: { id: number }; stats: { openCommitments: number } };
      expect(j1.ok).toBe(true);
      expect(j1.stats.openCommitments).toBe(1);

      await app.request("/api/memory/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "preference",
          title: "回复工作消息保持简短直接，不使用波浪号",
          importance: "normal",
        }),
      });

      // Multi-term Chinese search finds the exact commitment
      const searchRes = await app.request(
        `/api/memory/items?search=${encodeURIComponent("小王 评审")}`,
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as { items: Array<{ id: number; title: string }> };
      expect(searchJson.items.length).toBe(1);
      expect(searchJson.items[0].id).toBe(j1.item.id);

      // Upsert contact profile
      const cpRes = await app.request("/api/memory/contacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactName: "产品小王",
          chatType: "p2p",
          relationship: "产品搭档",
          tonePreference: "结论先行，直接给时间点",
          notes: "负责交易链路",
        }),
      });
      expect(cpRes.status).toBe(200);

      // Recall preview injects contact profile + global preference + matching commitment
      const previewRes = await app.request("/api/memory/recall-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderName: "产品小王",
          chatName: "产品小王",
          chatType: "p2p",
          messageText: "评审意见看完了吗？",
        }),
      });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        ok: boolean;
        promptBlock: string;
        usedMemories: number;
      };
      expect(preview.ok).toBe(true);
      expect(preview.usedMemories).toBe(2);
      expect(preview.promptBlock).toContain("产品搭档");
      expect(preview.promptBlock).toContain("接口评审意见");
      expect(preview.promptBlock).toContain("不使用波浪号");

      // Mark commitment done
      const doneRes = await app.request(`/api/memory/items/${j1.item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "done" }),
      });
      const doneJson = (await doneRes.json()) as {
        ok: boolean;
        stats: { openCommitments: number; doneCommitments: number };
      };
      expect(doneJson.ok).toBe(true);
      expect(doneJson.stats.openCommitments).toBe(0);
      expect(doneJson.stats.doneCommitments).toBe(1);
    } finally {
      await rt.stop();
    }
  });

  it("learns real reply samples, extracts commitments without duplicates, injects style into drafts, and builds daily recap card", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      const nowIso = new Date().toISOString();
      const realDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_real_mem_1",
        chatId: "oc_p2p_boss",
        chatName: "张总",
        chatType: "p2p",
        senderId: "ou_boss",
        senderName: "张总",
        originalText: "今晚前能把压测报告发我吗？",
        messageCreatedAt: nowIso,
        urgency: "high",
        aiSummary: "询问今晚前压测报告",
        aiReason: "",
        suggestedReply: "好的收到，我尽快发您哈～",
        editedReply: "收到，今晚 8 点前把压测报告发您。",
        cardMessageId: "",
        replyMessageId: "web_sent_1",
        status: "sent",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Trigger onReplySent learning (AI disabled -> deterministic heuristic extraction)
      const learned = await rt.memory.onReplySent(realDraft);
      expect(learned.learnedSample).toBe(true);
      expect(learned.extractedMemories.length).toBe(1);
      expect(learned.extractedMemories[0].category).toBe("commitment");
      expect(learned.extractedMemories[0].dueText).toContain("今晚");

      // Re-running onReplySent for the same draft must be idempotent (no duplicates)
      const learnedAgain = await rt.memory.onReplySent(realDraft);
      expect(learnedAgain.learnedSample).toBe(false);
      expect(learnedAgain.extractedMemories.length).toBe(0);

      // Verify reply sample & auto-created contact profile
      const samples = rt.storage.listReplySamples();
      expect(samples.length).toBe(1);
      expect(samples[0].wasEdited).toBe(true);
      expect(samples[0].finalReply).toBe("收到，今晚 8 点前把压测报告发您。");

      const contacts = rt.storage.listContactProfiles();
      expect(contacts.length).toBe(1);
      expect(contacts[0].contactName).toBe("张总");
      expect(contacts[0].sampleCount).toBe(1);

      // Verify Copilot drafting injects learned style sample into AI prompt
      const draftSpy = vi.spyOn(rt.ai, "draftFeishuReply");
      await rt.copilot.simulateIncomingMessage({
        chatType: "p2p",
        senderName: "张总",
        messageText: "压测数据跑出来了吗？",
        sendCard: false,
      });
      expect(draftSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          memoryContext: expect.stringContaining("今晚 8 点前把压测报告发您"),
        }),
      );

      // Bootstrap skips already-imported real drafts and simulated drafts
      const bootRes = await app.request("/api/memory/bootstrap", { method: "POST" });
      const bootJson = (await bootRes.json()) as { ok: boolean; importedSamples: number };
      expect(bootJson.ok).toBe(true);
      expect(bootJson.importedSamples).toBe(0);

      // Daily Starlight Recap Card preview & Card 2.0 schema check
      const recapRes = await app.request("/api/memory/recap/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(recapRes.status).toBe(200);
      const recapJson = (await recapRes.json()) as {
        ok: boolean;
        recap: { openCommitments: Array<{ title: string }>; todaySamplesLearned: number };
      };
      expect(recapJson.ok).toBe(true);
      expect(recapJson.recap.todaySamplesLearned).toBe(1);
      expect(recapJson.recap.openCommitments.length).toBe(1);

      const card = FeishuClient.buildMemoryRecapCard(rt.memory.buildDailyRecap(), {
        consoleUrl: "http://127.0.0.1:8787",
      }) as { schema: string; header: { title: { content: string } } };
      expect(card.schema).toBe("2.0");
      expect(card.header.title.content).toContain("今日星图复盘");
    } finally {
      await rt.stop();
    }
  });

  it("indexes local projects safely (excluding .env/secrets), matches Feishu issues, searches code locally, and blocks outside open paths", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    const mockRepo = makeTmpDir();
    fs.writeFileSync(
      path.join(mockRepo, "package.json"),
      JSON.stringify({
        name: "pay-gateway",
        description: "统一支付回调与订单对账服务",
        dependencies: { typescript: "^5.0.0" },
      }),
    );
    fs.mkdirSync(path.join(mockRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(mockRepo, "src", "payCallback.ts"),
      [
        "const INTERNAL_MAGIC = 'DO_NOT_LEAK_TO_AI';",
        "export async function notifyOrder(orderId: string) {",
        "  return { ok: true, orderId };",
        "}",
      ].join("\n"),
    );
    // Sensitive files that MUST be ignored
    fs.writeFileSync(path.join(mockRepo, ".env"), "DB_PASSWORD=super_secret_123\n");
    fs.writeFileSync(path.join(mockRepo, "prod.secrets.json"), '{"apiKey":"secret"}');

    try {
      const addRes = await app.request("/api/memory/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rootPath: mockRepo,
          aliases: ["支付网关", "订单回调"],
          boundChats: ["支付值班群"],
        }),
      });
      expect(addRes.status).toBe(200);
      const addJson = (await addRes.json()) as {
        ok: boolean;
        item: { id: number; name: string; fileCount: number; techStack: string[] };
      };
      expect(addJson.ok).toBe(true);
      expect(addJson.item.name).toBe("pay-gateway");
      expect(addJson.item.techStack).toContain("TypeScript");

      // Sensitive files must NOT be indexed
      const indexedFiles = rt.storage.listProjectFiles(addJson.item.id);
      const relPaths = indexedFiles.map((f) => f.relPath);
      expect(relPaths).toContain("src/payCallback.ts");
      expect(relPaths).not.toContain(".env");
      expect(relPaths).not.toContain("prod.secrets.json");

      // Recall preview matches bound chat + exported symbol, and NEVER leaks source code body
      const recallRes = await app.request("/api/memory/recall-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatType: "group",
          chatName: "支付值班群",
          senderName: "值班同学",
          messageText: "线上 notifyOrder 回调返回 502 了，帮忙排查一下",
        }),
      });
      expect(recallRes.status).toBe(200);
      const recallJson = (await recallRes.json()) as {
        ok: boolean;
        promptBlock: string;
        projectHint: string;
        matchedProjects: Array<{ project: { name: string }; matchedFiles: Array<{ relPath: string }> }>;
      };
      expect(recallJson.matchedProjects.length).toBe(1);
      expect(recallJson.matchedProjects[0].project.name).toBe("pay-gateway");
      expect(recallJson.matchedProjects[0].matchedFiles[0].relPath).toBe("src/payCallback.ts");
      expect(recallJson.projectHint).toContain("pay-gateway");
      expect(recallJson.promptBlock).toContain("src/payCallback.ts");
      expect(recallJson.promptBlock).not.toContain("DO_NOT_LEAK_TO_AI");
      expect(recallJson.promptBlock).not.toContain("super_secret_123");

      // Cross-project local search finds exact line number of notifyOrder
      const searchRes = await app.request(
        `/api/memory/projects/search?q=${encodeURIComponent("notifyOrder")}`,
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as {
        ok: boolean;
        items: Array<{ relPath: string; line: number; matchType: string; preview: string }>;
      };
      const lineHit = searchJson.items.find((i) => i.matchType === "content");
      expect(lineHit?.relPath).toBe("src/payCallback.ts");
      expect(lineHit?.line).toBe(2);

      // Security check: opening a path outside registered projects MUST be rejected
      const outsidePath = path.resolve(mockRepo, "..");
      const openBadRes = await app.request("/api/memory/projects/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ absPath: outsidePath, editor: "vscode" }),
      });
      expect(openBadRes.status).toBe(400);
      const openBadJson = (await openBadRes.json()) as { ok: boolean; error: string };
      expect(openBadJson.ok).toBe(false);
      expect(openBadJson.error).toContain("安全拦截");
    } finally {
      await rt.stop();
    }
  });

  it("auto-splits descriptive aliases, routes with IDF weights, and runs read-only AI tool investigation safely", async () => {
    // 1) Phrase auto-splitting
    const dsTags = splitDescriptiveAliases(["示例项目DS服务器管理工程"]);
    expect(dsTags).toContain("DS");
    expect(dsTags).toContain("DS服务器");
    expect(dsTags).toContain("服务器");
    expect(dsTags).not.toContain("工程");

    const ueTags = splitDescriptiveAliases(["示例项目UE引擎工程"]);
    expect(ueTags).toContain("UE");
    expect(ueTags).toContain("引擎");

    // 2) IDF routing + multi-step OpenAI tool-calling investigation + .env sandbox guard
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    const dsRepo = makeTmpDir();
    const clientRepo = makeTmpDir();
    fs.mkdirSync(path.join(dsRepo, "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(dsRepo, "pkg", "launcher.go"),
      [
        "package pkg",
        "// StartDS launches a dedicated game server process",
        "func StartDS(port int) error {",
        "  if port <= 0 { return errInvalidPort }",
        "  return nil",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(dsRepo, ".env"), "SECRET_KEY=must_never_be_read");
    fs.writeFileSync(path.join(clientRepo, "README.md"), "# Client\nGame client repo");

    try {
      rt.projects.addAndIndexProject({
        rootPath: dsRepo,
        name: "ds-agent",
        aliases: ["示例DS服务器管理工程"],
      });
      rt.projects.addAndIndexProject({
        rootPath: clientRepo,
        name: "game-client",
        aliases: ["示例客户端工程"],
      });

      // IDF weighting must rank ds-agent above game-client even though both share "示例"
      const routed = rt.projects.matchProjectsForMessage({
        messageText: "示例 DS 拉起失败了，port 报错",
      });
      expect(routed[0].project.name).toBe("ds-agent");

      // Configure OpenAI provider and mock a 3-turn tool loop: search_code -> read_file (.env blocked + launcher.go ok) -> final JSON
      rt.configManager.updateFromPatch({
        ai: {
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-investigator-test",
        },
      });

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: {
                          name: "search_code",
                          arguments: JSON.stringify({ project: "ds-agent", query: "StartDS" }),
                        },
                      },
                      {
                        id: "tc_2",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ project: "ds-agent", rel_path: ".env" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_3",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({
                            project: "ds-agent",
                            rel_path: "pkg/launcher.go",
                            start_line: 1,
                            end_line: 20,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "StartDS 校验 port <= 0 时返回 errInvalidPort",
                      analysis: "在 pkg/launcher.go 第 3-4 行中，StartDS 会检查端口合法性。",
                      locations: [
                        {
                          project: "ds-agent",
                          rel_path: "pkg/launcher.go",
                          line: 3,
                          reason: "DS 启动端口校验入口",
                        },
                      ],
                      suggested_reply: "看过了，pkg/launcher.go 里 StartDS 校验到 port<=0 会直接报 errInvalidPort，你确认下启动参数里的端口值。",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );

      const invRes = await app.request("/api/memory/projects/investigate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: "示例 DS 启动时 StartDS 报端口错误",
          engine: "openai_tools",
        }),
      });
      expect(invRes.status).toBe(200);
      const inv = (await invRes.json()) as {
        ok: boolean;
        summary: string;
        locations: Array<{ project: string; relPath: string; absPath: string; line: number }>;
        steps: Array<{ tool: string; resultSummary: string }>;
        suggestedReply: string;
      };
      expect(inv.ok).toBe(true);
      expect(inv.summary).toContain("errInvalidPort");
      expect(inv.locations.length).toBe(1);
      expect(inv.locations[0].relPath).toBe("pkg/launcher.go");
      expect(inv.locations[0].line).toBe(3);
      expect(inv.steps.length).toBe(3);
      // Verify .env read attempt was blocked and NEVER leaked to the LLM payload
      const secondTurnBody = String(fetchSpy.mock.calls[1][1]?.body ?? "");
      expect(secondTurnBody).toContain("安全拦截");
      expect(secondTurnBody).not.toContain("must_never_be_read");

      // 3) Auto-investigate during Copilot drafting answers directly with VCS commit info instead of generic placeholder
      fetchSpy.mockReset();
      vi.spyOn(rt.projects, "getProjectVcsLog").mockResolvedValue({
        vcs: "svn",
        output:
          "SVN 提交记录（game-client · 远端最新 HEAD，共 2 条）：\nr1033 | ci_bot | 2026-12-16 14:15 | Auto build\nr1021 | zhangsan | 2026-12-16 14:12 | Fix login crash",
        summary: "SVN 2 条提交（远端最新 HEAD）",
      });
      fetchSpy
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_vcs",
                        type: "function",
                        function: {
                          name: "vcs_log",
                          arguments: JSON.stringify({ project: "game-client", limit: 5 }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "客户端最新提交为 r1033(ci_bot)，最近人工提交为 r1021(zhangsan)",
                      analysis: "通过 SVN HEAD 提交记录查到最新两笔提交。",
                      locations: [],
                      suggested_reply:
                        "刚查了下客户端 SVN 最新提交是 r1033（ci_bot，14:15），最近一条人工提交是 zhangsan 在 14:12 提交的 r1021（Fix login crash）。",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );

      const simDraft = await rt.copilot.simulateIncomingMessage({
        chatType: "p2p",
        senderName: "产品小王",
        messageText: "客户端最新的提交是谁",
        sendCard: false,
      });
      expect(simDraft.suggestedReply).toContain("r1033");
      expect(simDraft.suggestedReply).toContain("zhangsan");
      expect(simDraft.aiReason).toContain("已自动查本地工程");
    } finally {
      await rt.stop();
    }
  });
});
