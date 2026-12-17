import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeishuClient } from "../src/server/core/feishu.js";
import {
  extractFeishuMessageFiles,
  isReadableTextAttachment,
  parseFeishuMessageContent,
  type FeishuUserMessageItem,
} from "../src/server/core/feishuUser.js";
import {
  detectHistorySearchIntent,
  formatHistorySearchPromptBlock,
} from "../src/server/core/historySearchHelper.js";
import {
  detectNetworkProbeSuggestion,
  parsePingOutput,
  validateProbeTarget,
} from "../src/server/core/netProbe.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-enh-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P0 + P1 Copilot Enhancements", () => {
  it("extracts interactive card body text, preserves post hyperlink URLs, and filters readable text files safely", () => {
    // Post hyperlink URL preservation
    const postText = parseFeishuMessageContent(
      "post",
      JSON.stringify({
        title: "需求同步",
        content: [
          [
            { tag: "text", text: "请看 " },
            { tag: "a", text: "示例布局文档", href: "https://example.com/docs/sample-layout" },
          ],
        ],
        files: [{ file_key: "file_v3_001", file_name: "demo-ping.bat" }],
      }),
    );
    expect(postText).toContain("示例布局文档 (https://example.com/docs/sample-layout)");
    expect(postText).toContain("[文件] demo-ping.bat");

    // Interactive Card 2.0 body extraction (excludes button noise)
    const cardText = parseFeishuMessageContent(
      "interactive",
      JSON.stringify({
        schema: "2.0",
        header: { title: { tag: "plain_text", content: "导表构建失败告警" } },
        body: {
          elements: [
            { tag: "markdown", content: "**错误：** RewardTable.xlsx 第 42 行缺少 rewardId" },
            { tag: "button", text: { tag: "plain_text", content: "点我忽略" } },
          ],
        },
      }),
    );
    expect(cardText).toContain("[卡片] 导表构建失败告警");
    expect(cardText).toContain("RewardTable.xlsx 第 42 行缺少 rewardId");
    expect(cardText).not.toContain("点我忽略");

    // File extraction & safety guard
    expect(
      extractFeishuMessageFiles(
        "file",
        JSON.stringify({ file_key: "file_v3_abc", file_name: "demo-ping.bat" }),
      ),
    ).toEqual([{ fileKey: "file_v3_abc", fileName: "demo-ping.bat" }]);

    expect(isReadableTextAttachment("demo-ping.bat")).toBe(true);
    expect(isReadableTextAttachment("demo-probe.ps1")).toBe(true);
    expect(isReadableTextAttachment("error.log")).toBe(true);
    expect(isReadableTextAttachment(".env")).toBe(false);
    expect(isReadableTextAttachment("prod.env")).toBe(false);
    expect(isReadableTextAttachment("private.pem")).toBe(false);
    expect(isReadableTextAttachment("setup.exe")).toBe(false);
  });

  it("validates network probe targets strictly, detects probe suggestions, and parses Win/Unix ping outputs", () => {
    expect(validateProbeTarget("ping", "192.0.2.42").ok).toBe(true);
    expect(validateProbeTarget("dns", "api.example.com").ok).toBe(true);
    expect(validateProbeTarget("http", "https://api.example.com/health").ok).toBe(true);

    // Reject shell injection, flags, metadata, loopback HTTP, and script filenames
    expect(validateProbeTarget("ping", "-n 999 1.1.1.1").ok).toBe(false);
    expect(validateProbeTarget("ping", "192.0.2.42 && calc").ok).toBe(false);
    expect(validateProbeTarget("ping", "169.254.169.254").ok).toBe(false);
    expect(validateProbeTarget("http", "http://127.0.0.1:8787/api/config").ok).toBe(false);
    expect(validateProbeTarget("dns", "demo-ping.bat").ok).toBe(false);

    // Detection
    expect(detectNetworkProbeSuggestion("麻烦长 ping 192.0.2.42 看下丢包率")).toEqual({
      kind: "ping",
      target: "192.0.2.42",
      label: "🧪 测 ping 192.0.2.42（6包）",
    });
    expect(detectNetworkProbeSuggestion("帮我看下游戏域名解析 api.game.example.com 出来的 IP")).toEqual({
      kind: "dns",
      target: "api.game.example.com",
      label: "🧪 查 DNS 解析 api.game.example.com",
    });
    expect(detectNetworkProbeSuggestion("接口报 502 了，测一下 https://api.game.example.com/login 通不通")).toEqual({
      kind: "http",
      target: "https://api.game.example.com/login",
      label: "🧪 测接口连通 api.game.example.com",
    });
    // Must not falsely suggest probing script filenames or Feishu links
    expect(detectNetworkProbeSuggestion("[文件] demo-ping.bat 同学你运行一下脚本")).toBeNull();
    expect(detectNetworkProbeSuggestion("看下这个文档 https://project.feishu.cn/story/1")).toBeNull();

    // Ping output parsing (Windows Chinese, Windows English, POSIX)
    const zhStats = parsePingOutput(
      "正在 Ping 192.0.2.42 具有 32 字节的数据:\n" +
        "192.0.2.42 的 Ping 统计信息:\n" +
        "    数据包: 已发送 = 6，已接收 = 5，丢失 = 1 (16% 丢失)，\n" +
        "往返行程的估计时间(以毫秒为单位):\n" +
        "    最短 = 42ms，最长 = 180ms，平均 = 95ms",
    );
    expect(zhStats.sent).toBe(6);
    expect(zhStats.received).toBe(5);
    expect(zhStats.lost).toBe(1);
    expect(zhStats.lossPercent).toBe(16);
    expect(zhStats.avgMs).toBe(95);

    const unixStats = parsePingOutput(
      "PING api.example.com (93.184.216.34): 56 data bytes\n" +
        "6 packets transmitted, 6 packets received, 0.0% packet loss\n" +
        "round-trip min/avg/max/stddev = 21.4/25.8/31.2/3.1 ms",
    );
    expect(unixStats.resolvedIp).toBe("93.184.216.34");
    expect(unixStats.sent).toBe(6);
    expect(unixStats.lossPercent).toBe(0);
    expect(unixStats.avgMs).toBe(26);
  });

  it("detects history search intent conservatively and formats prompt blocks cleanly", () => {
    const hit = detectHistorySearchIntent("上次定的 V3 结算方案结论是什么？");
    expect(hit.needed).toBe(true);
    expect(hit.query).toContain("V3");

    const miss = detectHistorySearchIntent("好的收到，谢谢！");
    expect(miss.needed).toBe(false);

    const block = formatHistorySearchPromptBlock("V3", [
      {
        messageId: "om_hist_1",
        chatId: "oc_1",
        msgType: "text",
        text: "V3 结算方案确认改用新版倍率公式",
        senderId: "ou_a",
        senderType: "user",
        senderName: "策划小李",
        createdAtMs: Date.now() - 86_400_000,
        createdAtIso: new Date(Date.now() - 86_400_000).toISOString(),
        deleted: false,
        threadId: "",
      },
    ]);
    expect(block).toContain("飞书历史消息只读检索");
    expect(block).toContain("策划小李: V3 结算方案确认改用新版倍率公式");
  });

  it("reads small text attachments without false repo searches, resolves quoted parents, passes self/OS/history context, and renders probe cards", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // Register a local project with a dummy file so we can verify chat attachment doesn't falsely trigger auto-investigate
      const repoDir = makeTmpDir("cyberstar-repo-");
      fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo-server" }));
      fs.writeFileSync(path.join(repoDir, "server.ts"), "export const port = 8080;\n");
      rt.projects.addAndIndexProject({ rootPath: repoDir, name: "demo-server", aliases: ["脚本", "服务器"] });

      rt.configManager.updateFromPatch({
        ai: {
          provider: "openai",
          enabled: true,
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-test",
        },
        feishu: {
          appId: "cli_test",
          appSecret: "sec_test",
          receiveId: "ou_me",
          receiveIdType: "open_id",
        },
        feishuCopilot: {
          enableFileReading: true,
          enableHistorySearch: true,
          enableQuickNetworkProbe: true,
          reactionRecallEnabled: false,
        },
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [
          "offline_access",
          "im:chat:read",
          "im:chat.user_setting:read",
          "im:message:readonly",
          "im:message.p2p_msg:get_as_user",
          "im:message.group_msg:get_as_user",
          "search:message",
        ],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        canSearchMessagesViaOpenApi: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });

      const now = Date.now();
      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_group_ops",
          name: "网络排障群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
        },
      ]);

      // Scenario A: Chat attachment `demo-ping.bat` + follow-up text (must read file & NOT falsely run ProjectInvestigator!)
      const fileMsg: FeishuUserMessageItem = {
        messageId: "om_bat_1",
        chatId: "oc_group_ops",
        msgType: "file",
        text: "[文件] demo-ping.bat",
        senderId: "ou_demo_ops",
        senderType: "user",
        senderName: "示例同事丁",
        createdAtMs: now - 20_000,
        createdAtIso: new Date(now - 20_000).toISOString(),
        deleted: false,
        threadId: "",
        files: [{ messageId: "om_bat_1", fileKey: "file_v3_bat_1", fileName: "demo-ping.bat" }],
      };
      const askRunMsg: FeishuUserMessageItem = {
        messageId: "om_bat_2",
        chatId: "oc_group_ops",
        msgType: "text",
        text: "同学，你运行一下脚本",
        senderId: "ou_demo_ops",
        senderType: "user",
        senderName: "示例同事丁",
        createdAtMs: now - 10_000,
        createdAtIso: new Date(now - 10_000).toISOString(),
        deleted: false,
        threadId: "",
      };

      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([fileMsg, askRunMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_bat_1", false],
          ["om_bat_2", false],
        ]),
      );
      vi.spyOn(rt.feishuUser, "downloadMessageTextFile").mockResolvedValue({
        messageId: "om_bat_1",
        fileKey: "file_v3_bat_1",
        fileName: "demo-ping.bat",
        content: "@echo off\npowershell -ExecutionPolicy Bypass -File demo-probe.ps1 -Target 192.0.2.42",
        sizeBytes: 84,
        truncated: false,
      });

      const invSpy = vi.spyOn(rt.investigator, "investigate");
      const draftSpy = vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue({
        shouldNotify: true,
        urgency: "normal",
        summary: "demo-ping.bat 调用了缺失的 demo-probe.ps1（目标 192.0.2.42）",
        suggestedReply: "我看了下 demo-ping.bat，里面调用了 demo-probe.ps1，但群里还没发这个 ps1 脚本，麻烦补发一下？",
        suggestedReaction: "",
        reason: "已读取脚本内容，发现缺少依赖文件",
      });

      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.draftsCreated).toBe(1);
      expect(invSpy).not.toHaveBeenCalled();
      expect(scan1.drafts[0]?.originalText).toContain("demo-probe.ps1");
      expect(scan1.drafts[0]?.aiReason).toContain("📄 已读 1 个文本附件");

      // Verify selfName, hostPlatform, and non-duplicated recentContext were passed to draftFeishuReply
      const call1 = draftSpy.mock.calls[0]?.[0];
      expect(call1?.selfName).toBe("测试用户甲");
      expect(call1?.hostPlatform).toMatch(/^(Windows|macOS|Linux)$/);
      expect(call1?.recentContext?.length).toBe(0);

      // Verify Feishu Card 2.0 automatically includes the safe one-click `net_probe` button (since script contains ping + 192.0.2.42)
      const cardWithProbe = FeishuClient.buildCopilotDraftCard(scan1.drafts[0], "feishu", {
        enableQuickNetworkProbe: true,
      }) as { body: { elements: Array<{ tag: string; behaviors?: Array<{ value?: Record<string, unknown> }> }> } };
      const probeBtn = cardWithProbe.body.elements.find(
        (el) => el.tag === "button" && el.behaviors?.[0]?.value?.action === "net_probe",
      );
      expect(probeBtn).toBeDefined();
      expect(probeBtn?.behaviors?.[0]?.value?.kind).toBe("ping");
      expect(probeBtn?.behaviors?.[0]?.value?.target).toBe("192.0.2.42");

      // Invalid target in `net_probe` card callback must be rejected cleanly
      const badProbeResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_me" },
        action: {
          value: {
            action: "net_probe",
            kind: "ping",
            target: "192.0.2.42 && whoami",
            draftId: String(scan1.drafts[0].id),
          },
        },
      })) as { toast?: { type: string } };
      expect(badProbeResp.toast?.type).toBe("error");

      // Scenario B: Quoted parent message + group @other mention + Feishu history search
      const quotedReplyMsg: FeishuUserMessageItem = {
        messageId: "om_quote_ask",
        chatId: "oc_group_ops",
        msgType: "text",
        text: "@示例同事丁 上次定的 V3 结算方案结论是什么？",
        senderId: "ou_wang",
        senderType: "user",
        senderName: "示例同事丙",
        createdAtMs: now - 5_000,
        createdAtIso: new Date(now - 5_000).toISOString(),
        deleted: false,
        threadId: "",
        parentId: "om_old_parent_99",
        mentions: [{ key: "@_user_1", id: "ou_demo_ops", idType: "open_id", name: "示例同事丁" }],
        mentionedMe: false,
        mentionedAll: false,
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([quotedReplyMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([["om_quote_ask", false]]),
      );
      vi.spyOn(rt.feishuUser, "getMessageItems").mockResolvedValueOnce([
        {
          messageId: "om_old_parent_99",
          chatId: "oc_group_ops",
          msgType: "text",
          text: "这是上周评审的 V3 结算草稿文档",
          senderId: "ou_demo_ops",
          senderType: "user",
          senderName: "示例同事丁",
          createdAtMs: now - 7_200_000,
          createdAtIso: new Date(now - 7_200_000).toISOString(),
          deleted: false,
          threadId: "",
        },
      ]);
      vi.spyOn(rt.feishuUser, "searchMessagesAsUser").mockResolvedValueOnce([
        {
          messageId: "om_hist_hit_1",
          chatId: "oc_group_ops",
          msgType: "text",
          text: "V3 结算最终结论：沿用 V2 积分权重，上线前锁定配置",
          senderId: "ou_pm",
          senderType: "user",
          senderName: "策划负责人",
          createdAtMs: now - 3 * 86_400_000,
          createdAtIso: new Date(now - 3 * 86_400_000).toISOString(),
          deleted: false,
          threadId: "",
        },
      ]);

      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan2.draftsCreated).toBe(1);
      expect(scan2.drafts[0]?.aiReason).toContain("🔎 已查历史消息(1条)");

      const call2 = draftSpy.mock.calls[1]?.[0];
      expect(call2?.quotedMessage?.text).toContain("V3 结算草稿文档");
      expect(call2?.historyContext).toContain("沿用 V2 积分权重");
      expect(call2?.mentionHint).toContain("@示例同事丁");
      expect(call2?.mentionHint).toContain("并未 @用户本人");

      // Verify /api/copilot/drafts/:id/probe rejects unknown draft cleanly
      const probe400 = await app.request("/api/copilot/drafts/99999/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "dns", target: "example.com" }),
      });
      expect(probe400.status).toBe(400);
    } finally {
      await rt.stop();
    }
  });

  it("supports read-only git vcs_blame in LocalProjectIndex while blocking sensitive files", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const repoDir = makeTmpDir("cyberstar-blame-");

    try {
      execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "AliceDev"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "alice@example.com"], { cwd: repoDir, stdio: "ignore" });
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "src", "reward.ts"),
        "export function calcReward(x: number) {\n  return x * 2;\n}\n",
        "utf-8",
      );
      fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=topsecret\n", "utf-8");
      execFileSync("git", ["add", "src/reward.ts"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat: add reward calc"], { cwd: repoDir, stdio: "ignore" });

      const proj = rt.projects.addAndIndexProject({ rootPath: repoDir, name: "blame-demo" });
      const blame = await rt.projects.getProjectFileBlame(proj, "src/reward.ts", 1, 3);
      expect(blame.vcs).toBe("git");
      expect(blame.output).toContain("AliceDev");
      expect(blame.output).toContain("calcReward");

      await expect(rt.projects.getProjectFileBlame(proj, ".env", 1, 3)).rejects.toThrow(/安全拦截/);
    } finally {
      await rt.stop();
    }
  });
});
