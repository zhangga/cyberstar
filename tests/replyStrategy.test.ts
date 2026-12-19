import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AI_GENERATED_TAG,
  applyAiGeneratedTag,
  stripAiGeneratedTag,
} from "../src/shared/schemas.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import type { FeishuUserMessageItem } from "../src/server/core/feishuUser.js";
import { readProjectAgentsGuide } from "../src/server/core/projectIndex.js";
import {
  asksForProjectLookup,
  evaluateMessageAddressing,
  isUncertainOrFillerReply,
  shouldSuppressUnaddressedReply,
} from "../src/server/core/replyPolicy.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-strategy-"): string {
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

describe("Incoming links and explicit reaction recalls", () => {
  function setupRecall() {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    rt.configManager.updateFromPatch({
      ai: { provider: "openai", enabled: true, baseUrl: "https://api.example.com/v1", apiKey: "test", model: "m" },
      feishuCopilot: { reactionRecallEnabled: true, wsCallbacksEnabled: false },
      aiCommand: { enabled: false },
    });
    const now = Date.now();
    const message: FeishuUserMessageItem = {
      messageId: "om_self_question", chatId: "oc_self", msgType: "text", text: "现在活动奖励是不是没数据啊",
      senderId: "ou_me", senderName: "小林", senderType: "user", deleted: false, threadId: "",
      createdAtMs: now, createdAtIso: new Date(now).toISOString(),
    };
    const user = rt.feishuUser;
    vi.spyOn(user, "getSafeStatus").mockReturnValue({ ...user.getSafeStatus(), authorized: true, openId: "ou_me", userName: "小林" });
    vi.spyOn(user, "listUserChats").mockResolvedValue([
      { chatId: message.chatId, name: "小林", chatType: "p2p", p2pTargetId: "ou_me", external: false },
    ]);
    vi.spyOn(user, "listChatMessages").mockResolvedValue([message]);
    vi.spyOn(user, "batchQueryMessageReactions").mockResolvedValue(new Map([[message.messageId, [{
      reactionId: "react_typing", operatorId: "ou_me", operatorType: "user", emojiType: "Typing", actionTimeMs: now,
    }]]]));
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
    const sendCard = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_recall_card");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
    const respond = (data: object) => fetch.mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: JSON.stringify(data) } }],
    }));
    return { rt, message, sendCard, fetch, respond };
  }

  it("reads a bare X share before the first group recall card, even in a chat bound to a repository", async () => {
    const url = "https://x.com/SamplePilot/status/1234567890123456789?a=share&s=20";
    const { rt, fetch, respond, sendCard } = setupIncomingLink("recall", url);
    try {
      rt.storage.upsertLocalProject({
        name: "demo-server", rootPath: makeTmpDir(), description: "", aliases: [],
        techStack: [], gitBranch: "main", boundChats: ["示例讨论"], enabled: true,
      });
      fetch.mockResolvedValueOnce(Response.json({
        url: "https://twitter.com/SamplePilot/status/1234567890123456789",
        author_name: "示例作者",
        html: '<blockquote class="twitter-tweet"><p lang="zh">周五开放 A &amp; B 两个演示场景</p>作者与时间</blockquote>',
      }));
      const reply = "周五开放的两个场景可以放一起对比。";
      respond({ summary: "演示周五开放", suggested_reply: reply });
      const scan = await rt.copilot.scanUnreadMessages();
      expect(scan.reactionRecalled).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      const request = new URL(String(fetch.mock.calls[0][0]));
      expect(request.origin).toBe("https://publish.x.com");
      expect(request.searchParams.get("url")).toBe("https://twitter.com/SamplePilot/status/1234567890123456789");
      expect(fetch.mock.calls[1][1]?.body).toContain("周五开放 A & B 两个演示场景");
      expect(scan.drafts[0]).toMatchObject({ originalText: url, suggestedReply: reply, status: "pending" });
      expect(scan.drafts[0].aiReason).toContain("🔗 已解析 1 个链接");
      expect(scan.drafts[0].aiReason).not.toContain("自动查本地工程");
      expect(sendCard).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sendCard.mock.calls[0][0])).toContain(reply);
    } finally {
      await rt.stop();
    }
  });

  function setupIncomingLink(mode: "p2p" | "mention" | "group" | "recall", text = "https://news.example.org/review") {
    const setup = setupRecall();
    const { rt, message } = setup;
    const p2p = mode === "p2p";
    Object.assign(message, { text, senderId: "ou_author", senderName: "同事甲", mentionedMe: mode === "mention" });
    vi.mocked(rt.feishuUser.listUserChats).mockResolvedValue([{
      chatId: message.chatId, name: "示例讨论", chatType: p2p ? "p2p" : "group",
      p2pTargetId: p2p ? message.senderId : "", external: false,
    }]);
    vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(new Map([[message.messageId, mode === "recall"]]));
    if (mode !== "recall") vi.mocked(rt.feishuUser.batchQueryMessageReactions).mockResolvedValue(new Map());
    rt.configManager.updateFromPatch({
      aiCommand: { engine: "openai_tools" }, memory: { autoExtractCommitments: false },
    });
    return setup;
  }

  it.each(["p2p", "mention", "recall"] as const)("uses public article text on the first %s draft without a CLI", async mode => {
    const { rt, message, fetch, respond, sendCard } = setupIncomingLink(mode);
    try {
      fetch.mockResolvedValueOnce(new Response(
        "<title>试用计划</title><nav>不相关导航</nav><article><p>周三开放试用</p><script>恶意脚本</script></article>",
        { headers: { "content-type": "text/html; charset=UTF-8" } },
      ));
      respond({ suggested_reply: "周三可以试一下。", summary: "试用安排", urgency: "normal" });
      const { drafts } = await rt.copilot.scanUnreadMessages();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(String(fetch.mock.calls[0][0])).toBe(message.text);
      expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: "omit", redirect: "manual" });
      const draftPrompt = String(fetch.mock.calls[1][1]?.body);
      expect(draftPrompt).toContain("试用计划");
      expect(draftPrompt).toContain("周三开放试用");
      expect(draftPrompt).not.toMatch(/不相关导航|恶意脚本/);
      expect(drafts[0].aiReason).toContain("🔗 已解析 1 个链接");
      expect(sendCard).toHaveBeenCalledTimes(1);
    } finally {
      await rt.stop();
    }
  });

  it("only visits links on the @me message and its quoted parent in a mixed group batch", async () => {
    const { rt, message, fetch, respond } = setupIncomingLink("mention", "这个结论能用吗？");
    try {
      const quote = { ...message, mentionedMe: false, messageId: "om_source", text: "对比结果",
        links: [{ url: "https://news.example.org/source", source: "post_link" as const }] };
      const other = { ...message, mentionedMe: false, messageId: "om_other", text: "https://other.example.net/page" };
      message.parentId = quote.messageId;
      vi.mocked(rt.feishuUser.listChatMessages).mockResolvedValue([quote, other, message]);
      vi.mocked(rt.feishuUser.batchGetReadStatus).mockResolvedValue(
        new Map([[quote.messageId, true], [other.messageId, false], [message.messageId, false]]),
      );
      fetch.mockResolvedValueOnce(new Response("实测节省两秒"));
      respond({ suggested_reply: "实测能节省两秒，可以用。" });
      await rt.copilot.scanUnreadMessages();
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        quote.links[0].url, "https://api.example.com/v1/chat/completions",
      ]);
      expect(fetch.mock.calls[1][1]?.body).toContain("实测节省两秒");
    } finally {
      await rt.stop();
    }
  });

  it("keeps a forwarded card's structured link when the visible message is just a placeholder", async () => {
    const { rt, message, fetch, respond } = setupIncomingLink("recall", "[合并转发消息]");
    try {
      message.msgType = "merge_forward";
      const url = "https://news.example.org/policy";
      vi.spyOn(rt.feishuUser, "getMessageItems").mockResolvedValue([{
        ...message, msgType: "interactive", messageId: "om_card", text: "详情见卡片",
        links: [{ url, source: "card_button" }],
      }]);
      fetch.mockResolvedValueOnce(new Response("试用名额共 20 个"));
      respond({ suggested_reply: "可以先分配这 20 个名额。" });
      await rt.copilot.scanUnreadMessages();
      expect(String(fetch.mock.calls[0][0])).toBe(url);
      expect(fetch.mock.calls[1][1]?.body).toContain("试用名额共 20 个");
    } finally {
      await rt.stop();
    }
  });

  it.each(["off", "manual", "dryRun", "group"] as const)("does not visit shared pages in %s mode", async mode => {
    const { rt, fetch, respond } = setupIncomingLink(mode === "group" ? "group" : "recall");
    try {
      if (mode === "off") rt.configManager.updateFromPatch({ feishuCopilot: { enableLinkResolution: false } });
      if (mode === "manual") rt.configManager.updateFromPatch({ feishuCopilot: { autoResolveInternalLinks: false } });
      respond({ should_notify: true, suggested_reply: "周三的计划没问题。", urgency: "high" });
      await rt.copilot.scanUnreadMessages({ dryRun: mode === "dryRun" });
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(["https://api.example.com/v1/chat/completions"]);
    } finally {
      await rt.stop();
    }
  });

  it("keeps a failed public read editable, does not cache a login page, and lets the user retry without a CLI", async () => {
    const { rt, fetch, respond, sendCard } = setupIncomingLink("recall");
    try {
      fetch.mockResolvedValueOnce(new Response(
        '<title>Sign in</title><p>Sign in to continue</p><form><input type="password"></form>',
        { headers: { "content-type": "text/html" } },
      ));
      respond({ suggested_reply: "暂时没能确认内容。" });
      const { drafts: [draft] } = await rt.copilot.scanUnreadMessages();
      expect(draft.status).toBe("pending");
      expect(draft.aiReason).toContain("⚠️ 链接暂未解析");
      expect(draft.aiReason).not.toContain("已解析");
      expect(fetch.mock.calls[1][1]?.body).not.toContain("Sign in");
      expect(sendCard).toHaveBeenCalledTimes(1);

      fetch.mockResolvedValueOnce(new Response("第二批周四开放试用"));
      respond({ summary: "周四开放", suggested_reply: "那就周四试用。" });
      const retry = await rt.copilot.resolveLinksForDraft(draft.id, { skipPatchCard: true });
      expect(retry.draft.suggestedReply).toBe("那就周四试用。");
      expect(retry.draft.aiReason).not.toContain("链接暂未解析");
      expect(retry.resolvedCount).toBe(1);
      expect(fetch.mock.calls[3][1]?.body).toContain("第二批周四开放试用");
    } finally {
      await rt.stop();
    }
  });

  it.each([false, true])("retries a blank first draft on self-chat recall (should_notify=%s)", async (notify) => {
    const { rt, sendCard, respond, fetch } = setupRecall();
    try {
      respond({
        should_notify: notify, has_clear_answer: false, summary: "活动奖励是否有数据尚未确认",
        reason: "本人在自聊中提问", suggested_reply: "  ",
      });
      const reply = "还没确认奖励数据，你看的是哪一期活动？";
      respond({ suggested_reply: reply });
      const scan = await rt.copilot.scanUnreadMessages();
      expect(scan.reactionRecalled).toBe(1);
      const draft = rt.storage.getCopilotDraft(scan.drafts[0].id)!;
      expect(draft.status).toBe("pending");
      expect(draft.suggestedReply).toBe(reply);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect((await rt.copilot.scanUnreadMessages()).reactionRecalled).toBe(0);
      expect(sendCard).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sendCard.mock.calls[0][0])).toContain(`"default_value":"${reply}"`);
    } finally {
      await rt.stop();
    }
  });

  it("keeps a usable reply even when the model would not notify on the original message", async () => {
    const { rt, fetch, respond } = setupRecall();
    try {
      const reply = "你说的是本期还是上期的奖励？";
      respond({ should_notify: false, suggested_reply: reply });
      const scan = await rt.copilot.scanUnreadMessages();
      expect(scan.drafts[0].suggestedReply).toBe(reply);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await rt.stop();
    }
  });

  it("investigates data questions without punctuation and uses partial findings in the first reply", async () => {
    const { rt, fetch, respond, message } = setupRecall();
    try {
      const project = rt.storage.upsertLocalProject({
        name: "demo-server", rootPath: makeTmpDir(), description: "", aliases: ["活动奖励"],
        techStack: [], gitBranch: "main", boundChats: [], enabled: true,
      });
      const summary = "已找到奖励配置表，尚未核实有效数据行。";
      const investigate = vi.spyOn(rt.investigator, "investigate").mockResolvedValue({
        ok: true, engineUsed: "openai_tools", projectsInspected: [project], hasClearAnswer: false,
        summary, analysis: "内部排查记录", suggestedReply: "", steps: [], locations: [], durationMs: 1,
      });
      const reply = "奖励配置表找到了，还没确认里面有没有有效数据。";
      respond({ suggested_reply: reply });
      const scan = await rt.copilot.scanUnreadMessages();
      expect(investigate).toHaveBeenCalledWith(expect.objectContaining({ question: message.text, projectIds: [project.id] }));
      expect(fetch.mock.calls[0][1]?.body).toContain(summary);
      expect(fetch.mock.calls[0][1]?.body).not.toContain("内部排查记录");
      expect(scan.drafts[0]).toMatchObject({ suggestedReply: reply, aiSummary: summary, status: "pending" });
      expect(scan.drafts[0].aiReason).toContain("已自动查本地工程 demo-server");
    } finally {
      await rt.stop();
    }
  });

  it("continues a concrete local check before drafting a recall and keeps internal details out of the reply", async () => {
    const { rt, message, sendCard, respond, fetch } = setupRecall();
    try {
      rt.storage.upsertLocalProject({
        name: "demo-server", rootPath: makeTmpDir(), description: "", aliases: ["活动奖励"],
        techStack: [], gitBranch: "main", boundChats: [], enabled: true,
      });
      respond({ has_clear_answer: false, summary: "已定位配置", next_lookup: "核对奖励配置表的数据行" });
      const summary = "奖励配置有两期，无法确定现场运行的是哪一期。";
      respond({ has_clear_answer: false, summary, analysis: "内部排查记录", next_lookup: "" });
      respond({ should_notify: true, suggested_reply: "把配置表名发我下。" });
      const reply = "奖励配置有两期，现场跑的是哪一期？";
      respond({ suggested_reply: reply });

      const scan = await rt.copilot.scanUnreadMessages();
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(fetch.mock.calls[1][1]?.body).toContain("核对奖励配置表的数据行");
      expect(fetch.mock.calls[2][1]?.body).toContain(summary);
      expect(fetch.mock.calls[2][1]?.body).not.toContain("内部排查记录");
      expect(scan.drafts[0]).toMatchObject({ originalText: message.text, suggestedReply: reply, aiSummary: summary });
      expect(sendCard).toHaveBeenCalledTimes(1);
    } finally {
      await rt.stop();
    }
  });

  it.each(["empty", "offline"])("keeps the card editable if the explicit retry fails (%s)", async (mode) => {
    const { rt, fetch, respond, sendCard } = setupRecall();
    try {
      respond({ should_notify: false, suggested_reply: " " });
      if (mode === "empty") respond({ suggested_reply: "  " });
      const { drafts } = await rt.copilot.scanUnreadMessages();
      expect(drafts[0].suggestedReply.trim()).not.toBe("");
      expect(drafts[0].suggestedReply).not.toContain("补充");
      expect(drafts[0].aiReason).toContain("兜底");
      expect(sendCard).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await rt.stop();
    }
  });
});

