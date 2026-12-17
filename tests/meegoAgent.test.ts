import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMeegoWorkItemUrl,
  buildWatcherMql,
  computeMeegoSourceFingerprint,
  isClosedWorkItemStatus,
  parseMeegoComments,
  parseMeegoMqlItems,
  parseMeegoTodoList,
  parseMeegoWorkItemDetail,
  stripMeegoHtml,
  type MeegoCommentItem,
  type MeegoProviderClient,
  type MeegoWorkItemCandidate,
  type MeegoWorkItemDetail,
} from "../src/server/core/meegoClient.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import {
  isInsideMeegoScheduleWindow,
  isMorningDeliverTimeReached,
  MeegoAgentPlugin,
} from "../src/server/plugins/meegoAgent.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-meego-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Meego Client Parsers & Schedule Helpers", () => {
  it("parses and merges multi-node todo items, watcher MQL rows, details, and comments", () => {
    const todoEnvelope = {
      status: "success",
      data: {
        result: {
          structuredContent: {
            list: [
              {
                project_key: "pk_demo",
                project_name: "DemoSpace",
                node_info: { node_name: "后端开发" },
                state_info: { start_state_key_name: "" },
                work_item_info: {
                  work_item_id: 1001,
                  work_item_name: "优化场景分配服务",
                  work_item_type_key: "story",
                },
              },
              {
                project_key: "pk_demo",
                project_name: "DemoSpace",
                node_info: { node_name: "前端开发" },
                state_info: { start_state_key_name: "" },
                work_item_info: {
                  work_item_id: 1001,
                  work_item_name: "优化场景分配服务",
                  work_item_type_key: "story",
                },
              },
            ],
          },
        },
      },
    };
    const todos = parseMeegoTodoList(todoEnvelope);
    expect(todos).toHaveLength(1);
    expect(todos[0].workItemId).toBe("1001");
    expect(todos[0].nodeNames).toEqual(["后端开发", "前端开发"]);
    expect(todos[0].relation).toBe("assigned");

    const mql = buildWatcherMql({
      projectName: "Demo`Space",
      typeName: "缺陷",
      userKey: "10001",
      limit: 10,
    });
    expect(mql).toContain("FROM `DemoSpace`.`缺陷`");
    expect(mql).toContain("array_contains(`watchers`, '<id:10001>')");

    const mqlEnvelope = {
      status: "success",
      data: {
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                data: {
                  "1": [
                    {
                      moql_field_list: [
                        { key: "work_item_id", value: { long_value: 2002 } },
                        { key: "name", value: { string_value: "空指针崩溃排查" } },
                        {
                          key: "work_item_status",
                          value: { key_label_value_list: [{ key: "OPEN", label: "OPEN" }] },
                        },
                        { key: "updated_at", value: { string_value: "2026-12-16 18:00:00" } },
                      ],
                    },
                  ],
                },
              }),
            },
          ],
        },
      },
    };
    const watched = parseMeegoMqlItems(mqlEnvelope, {
      projectKey: "pk_demo",
      projectName: "DemoSpace",
      typeKey: "issue",
      typeName: "缺陷",
    });
    expect(watched).toHaveLength(1);
    expect(watched[0].workItemId).toBe("2002");
    expect(watched[0].relation).toBe("watched");
    expect(isClosedWorkItemStatus("CLOSED")).toBe(true);
    expect(isClosedWorkItemStatus("OPEN")).toBe(false);

    const detail = parseMeegoWorkItemDetail(
      {
        status: "success",
        data: {
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  work_item_attribute: {
                    owned_project: { key: "pk_demo", name: "DemoSpace", simple_name: "demo-space" },
                    work_item_id: "2002",
                    work_item_name: "空指针崩溃排查",
                    work_item_status: { key: "OPEN", name: "OPEN" },
                    work_item_type: { key: "issue", name: "缺陷" },
                    update_time: "2026-12-16T18:00:00+08:00",
                    role_members: [{ name: "经办人", members: [{ name: "张三" }] }],
                  },
                  work_item_fields: [
                    { key: "priority", value: { label: "P1" } },
                    { key: "description", value: "<p>堆栈报错：<code>NullPointerException</code></p>" },
                  ],
                }),
              },
            ],
          },
        },
      },
      { endpoint: "https://project.feishu.cn" },
    );
    expect(detail.priority).toBe("P1");
    expect(detail.description).toBe("堆栈报错：NullPointerException");
    expect(detail.workItemUrl).toBe("https://project.feishu.cn/demo-space/issue/detail/2002");
    expect(
      buildMeegoWorkItemUrl({
        endpoint: "https://project.feishu.cn/",
        projectSimpleName: "demo-space",
        workItemType: "issue",
        workItemId: "2002",
      }),
    ).toBe("https://project.feishu.cn/demo-space/issue/detail/2002");
    expect(stripMeegoHtml("<div>第一行<br/>第二行&amp;测试</div>")).toBe("第一行\n第二行&测试");

    const comments = parseMeegoComments({
      status: "success",
      data: {
        result: {
          comments: [
            {
              id: "c1",
              content: "<p>线上复现两次</p>",
              creator: { name: "QA同学", key: "u_qa" },
              created_at: "2026-12-16T18:10:00+08:00",
            },
          ],
        },
      },
    });
    expect(comments).toHaveLength(1);
    expect(comments[0].content).toBe("线上复现两次");

    const fp1 = computeMeegoSourceFingerprint(detail, comments);
    const fp2 = computeMeegoSourceFingerprint(detail, comments);
    const fp3 = computeMeegoSourceFingerprint(detail, [
      ...comments,
      { id: "c2", content: "补充日志", authorName: "RD", authorKey: "u_rd", createdAt: "2026-12-16T19:00:00+08:00" },
    ]);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it("evaluates cross-midnight and same-day schedule windows accurately", () => {
    expect(isInsideMeegoScheduleWindow("23:00", "07:30", new Date(2026, 11, 16, 23, 30))).toBe(true);
    expect(isInsideMeegoScheduleWindow("23:00", "07:30", new Date(2026, 11, 17, 2, 15))).toBe(true);
    expect(isInsideMeegoScheduleWindow("23:00", "07:30", new Date(2026, 11, 17, 7, 29))).toBe(true);
    expect(isInsideMeegoScheduleWindow("23:00", "07:30", new Date(2026, 11, 17, 7, 30))).toBe(false);
    expect(isInsideMeegoScheduleWindow("23:00", "07:30", new Date(2026, 11, 17, 14, 0))).toBe(false);

    expect(isInsideMeegoScheduleWindow("12:00", "14:00", new Date(2026, 11, 17, 12, 30))).toBe(true);
    expect(isInsideMeegoScheduleWindow("12:00", "14:00", new Date(2026, 11, 17, 15, 0))).toBe(false);

    expect(isMorningDeliverTimeReached("09:00", new Date(2026, 11, 17, 8, 59))).toBe(false);
    expect(isMorningDeliverTimeReached("09:00", new Date(2026, 11, 17, 9, 0))).toBe(true);
  });
});