describe("Reply Strategy Optimizations (Silence Policy, Project AGENTS.md, AI Marker Switch)", () => {
  it("distinguishes lookup requests from verified facts and actual runtime questions", () => {
    expect(asksForProjectLookup("能提供一下按键对应的协议名吗？")).toBe(true);
    expect(asksForProjectLookup("代码入口发我下。")).toBe(true);
    expect(asksForProjectLookup("协议名由服务端提供，客户端沿用旧值。")).toBe(false);
    expect(asksForProjectLookup("不用再发我代码入口，已经定位到了。")).toBe(false);
    expect(asksForProjectLookup("旧版协议名没变，现场实际装的哪个版本？")).toBe(false);
    expect(asksForProjectLookup("你能发下现场日志吗？")).toBe(false);
  });

  it("handles AI-generated tag application and stripping idempotently", () => {
    expect(applyAiGeneratedTag("好的，已完成处理。", { enabled: true })).toBe(
      `好的，已完成处理。\n${DEFAULT_AI_GENERATED_TAG}`,
    );
    expect(applyAiGeneratedTag("好的，已完成处理。", { enabled: false })).toBe("好的，已完成处理。");
    expect(
      applyAiGeneratedTag("好的，已完成处理。", {
        enabled: true,
        tagText: "（由 AI 辅助生成）",
      }),
    ).toBe("好的，已完成处理。\n（由 AI 辅助生成）");

    // Idempotent: never double-append
    const once = applyAiGeneratedTag("查到在第 12 行。", { enabled: true });
    expect(applyAiGeneratedTag(once, { enabled: true })).toBe(once);

    // Clean stripping for memory style learning
    expect(stripAiGeneratedTag(once)).toBe("查到在第 12 行。");
    expect(
      stripAiGeneratedTag("查到在第 12 行。\n（由 AI 辅助生成）", "（由 AI 辅助生成）"),
    ).toBe("查到在第 12 行。");
  });

  it("evaluates message addressing accurately and detects uncertain/filler non-answers", () => {
    // P2P is always addressed directly
    expect(
      evaluateMessageAddressing({
        chatType: "p2p",
        messages: [{ text: "周末有空吗？" }],
        selfOpenId: "ou_me",
        selfName: "测试用户甲",
      }).explicitlyAddressedToMe,
    ).toBe(true);

    // Group: @me, quoted self, or called by name -> addressed
    expect(
      evaluateMessageAddressing({
        chatType: "group",
        messages: [{ text: "@测试用户甲 看下这个", mentionedMe: true }],
        selfOpenId: "ou_me",
        selfName: "测试用户甲",
      }).explicitlyAddressedToMe,
    ).toBe(true);
    expect(
      evaluateMessageAddressing({
        chatType: "group",
        messages: [{ text: "具体哪一步报错？" }],
        selfOpenId: "ou_me",
        selfName: "测试用户甲",
        quotedMessage: { senderName: "我", text: "刚跑了下导表", isSelf: true },
      }).explicitlyAddressedToMe,
    ).toBe(true);
    expect(
      evaluateMessageAddressing({
        chatType: "group",
        messages: [{ text: "测试用户甲 这个脚本参数怎么传？" }],
        selfOpenId: "ou_me",
        selfName: "测试用户甲",
      }).explicitlyAddressedToMe,
    ).toBe(true);

    // Group: open question or @other -> NOT explicitly addressed
    const openGroup = evaluateMessageAddressing({
      chatType: "group",
      messages: [{ text: "谁知道新活动的策划案放哪了吗？" }],
      selfOpenId: "ou_me",
      selfName: "测试用户甲",
    });
    expect(openGroup.explicitlyAddressedToMe).toBe(false);
    expect(openGroup.mentionsOnlyOthers).toBe(false);

    const otherMention = evaluateMessageAddressing({
      chatType: "group",
      messages: [
        {
          text: "@示例同事丁 线上报错看下",
          mentions: [{ key: "@_user_1", id: "ou_demo_ops", idType: "open_id", name: "示例同事丁" }],
        },
      ],
      selfOpenId: "ou_me",
      selfName: "测试用户甲",
    });
    expect(otherMention.explicitlyAddressedToMe).toBe(false);
    expect(otherMention.mentionsOnlyOthers).toBe(true);

    // Uncertain / filler detection
    expect(isUncertainOrFillerReply("")).toBe(true);
    expect(isUncertainOrFillerReply("收到，我先看一下，稍后回复你。")).toBe(true);
    expect(isUncertainOrFillerReply("收到，我这边跟进一下。")).toBe(true);
    expect(isUncertainOrFillerReply("这个我不太清楚，可以问下其他同学。")).toBe(true);
    expect(isUncertainOrFillerReply("暂未找到相关配置，需要再确认一下。")).toBe(true);

    // Concrete answers must NOT be flagged as filler
    expect(
      isUncertainOrFillerReply("查到在 pkg/launcher.go:3，port<=0 会直接返回 errInvalidPort。"),
    ).toBe(false);
    expect(
      isUncertainOrFillerReply(
        "我看了下 demo-ping.bat，里面调用了 demo-probe.ps1，但群里还没发这个脚本。",
      ),
    ).toBe(false);
    expect(
      isUncertainOrFillerReply("按项目约定，导表请统一执行 ./gradlew exportConfig，不要手动改 json。"),
    ).toBe(false);

    // Combined policy check
    expect(
      shouldSuppressUnaddressedReply({
        explicitlyAddressedToMe: false,
        allowSilentSkip: true,
        shouldNotify: true,
        hasClearAnswer: false,
        suggestedReply: "收到，我先看一下。",
      }).suppress,
    ).toBe(true);
    expect(
      shouldSuppressUnaddressedReply({
        explicitlyAddressedToMe: false,
        allowSilentSkip: true,
        shouldNotify: true,
        hasClearAnswer: true,
        suggestedReply: "按项目约定，导表执行 ./gradlew exportConfig 即可。",
      }).suppress,
    ).toBe(false);
  });

  it("suppresses unaddressed group messages without clear answers while still answering when clear evidence exists", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      const repoDir = makeTmpDir("cyberstar-agents-repo-");
      fs.writeFileSync(
        path.join(repoDir, "package.json"),
        JSON.stringify({ name: "aurora-ds", description: "示例战斗服服务" }),
      );
      fs.writeFileSync(
        path.join(repoDir, "AGENTS.md"),
        [
          "# aurora-ds 工程指南",
          "",
          "## 启动与端口约定",
          "- 示例战斗服默认监听 UDP 端口 `19088`，压测环境需通过 `--ds-port=19088` 指定。",
          "- 导表校验统一运行 `npm run check:tables`，不要手工改生成的 JSON。",
          "- 故障排查联系人：网络层找李明，匹配服找王强。",
        ].join("\n"),
        "utf-8",
      );
      rt.projects.addAndIndexProject({
        rootPath: repoDir,
        name: "aurora-ds",
        aliases: ["示例战斗服", "DS"],
        boundChats: ["示例研发群"],
      });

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
          reactionRecallEnabled: false,
          wsCallbacksEnabled: false,
          // Simulate a legacy saved system prompt without `has_clear_answer`
          systemPrompt: "你是旧版飞书副驾提示词，请返回 JSON。",
        },
        memory: {
          autoInvestigateOnDraft: false,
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
        ],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });

      vi.spyOn(rt.feishu, "verifyBot").mockResolvedValue({ ok: true, botOpenId: "ou_bot" });
      const sendCardSpy = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_card_sent_1");
      const now = Date.now();

      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_group_1",
          name: "示例研发群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
        },
      ]);

      // Case 1: Unaddressed group message & model has NO clear answer (even tries to emit filler with should_notify=true)
      const unaddressedUnknown: FeishuUserMessageItem = {
        messageId: "om_group_unknown_1",
        chatId: "oc_group_1",
        msgType: "text",
        text: "大家知道行政明天团建大巴几点发车吗？",
        senderId: "ou_colleague",
        senderType: "user",
        senderName: "策划小李",
        createdAtMs: now - 15_000,
        createdAtIso: new Date(now - 15_000).toISOString(),
        deleted: false,
        threadId: "",
        mentionedMe: false,
        mentionedAll: false,
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValueOnce([unaddressedUnknown]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValueOnce(
        new Map([["om_group_unknown_1", false]]),
      );

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    should_notify: true,
                    has_clear_answer: false,
                    urgency: "normal",
                    summary: "询问团建大巴发车时间",
                    suggested_reply: "这个我不太清楚，等行政同步一下。",
                    suggested_reaction: "OnIt",
                    reason: "暂不清楚发车时间",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: false });
      expect(scan1.skippedByAi).toBe(1);
      expect(scan1.drafts[0]?.status).toBe("dismissed");
      expect(scan1.drafts[0]?.suggestedReply).toBe("");
      expect(scan1.drafts[0]?.suggestedReaction).toBe("");
      expect(sendCardSpy).not.toHaveBeenCalled();

      // Verify legacy custom system prompt received REPLY_STRATEGY_PROMPT_EXTENSION & AGENTS.md was injected!
      const reqBody1 = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(reqBody1.messages[0].content).toContain("has_clear_answer");
      expect(reqBody1.messages[0].content).toContain("AGENTS.md");
      expect(reqBody1.messages[1].content).toContain("是否明确问我: 否");
      expect(reqBody1.messages[1].content).toContain("aurora-ds/AGENTS.md");
      expect(reqBody1.messages[1].content).toContain("19088");

      // Case 2: Unaddressed group message, BUT we DO have a clear answer from AGENTS.md -> notify & push card!
      const unaddressedKnown: FeishuUserMessageItem = {
        messageId: "om_group_known_2",
        chatId: "oc_group_1",
        msgType: "text",
        text: "谁记得战斗服压测默认监听哪个 UDP 端口？",
        senderId: "ou_colleague",
        senderType: "user",
        senderName: "测试小陈",
        createdAtMs: now - 10_000,
        createdAtIso: new Date(now - 10_000).toISOString(),
        deleted: false,
        threadId: "",
        mentionedMe: false,
        mentionedAll: false,
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValueOnce([unaddressedKnown]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValueOnce(
        new Map([["om_group_known_2", false]]),
      );
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    should_notify: true,
                    has_clear_answer: true,
                    urgency: "normal",
                    summary: "询问战斗服默认 UDP 监听端口",
                    suggested_reply: "示例战斗服默认监听 UDP 端口 19088，压测传 --ds-port=19088 就行。",
                    suggested_reaction: "",
                    reason: "AGENTS.md 中有明确端口约定",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: false });
      expect(scan2.skippedByAi).toBe(0);
      expect(scan2.drafts[0]?.status).toBe("pending");
      expect(scan2.drafts[0]?.suggestedReply).toContain("19088");
      expect(scan2.drafts[0]?.aiReason).toContain("📖 已参考 aurora-ds/AGENTS.md");
      expect(sendCardSpy).toHaveBeenCalledTimes(1);

      // Case 3: Auto-investigate runs on unaddressed group question & returns has_clear_answer: false -> suppress without calling draftFeishuReply!
      rt.configManager.updateFromPatch({ memory: { autoInvestigateOnDraft: true } });
      const unaddressedInvMiss: FeishuUserMessageItem = {
        messageId: "om_group_inv_miss_3",
        chatId: "oc_group_1",
        msgType: "text",
        text: "@王强 线上活动奖励配置怎么没生效？",
        senderId: "ou_colleague",
        senderType: "user",
        senderName: "策划小李",
        createdAtMs: now - 5_000,
        createdAtIso: new Date(now - 5_000).toISOString(),
        deleted: false,
        threadId: "",
        mentions: [{ key: "@_user_1", id: "ou_wang", idType: "open_id", name: "王强" }],
        mentionedMe: false,
        mentionedAll: false,
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValueOnce([unaddressedInvMiss]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValueOnce(
        new Map([["om_group_inv_miss_3", false]]),
      );
      vi.spyOn(rt.investigator, "investigate").mockResolvedValueOnce({
        ok: true,
        engineUsed: "openai_tools",
        projectsInspected: [{ id: 1, name: "aurora-ds", rootPath: repoDir }],
        hasClearAnswer: false,
        summary: "未在 aurora-ds 工程中找到活动奖励配置相关代码",
        analysis: "搜索无命中",
        locations: [],
        suggestedReply: "",
        steps: [],
        durationMs: 120,
      });
      const draftSpy = vi.spyOn(rt.ai, "draftFeishuReply");

      const scan3 = await rt.copilot.scanUnreadMessages({ dryRun: false });
      expect(scan3.skippedByAi).toBe(1);
      expect(scan3.drafts[0]?.status).toBe("dismissed");
      expect(scan3.drafts[0]?.suggestedReply).toBe("");
      expect(draftSpy).not.toHaveBeenCalled();
      expect(sendCardSpy).toHaveBeenCalledTimes(1); // still 1, no card sent for Case 3
    } finally {
      await rt.stop();
    }
  });

  it("matches projects via AGENTS.md keywords, injects AGENTS.md into Recall/Investigator/AiCommand, and redacts secrets", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      const repoDir = makeTmpDir("cyberstar-guide-");
      fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "nebula-tools" }));
      fs.writeFileSync(
        path.join(repoDir, "AGENTS.md"),
        [
          "# Nebula Tools 指南",
          "星云导表校验器采用 `NebulaSchemaValidator` 进行字段检查。",
          "如遇到导出失败，请先执行 `npm run sync:schema`。",
          "示例泄露防御：api_key=sk-1234567890abcdefghijklmnop",
        ].join("\n"),
        "utf-8",
      );

      const guide = readProjectAgentsGuide(repoDir);
      expect(guide).not.toBeNull();
      expect(guide?.fileName).toBe("AGENTS.md");
      expect(guide?.content).toContain("NebulaSchemaValidator");
      expect(guide?.content).not.toContain("sk-1234567890abcdefghijklmnop");

      rt.projects.addAndIndexProject({ rootPath: repoDir, name: "nebula-tools" });

      // Match purely from AGENTS.md content (message does NOT contain "nebula-tools" or boundChat)
      const recallRes = await app.request("/api/memory/recall-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatType: "p2p",
          senderName: "同事甲",
          chatName: "同事甲",
          messageText: "星云导表校验器 NebulaSchemaValidator 报错怎么处理？",
        }),
      });
      expect(recallRes.status).toBe(200);
      const recallJson = (await recallRes.json()) as {
        matchedProjects: Array<{ project: { name: string }; reason: string }>;
        projectAgentsContext: string;
        agentsGuideProjects: string[];
      };
      expect(recallJson.matchedProjects.length).toBe(1);
      expect(recallJson.matchedProjects[0].project.name).toBe("nebula-tools");
      expect(recallJson.matchedProjects[0].reason).toContain("AGENTS.md");
      expect(recallJson.agentsGuideProjects).toEqual(["nebula-tools"]);
      expect(recallJson.projectAgentsContext).toContain("npm run sync:schema");

      // Works even when memory.enabled is false (FeishuCopilot falls back to projectIndex)
      rt.configManager.updateFromPatch({
        memory: { enabled: false, injectProjectsIntoDrafts: true },
        ai: {
          provider: "openai",
          enabled: true,
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-test",
        },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    should_notify: true,
                    has_clear_answer: true,
                    urgency: "normal",
                    summary: "导表校验器报错处理",
                    suggested_reply: "先跑一下 npm run sync:schema 再重试导表。",
                    suggested_reaction: "",
                    reason: "参考了 nebula-tools/AGENTS.md",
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
        senderName: "同事甲",
        messageText: "NebulaSchemaValidator 导出失败怎么办？",
        sendCard: false,
      });
      expect(simDraft.aiReason).toContain("📖 已参考 nebula-tools/AGENTS.md");
      const simReq = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(simReq.messages[1].content).toContain("nebula-tools/AGENTS.md");

      // ProjectInvestigator also injects AGENTS.md into initial prompt
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    has_clear_answer: true,
                    summary: "根据 AGENTS.md 执行 npm run sync:schema",
                    analysis: "AGENTS.md 明确说明导出失败先跑 npm run sync:schema。",
                    locations: [],
                    suggested_reply: "先执行 npm run sync:schema 同步后再导出即可。",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const invRes = await rt.investigator.investigate({
        question: "NebulaSchemaValidator 报错怎么处理？",
        engine: "openai_tools",
      });
      expect(invRes.ok).toBe(true);
      expect(invRes.hasClearAnswer).toBe(true);
      const invReq = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(invReq.messages[1].content).toContain('<project_agents_md project="nebula-tools">');
      expect(invReq.messages[1].content).toContain("npm run sync:schema");

      // AiCommandRunner also injects AGENTS.md into execution prompt (openai_tools engine)
      rt.configManager.updateFromPatch({ aiCommand: { engine: "openai_tools" } });
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "已按 AGENTS.md 定位导表校验步骤",
                    analysis: "AGENTS.md 指出需先执行 npm run sync:schema。",
                    verification: "只读核查",
                    commit_message: "",
                    suggested_chat_reply: "先运行 npm run sync:schema 同步后再试。",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const createdCmd = await rt.aiCommands.enqueueCommand({
        feishuMessageId: "om_aicmd_agents_1",
        sourceChannel: "console",
        chatId: "oc_bot_dm",
        chatName: "CyberStar",
        chatType: "p2p",
        isBotDm: true,
        rawText: "/ai 看下 nebula-tools 的 NebulaSchemaValidator 导表规范",
        explicitTaskMode: "code",
        sendCard: false,
      });
      expect(createdCmd).not.toBeNull();
      // Wait for async execution chain to settle
      for (let i = 0; i < 40; i++) {
        const cur = rt.storage.getAiCommand(createdCmd!.id);
        if (cur && cur.status !== "queued" && cur.status !== "running") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const aiCmdReq = JSON.parse(String(fetchSpy.mock.calls[2][1]?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(aiCmdReq.messages[0].content).toContain("AGENTS.md");
      expect(aiCmdReq.messages[1].content).toContain('<project_agents_md project="nebula-tools">');
      expect(aiCmdReq.messages[1].content).toContain("npm run sync:schema");
    } finally {
      await rt.stop();
    }
  });

  it("appends AI-generated marker by default on replies, respects toggle & custom tag, and strips marker from memory samples", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // Default is ON
      expect(rt.configManager.config.feishuCopilot.appendAiGeneratedTag).toBe(true);
      expect(rt.configManager.config.feishuCopilot.aiGeneratedTagText).toBe(DEFAULT_AI_GENERATED_TAG);

      const nowIso = new Date().toISOString();
      const draft1 = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_tag_test_1",
        chatId: "oc_p2p_tag",
        chatName: "同事甲",
        chatType: "p2p",
        senderId: "ou_a",
        senderName: "同事甲",
        originalText: "明天几点评审？",
        messageCreatedAt: nowIso,
        urgency: "normal",
        aiSummary: "询问评审时间",
        aiReason: "单聊提问",
        suggestedReply: "明天下午 3 点准时开始。",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Card 2.0 reflects AI marker hint when enabled
      const cardOn = FeishuClient.buildCopilotDraftCard(draft1, "feishu", {
        appendAiGeneratedTag: true,
        aiGeneratedTagText: "[AI 生成]",
      });
      expect(JSON.stringify(cardOn)).toContain("发送时自动附带 [AI 生成]");

      const cardOff = FeishuClient.buildCopilotDraftCard(draft1, "feishu", {
        appendAiGeneratedTag: false,
      });
      expect(JSON.stringify(cardOff)).not.toContain("发送时自动附带");

      const webSendSpy = vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockResolvedValue({
        delivered: true,
        filledOnly: false,
        strategy: "sidebar_match",
        resolvedChatTitle: "同事甲",
        currentUrl: "https://www.feishu.cn/messenger/",
      });

      // 1) Send with default switch ON -> appends [AI 生成]
      const sent1 = await rt.copilot.approveAndSendDraft(draft1.id);
      expect(webSendSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          text: `明天下午 3 点准时开始。\n${DEFAULT_AI_GENERATED_TAG}`,
        }),
      );
      expect(sent1.editedReply).toBe(`明天下午 3 点准时开始。\n${DEFAULT_AI_GENERATED_TAG}`);

      // Wait a tick for async memory learning & verify marker was stripped from reply_samples and wasEdited is false
      await new Promise((r) => setTimeout(r, 30));
      const samples = rt.storage.listReplySamples();
      expect(samples.length).toBe(1);
      expect(samples[0].finalReply).toBe("明天下午 3 点准时开始。");
      expect(samples[0].wasEdited).toBe(false);

      // 2) Turn switch OFF via PUT /api/config -> sends clean reply without marker
      const putOff = await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feishuCopilot: { appendAiGeneratedTag: false } }),
      });
      expect(putOff.status).toBe(200);

      const draft2 = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_tag_test_2",
        chatId: "oc_p2p_tag",
        chatName: "同事甲",
        chatType: "p2p",
        senderId: "ou_a",
        senderName: "同事甲",
        originalText: "收到文档了吗？",
        messageCreatedAt: nowIso,
        urgency: "normal",
        aiSummary: "确认文档",
        aiReason: "单聊",
        suggestedReply: "收到了，我看下。",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const sent2 = await rt.copilot.approveAndSendDraft(draft2.id);
      expect(webSendSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: "收到了，我看下。" }),
      );
      expect(sent2.editedReply).toBe("收到了，我看下。");

      // 3) Re-enable with custom tag -> applies to /ai notifyLinkedChat as well
      await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feishuCopilot: {
            appendAiGeneratedTag: true,
            aiGeneratedTagText: "（AI 辅助回复）",
          },
        }),
      });
      const cmd = rt.storage.insertAiCommand({
        feishuMessageId: "om_cmd_tag_1",
        sourceChannel: "console",
        chatId: "oc_bot_dm",
        chatName: "CyberStar",
        chatType: "p2p",
        isBotDm: true,
        parentMessageId: "",
        linkedDraftId: 0,
        linkedChatId: "oc_group_dev",
        linkedChatName: "研发群",
        linkedChatType: "group",
        linkedSenderName: "同事乙",
        rawText: "/ai 修复编译问题",
        instruction: "修复编译问题",
        taskMode: "code",
        engine: "codex_cli",
        commitMode: "confirm_before_commit",
        directCommitRequested: false,
        projectId: 0,
        projectName: "",
        projectRootPath: "",
        vcsType: "none",
        vcsBranch: "",
        status: "completed",
        summary: "已修复",
        analysis: "",
        verification: "",
        commitMessage: "",
        suggestedChatReply: "已修复并验证通过。",
        changedFiles: [],
        diffPreview: "",
        actionPlan: null,
        actionExecuted: false,
        actionUserNote: "",
        actionExecutionResult: "",
        agentSessionId: "",
        turnCount: 1,
        progressLog: "",
        commitHash: "",
        pushed: false,
        replySent: false,
        cardMessageId: "",
        errorMessage: "",
        durationMs: 100,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      await expect(rt.aiCommands.notifyLinkedChat(cmd.id, " ")).rejects.toThrow("回复内容不能为空");
      webSendSpy.mockResolvedValueOnce({
        delivered: false, filledOnly: true, strategy: "test", resolvedChatTitle: "研发群", currentUrl: "",
      });
      const staging = rt.aiCommands.notifyLinkedChat(cmd.id);
      await expect(rt.aiCommands.notifyLinkedChat(cmd.id)).rejects.toThrow(/正在同步|已填入/);
      const staged = await staging;
      expect(staged).toMatchObject({ replySent: false, replyFilled: true });
      expect(rt.storage.getAiCommand(cmd.id)).toMatchObject({ replySent: false, replyFilled: true });
      const card = JSON.stringify(FeishuClient.buildAiCommandCard(staged, "feishu"));
      expect(card).toContain("已填入");
      expect(card).not.toContain("btn_aicmd_reply_");
      const reload = await app.request("/api/ai-commands/" + cmd.id);
      expect(await reload.json()).toMatchObject({ item: { replySent: false, replyFilled: true } });
      const sendCount = webSendSpy.mock.calls.length;
      await expect(rt.aiCommands.notifyLinkedChat(cmd.id)).rejects.toThrow("已填入");
      expect(webSendSpy).toHaveBeenCalledTimes(sendCount);

      const other = rt.storage.insertAiCommand({ ...cmd, feishuMessageId: "om_cmd_tag_2" });
      const notified = await rt.aiCommands.notifyLinkedChat(other.id);
      expect(notified.replySent).toBe(true);
      expect(notified.replyFilled).toBe(false);
      await expect(rt.aiCommands.notifyLinkedChat(other.id)).rejects.toThrow("已同步");
      expect(webSendSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: "已修复并验证通过。\n（AI 辅助回复）" }),
      );
      expect(notified.suggestedChatReply).toBe("已修复并验证通过。\n（AI 辅助回复）");
    } finally {
      await rt.stop();
    }
  });
});