describe("Meego Proactive Agent End-to-End Flow & Card Callbacks", () => {
  function buildMockMeegoClient(): {
    client: MeegoProviderClient;
    postedComments: Array<{ projectKey: string; workItemId: string; content: string; dryRun?: boolean }>;
  } {
    const postedComments: Array<{
      projectKey: string;
      workItemId: string;
      content: string;
      dryRun?: boolean;
    }> = [];

    const assigned: MeegoWorkItemCandidate[] = [
      {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        workItemId: "7401",
        workItemType: "issue",
        workItemTypeName: "缺陷",
        workItemName: "账单处理日志 NPE 崩溃",
        workItemStatus: "OPEN",
        updatedAt: "2026-12-16 20:00:00",
        relation: "assigned",
        nodeNames: ["后端开发"],
      },
      {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        workItemId: "7402",
        workItemType: "story",
        workItemTypeName: "需求",
        workItemName: "下季度排期对齐讨论",
        workItemStatus: "进行中",
        updatedAt: "2026-12-16 19:00:00",
        relation: "assigned",
        nodeNames: ["技术评审"],
      },
    ];

    const watched: MeegoWorkItemCandidate[] = [
      // Overlap with 7401 -> merged into relation = "both"
      {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        workItemId: "7401",
        workItemType: "issue",
        workItemTypeName: "缺陷",
        workItemName: "账单处理日志 NPE 崩溃",
        workItemStatus: "OPEN",
        updatedAt: "2026-12-16 20:00:00",
        relation: "watched",
        nodeNames: [],
      },
      // Pure watched item where user already left latest comment -> auto skipped
      {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        workItemId: "7403",
        workItemType: "issue",
        workItemTypeName: "缺陷",
        workItemName: "我刚回复过的缺陷单",
        workItemStatus: "OPEN",
        updatedAt: "2026-12-16 18:00:00",
        relation: "watched",
        nodeNames: [],
      },
    ];

    const details: Record<string, MeegoWorkItemDetail> = {
      "7401": {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        projectSimpleName: "demo-space",
        workItemId: "7401",
        workItemType: "issue",
        workItemTypeName: "缺陷",
        workItemName: "账单处理日志 NPE 崩溃",
        workItemStatus: "OPEN",
        workItemUrl: "https://project.feishu.cn/demo-space/issue/detail/7401",
        priority: "P1",
        description: "onInvoiceUpdated 在 invoice 为空时抛出 NPE",
        descriptionRaw: "onInvoiceUpdated 在 invoice 为空时抛出 NPE",
        createBy: "测试同学",
        createTime: "2026-12-16T15:00:00+08:00",
        updateTime: "2026-12-16T20:00:00+08:00",
        updatedBy: "测试同学",
        currentOperators: ["测试用户甲"],
        roleSummary: ["经办人: 测试用户甲"],
      },
      "7402": {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        projectSimpleName: "demo-space",
        workItemId: "7402",
        workItemType: "story",
        workItemTypeName: "需求",
        workItemName: "下季度排期对齐讨论",
        workItemStatus: "进行中",
        workItemUrl: "https://project.feishu.cn/demo-space/story/detail/7402",
        priority: "P2",
        description: "请各端评估 Q2 人力和排期方案",
        descriptionRaw: "请各端评估 Q2 人力和排期方案",
        createBy: "产品经理",
        createTime: "2026-12-16T14:00:00+08:00",
        updateTime: "2026-12-16T19:00:00+08:00",
        updatedBy: "产品经理",
        currentOperators: ["测试用户甲"],
        roleSummary: ["PM: 产品经理"],
      },
      "7403": {
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        projectSimpleName: "demo-space",
        workItemId: "7403",
        workItemType: "issue",
        workItemTypeName: "缺陷",
        workItemName: "我刚回复过的缺陷单",
        workItemStatus: "OPEN",
        workItemUrl: "https://project.feishu.cn/demo-space/issue/detail/7403",
        priority: "P2",
        description: "偶现超时",
        descriptionRaw: "偶现超时",
        createBy: "QA",
        createTime: "2026-12-16T10:00:00+08:00",
        updateTime: "2026-12-16T18:00:00+08:00",
        updatedBy: "测试用户甲",
        currentOperators: ["同事A"],
        roleSummary: [],
      },
    };

    const commentsMap: Record<string, MeegoCommentItem[]> = {
      "7401": [
        {
          id: "cm_1",
          content: "线上稳定复现，麻烦定位下空指针位置",
          authorName: "测试同学",
          authorKey: "u_qa",
          createdAt: "2026-12-16T20:05:00+08:00",
        },
      ],
      "7402": [],
      "7403": [
        {
          id: "cm_self",
          content: "已经定位并在修",
          authorName: "测试用户甲",
          authorKey: "u_me",
          createdAt: "2026-12-16T18:10:00+08:00",
        },
      ],
    };

    const client: MeegoProviderClient = {
      checkStatus: async () => ({
        cliAvailable: true,
        authenticated: true,
        endpoint: "https://project.feishu.cn",
        userKey: "u_me",
        userName: "测试用户甲",
        email: "demo@example.com",
        message: "已认证（测试用户甲）",
      }),
      listMyTodos: async () => assigned,
      searchProject: async () => ({
        projectKey: "pk_demo",
        projectName: "DemoSpace",
        simpleName: "demo-space",
      }),
      listWorkItemTypes: async () => [
        { typeKey: "issue", apiName: "issue", name: "缺陷", disabled: false },
        { typeKey: "story", apiName: "story", name: "需求", disabled: false },
      ],
      listWatchedWorkItems: async ({ typeKey }) => (typeKey === "issue" ? watched : []),
      getWorkItemDetail: async (_pk, id) => details[id],
      listComments: async (_pk, id) => commentsMap[id] ?? [],
      postComment: async (opts) => {
        postedComments.push({
          projectKey: opts.projectKey,
          workItemId: opts.workItemId,
          content: opts.content,
          dryRun: opts.dryRun,
        });
        return { ok: true, commentId: "cm_new_999", dryRun: Boolean(opts.dryRun) };
      },
    };

    return { client, postedComments };
  }

  it("does not probe the CLI without consent and suspends the plugin without erasing its settings", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    const app = createApp(rt);
    const { client } = buildMockMeegoClient();
    const check = vi.spyOn(rt.meegoAgent.client, "checkStatus").mockImplementation(client.checkStatus);
    const setExtension = async (bytedance: boolean) => {
      const res = await app.request("/api/config", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extensions: { bytedance } }),
      });
      expect(res.status).toBe(200);
    };
    const toggle = () => app.request("/api/plugins/meego_agent/toggle", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }),
    });
    try {
      await rt.start();
      expect(rt.plugins.get("meego_agent")).toBeUndefined();
      expect((await toggle()).status).toBe(404);
      expect((await app.request("/api/plugins/meego_agent/restart", { method: "POST" })).status).toBe(404);
      expect((await app.request("/api/meego/status?refresh=1")).status).toBe(403);
      expect((await app.request("/api/meego/scan", { method: "POST" })).status).toBe(403);
      expect((await rt.meegoAgent.getStatus({ refreshAuth: true })).authChecked).toBe(false);
      await expect(rt.meegoAgent.runScan()).rejects.toThrow("企业扩展未开启");
      expect(check).not.toHaveBeenCalled();

      await setExtension(true);
      expect(rt.plugins.get("meego_agent")).toBe(rt.meegoAgent);
      expect(await (await app.request("/api/meego/status")).json()).toMatchObject({
        authChecked: false, plugin: { enabled: false },
      });
      expect(check).not.toHaveBeenCalled();
      expect(await (await app.request("/api/meego/status?refresh=1")).json()).toMatchObject({
        authChecked: true, authenticated: true,
      });
      expect(check).toHaveBeenCalledOnce();
      rt.configManager.updateFromPatch({ meegoAgent: { scheduleMode: "manual_only", projectKeys: ["demo"] } });
      expect((await toggle()).status).toBe(200);
      expect(rt.meegoAgent.isEnabled()).toBe(true);
      await setExtension(false);
      expect(rt.meegoAgent.info()).toMatchObject({ enabled: false, state: "stopped" });
      expect(rt.configManager.config.meegoAgent).toMatchObject({ enabled: true, projectKeys: ["demo"] });
      expect((await app.request("/api/meego/proposals", { method: "DELETE" })).status).toBe(403);
      expect((await rt.meegoAgent.getStatus()).authChecked).toBe(false);
      await setExtension(true);
      expect(rt.meegoAgent.isEnabled()).toBe(true);
      expect(check).toHaveBeenCalledOnce();
    } finally {
      await rt.stop();
    }
  });

  it("discards an analysis that completes after the extension is switched off", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    rt.configManager.updateFromPatch({ extensions: { bytedance: true } });
    const { client } = buildMockMeegoClient();
    const plugin = new MeegoAgentPlugin(
      rt.configManager, rt.storage, rt.bus, rt.feishu, rt.ai, rt.projects, rt.investigator, rt.linkResolver, { client },
    );
    vi.spyOn(rt.ai, "screenMeegoWorkItem").mockResolvedValue({
      shouldAnalyze: true, needsCodeInvestigation: false, needsLinkResolution: false, riskFlags: [], reason: "demo",
    });
    vi.spyOn(rt.ai, "analyzeMeegoWorkItem").mockImplementation(async () => {
      rt.configManager.updateFromPatch({ extensions: { bytedance: false } });
      return {
        hasClearConclusion: true, confidence: "high", summary: "demo", analysis: "demo",
        evidences: [], suggestedComment: "demo", riskFlags: [],
      };
    });
    try {
      await expect(plugin.runScan({ notifyNow: true })).rejects.toThrow("企业扩展未开启");
      expect(rt.storage.listMeegoProposals()).toHaveLength(0);
    } finally {
      await rt.stop();
    }
  });

  it("scans assigned + watched items, defers morning digest, enforces owner/card guards, and publishes with AI marker", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    rt.configManager.updateFromPatch({
      extensions: { bytedance: true },
      feishu: {
        appId: "cli_test",
        appSecret: "sec_test",
        receiveId: "ou_owner_1",
        receiveIdType: "open_id",
      },
      meegoAgent: {
        enabled: true,
        includeAssigned: true,
        includeWatched: true,
        notifyMode: "morning_digest",
        appendAiGeneratedTag: true,
        aiGeneratedTagText: "[AI 辅助初判 · CyberStar]",
      },
    });

    const { client, postedComments } = buildMockMeegoClient();
    const sentCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
    const patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];

    vi.spyOn(rt.feishu, "sendCard").mockImplementation(async (card) => {
      const id = `om_meego_card_${sentCards.length + 1}`;
      sentCards.push({ messageId: id, card });
      return id;
    });
    vi.spyOn(rt.feishu, "patchCard").mockImplementation(async (messageId, card) => {
      patchedCards.push({ messageId, card });
    });

    vi.spyOn(rt.ai, "screenMeegoWorkItem").mockImplementation(async (input) => {
      if (input.workItemId === "7402") {
        return {
          shouldAnalyze: false,
          needsCodeInvestigation: false,
          needsLinkResolution: false,
          reason: "属于排期协调单，不适合自动评论",
          riskFlags: ["schedule_commitment"],
        };
      }
      return {
        shouldAnalyze: true,
        needsCodeInvestigation: false,
        needsLinkResolution: false,
        reason: "明确 NPE 崩溃缺陷，值得排查",
        riskFlags: [],
      };
    });

    vi.spyOn(rt.ai, "analyzeMeegoWorkItem").mockResolvedValue({
      hasClearConclusion: true,
      confidence: "high",
      summary: "onInvoiceUpdated 未对 invoice 判空导致 NPE",
      analysis: "调用栈显示更新回调在账单被移除后触发，invoice 引用为空。",
      evidences: [
        {
          kind: "code",
          summary: "invoice.getId() 前缺少 null 校验",
          ref: "src/billing/InvoiceLog.ts:88",
        },
      ],
      suggestedComment: "初步定位：onInvoiceUpdated (src/billing/InvoiceLog.ts:88) 未对 invoice 判空导致空指针，需补充空值保护。",
      riskFlags: [],
    });

    const plugin = new MeegoAgentPlugin(
      rt.configManager,
      rt.storage,
      rt.bus,
      rt.feishu,
      rt.ai,
      rt.projects,
      rt.investigator,
      rt.linkResolver,
      { client },
    );
    rt.copilot.registerCardActionHandler("meego_", (ctx) => plugin.handleCardAction(ctx));

    try {
      // 1. First overnight scan: merges 7401 as "both", skips 7403 (self latest comment), Stage-1 skips 7402, creates pending proposal for 7401 WITHOUT auto-publishing
      const scan1 = await plugin.runScan({ trigger: "scheduled" });
      expect(scan1.ok).toBe(true);
      expect(scan1.scannedAssigned).toBe(2);
      expect(scan1.scannedWatched).toBe(2);
      expect(scan1.candidatesTotal).toBe(3); // 7401 merged, 7402, 7403
      expect(scan1.proposalsCreated).toBe(1);
      expect(scan1.notifiedCount).toBe(0); // morning_digest defers card push!
      expect(postedComments).toHaveLength(0); // Phase 1 NEVER auto-posts to Meego

      const pending = rt.storage.listMeegoProposals({ status: "pending" });
      expect(pending).toHaveLength(1);
      expect(pending[0].workItemId).toBe("7401");
      expect(pending[0].relation).toBe("both");
      expect(pending[0].confidence).toBe("high");
      expect(pending[0].notifiedAt).toBeNull();

      // 2. Second scan with identical data -> idempotently skipped by fingerprint!
      const scan2 = await plugin.runScan({ trigger: "scheduled" });
      expect(scan2.proposalsCreated).toBe(0);
      expect(scan2.analyzedCount).toBe(0);

      // 3. Morning delivery pushes interactive confirmation card
      const delivered = await plugin.deliverPendingDigest();
      expect(delivered.ok).toBe(true);
      expect(delivered.delivered).toBe(1);
      expect(sentCards).toHaveLength(1);
      const cardMsgId = sentCards[0].messageId;

      // Verify card structure renders form & buttons properly
      const builtCard = FeishuClient.buildMeegoProposalCard(pending[0], {
        appendAiGeneratedTag: true,
        aiGeneratedTagText: "[AI 辅助初判 · CyberStar]",
      });
      expect(builtCard.schema).toBe("2.0");

      // 4. Unauthorized operator blocked by FeishuCopilotPlugin owner guard
      const deniedRes = await rt.copilot.handleCardAction({
        operator: { open_id: "ou_attacker" },
        context: { open_message_id: cardMsgId },
        action: {
          value: { action: "meego_publish", proposalId: String(pending[0].id) },
          form_value: { meego_comment: "恶意注入" },
        },
      });
      expect((deniedRes.toast as { type?: string }).type).toBe("warning");
      expect(postedComments).toHaveLength(0);

      // 5. Card message ID mismatch rejected
      const mismatchRes = await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: "om_wrong_card" },
        action: {
          value: { action: "meego_publish", proposalId: String(pending[0].id) },
          form_value: { meego_comment: "edited" },
        },
      });
      expect((mismatchRes.toast as { type?: string }).type).toBe("warning");
      expect(postedComments).toHaveLength(0);

      rt.configManager.updateFromPatch({ extensions: { bytedance: false } });
      const suspended = await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: cardMsgId },
        action: { value: { action: "meego_publish", proposalId: String(pending[0].id) } },
      });
      expect(suspended).toMatchObject({ toast: { type: "warning", content: expect.stringContaining("扩展已关闭") } });
      expect(postedComments).toHaveLength(0);
      expect(rt.storage.getMeegoProposalById(pending[0].id)?.status).toBe("pending");
      rt.configManager.updateFromPatch({ extensions: { bytedance: true } });

      // 6. Owner clicks Confirm & Publish with inline edited text -> publishes to Meego with AI tag + saves memory
      const pubRes = await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: cardMsgId },
        action: {
          value: { action: "meego_publish", proposalId: String(pending[0].id) },
          form_value: {
            meego_comment: "已定位：InvoiceLog.ts:88 缺少 invoice 判空，我稍后提单修复。",
          },
        },
      });
      expect((pubRes.toast as { type?: string }).type).toBe("success");
      expect(postedComments).toHaveLength(1);
      expect(postedComments[0].workItemId).toBe("7401");
      expect(postedComments[0].content).toContain("已定位：InvoiceLog.ts:88");
      expect(postedComments[0].content).toContain("[AI 辅助初判 · CyberStar]");

      const afterPub = rt.storage.getMeegoProposalById(pending[0].id)!;
      expect(afterPub.status).toBe("published");
      expect(afterPub.publishedCommentId).toBe("cm_new_999");

      // Double-publish is idempotent and does not write a second comment
      const dupPub = await plugin.publishProposal(pending[0].id);
      expect(dupPub.ok).toBe(true);
      expect(postedComments).toHaveLength(1);

      // Digital Memory synced the published Meego conclusion
      const memories = rt.storage.listMemories({ limit: 10 });
      expect(memories.some((m) => m.sourceRef === "meego:pk_demo:7401")).toBe(true);
      expect(patchedCards.length).toBeGreaterThanOrEqual(1);
    } finally {
      await rt.stop();
    }
  });

  it("exposes /api/meego/* routes for status, proposals, dismiss, and deletion", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    rt.configManager.updateFromPatch({ extensions: { bytedance: true } });
    await rt.start();
    const app = createApp(rt);

    try {
      const inserted = rt.storage.insertMeegoProposal({
        projectKey: "pk_api",
        projectName: "API-Space",
        projectSimpleName: "api-space",
        workItemId: "8801",
        workItemType: "issue",
        workItemTypeName: "缺陷",
        workItemName: "测试接口工单",
        workItemStatus: "OPEN",
        workItemUrl: "https://project.feishu.cn/api-space/issue/detail/8801",
        relation: "watched",
        nodeNames: [],
        priority: "P1",
        sourceFingerprint: "fp_api_1",
        confidence: "medium",
        hasClearConclusion: true,
        riskFlags: [],
        summary: "测试结论",
        analysis: "详细依据",
        evidences: [{ kind: "field", summary: "工单字段证据" }],
        suggestedComment: "测试拟评论内容",
        editedComment: "",
        status: "pending",
        cardMessageId: "",
        publishedCommentId: "",
        publishedAt: null,
        notifiedAt: null,
        engineUsed: "openai",
        durationMs: 120,
        errorMessage: "",
      });

      const listRes = await app.request("/api/meego/proposals?status=pending");
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as {
        items: Array<{ id: number; workItemId: string }>;
        counts: { pending: number };
      };
      expect(listData.items).toHaveLength(1);
      expect(listData.items[0].workItemId).toBe("8801");
      expect(listData.counts.pending).toBe(1);

      const dismissRes = await app.request(`/api/meego/proposals/${inserted.id}/dismiss`, {
        method: "POST",
      });
      expect(dismissRes.status).toBe(200);
      const dismissData = (await dismissRes.json()) as {
        ok: boolean;
        proposal: { status: string };
      };
      expect(dismissData.ok).toBe(true);
      expect(dismissData.proposal.status).toBe("dismissed");

      const delRes = await app.request(`/api/meego/proposals/${inserted.id}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      expect(rt.storage.getMeegoProposalById(inserted.id)).toBeNull();
    } finally {
      await rt.stop();
    }
  });

  it("enforces per-run, daily, candidate, pending-backlog, code-investigation, and delivery caps", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    rt.configManager.updateFromPatch({
      extensions: { bytedance: true },
      feishu: {
        appId: "cli_cap",
        appSecret: "sec_cap",
        receiveId: "ou_owner_cap",
        receiveIdType: "open_id",
      },
      meegoAgent: {
        enabled: true,
        includeAssigned: true,
        includeWatched: false,
        maxItemsPerRun: 2,
        maxDailyAnalyses: 4,
        maxCandidatesPerRun: 4,
        maxDeepInvestigationsPerRun: 1,
        maxPendingProposals: 3,
        maxCardsPerDeliver: 1,
        notifyMode: "morning_digest",
      },
    });

    const fiveTodos: MeegoWorkItemCandidate[] = [1, 2, 3, 4, 5].map((n) => ({
      projectKey: "pk_cap",
      projectName: "CapSpace",
      workItemId: String(9000 + n),
      workItemType: "issue",
      workItemTypeName: "缺陷",
      workItemName: `崩溃问题 #${n}`,
      workItemStatus: "OPEN",
      updatedAt: `2026-12-16 20:0${n}:00`,
      relation: "assigned",
      nodeNames: ["后端开发"],
    }));

    let detailCalls = 0;
    const client: MeegoProviderClient = {
      checkStatus: async () => ({
        cliAvailable: true,
        authenticated: true,
        endpoint: "https://project.feishu.cn",
        userKey: "u_cap",
        userName: "测试人",
        email: "cap@example.com",
        message: "ok",
      }),
      listMyTodos: async () => fiveTodos,
      searchProject: async () => null,
      listWorkItemTypes: async () => [],
      listWatchedWorkItems: async () => [],
      getWorkItemDetail: async (_pk, id, fb) => {
        detailCalls += 1;
        return {
          projectKey: "pk_cap",
          projectName: "CapSpace",
          projectSimpleName: "cap-space",
          workItemId: id,
          workItemType: "issue",
          workItemTypeName: "缺陷",
          workItemName: fb?.workItemName || id,
          workItemStatus: "OPEN",
          workItemUrl: `https://project.feishu.cn/cap-space/issue/detail/${id}`,
          priority: "P1",
          description: `报错详情 ${id}`,
          descriptionRaw: `报错详情 ${id}`,
          createBy: "QA",
          createTime: "2026-12-16T10:00:00+08:00",
          updateTime: "2026-12-16T20:00:00+08:00",
          updatedBy: "QA",
          currentOperators: ["测试人"],
          roleSummary: [],
        };
      },
      listComments: async () => [],
      postComment: async () => ({ ok: true, commentId: "c1", dryRun: false }),
    };

    // Mock project match & investigator to verify maxDeepInvestigationsPerRun = 1
    vi.spyOn(rt.projects, "matchProjectsForMessage").mockReturnValue([
      {
        project: {
          id: 1,
          name: "DemoRepo",
          rootPath: "/tmp/demo",
          description: "",
          techStack: [],
          gitBranch: "main",
          aliases: [],
          boundChats: [],
          fileCount: 1,
          lastIndexedAt: null,
          enabled: true,
          createdAt: "",
          updatedAt: "",
        },
        score: 10,
        reason: "matched",
        matchedFiles: [],
      },
    ]);
    const invSpy = vi.spyOn(rt.investigator, "investigate").mockResolvedValue({
      ok: true,
      engineUsed: "openai_tools",
      projectsInspected: [{ id: 1, name: "DemoRepo", rootPath: "/tmp/demo" }],
      summary: "定位到代码根因",
      analysis: "详细代码分析",
      locations: [{ project: "DemoRepo", relPath: "src/a.ts", absPath: "/tmp/demo/src/a.ts", line: 10, reason: "空指针" }],
      suggestedReply: "",
      steps: [],
      durationMs: 50,
    });
    vi.spyOn(rt.ai, "screenMeegoWorkItem").mockResolvedValue({
      shouldAnalyze: true,
      needsCodeInvestigation: true,
      needsLinkResolution: false,
      reason: "值得深查",
      riskFlags: [],
    });
    vi.spyOn(rt.ai, "analyzeMeegoWorkItem").mockResolvedValue({
      hasClearConclusion: true,
      confidence: "high",
      summary: "明确结论",
      analysis: "详细依据",
      evidences: [{ kind: "code", summary: "代码位置", ref: "src/a.ts:10" }],
      suggestedComment: "建议评论内容",
      riskFlags: [],
    });
    const sendCardSpy = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_cap_card");

    const plugin = new MeegoAgentPlugin(
      rt.configManager,
      rt.storage,
      rt.bus,
      rt.feishu,
      rt.ai,
      rt.projects,
      rt.investigator,
      rt.linkResolver,
      { client },
    );

    try {
      // Run 1: stops at maxItemsPerRun = 2 AND only runs investigator once (maxDeepInvestigationsPerRun = 1)
      const r1 = await plugin.runScan({ trigger: "scheduled" });
      expect(r1.ok).toBe(true);
      expect(r1.analyzedCount).toBe(2);
      expect(r1.deepInvestigatedCount).toBe(1);
      expect(invSpy).toHaveBeenCalledTimes(1);
      expect(r1.proposalsCreated).toBe(2);
      expect(r1.stoppedReason).toBe("max_items_per_run");

      // Run 2: analyzes 1 more item -> pending reaches maxPendingProposals (3) and stops
      const r2 = await plugin.runScan({ trigger: "scheduled" });
      expect(r2.ok).toBe(true);
      expect(r2.analyzedCount).toBe(1);
      expect(r2.proposalsCreated).toBe(1);
      expect(r2.stoppedReason).toBe("max_pending_proposals");

      // Run 3: pending backlog is now 3 == maxPendingProposals (3) -> paused before any detail fetch!
      const callsBeforeR3 = detailCalls;
      const r3 = await plugin.runScan({ trigger: "scheduled" });
      expect(r3.ok).toBe(true);
      expect(r3.analyzedCount).toBe(0);
      expect(r3.stoppedReason).toBe("max_pending_proposals");
      expect(detailCalls).toBe(callsBeforeR3);

      // Deliver digest respects maxCardsPerDeliver = 1 (sends 1 card, leaving others unnotified)
      const del1 = await plugin.deliverPendingDigest();
      expect(del1.ok).toBe(true);
      expect(del1.delivered).toBe(1);
      expect(sendCardSpy).toHaveBeenCalledTimes(1);

      // Dismiss 2 pending proposals so backlog drops to 1; next run hits maxDailyAnalyses = 4 after 1 more item
      const allPending = rt.storage.listMeegoProposals({ status: "pending" });
      await plugin.dismissProposal(allPending[0].id);
      await plugin.dismissProposal(allPending[1].id);

      const r4 = await plugin.runScan({ trigger: "scheduled" });
      expect(r4.ok).toBe(true);
      expect(r4.analyzedCount).toBe(1); // 3 + 1 == 4 == maxDailyAnalyses
      expect(r4.stoppedReason).toBe("max_daily_analyses");

      // Run 5: daily limit exhausted -> 0 analyzed
      const r5 = await plugin.runScan({ trigger: "scheduled" });
      expect(r5.analyzedCount).toBe(0);
      expect(r5.stoppedReason).toBe("max_daily_analyses");

      // Status reports todayAnalyzed = 4
      const st = await plugin.getStatus();
      expect(st.todayAnalyzed).toBe(4);

      // Verify maxCandidatesPerRun stops inspection even when daily & pending limits have room
      rt.configManager.updateFromPatch({
        meegoAgent: {
          maxDailyAnalyses: 10,
          maxCandidatesPerRun: 1,
          maxPendingProposals: 10,
        },
      });
      const r6 = await plugin.runScan({ trigger: "scheduled" });
      expect(r6.inspectedCount).toBe(1);
      expect(r6.stoppedReason).toBe("max_candidates_per_run");
    } finally {
      await rt.stop();
    }
  });
});
