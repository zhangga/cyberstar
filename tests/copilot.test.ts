import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { parseFeishuMessageContent } from "../src/server/core/feishuUser.js";
import {
  isFeishuLoginUrl,
  isFeishuMessengerUrl,
  selectBestChatMatch,
} from "../src/server/core/feishuWebSender.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-copilot-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Feishu Copilot (Phase 2)", () => {
  it("parses Feishu text, post, interactive, and file message contents cleanly", () => {
    expect(parseFeishuMessageContent("text", JSON.stringify({ text: "下午三点开会" }))).toBe(
      "下午三点开会",
    );
    expect(
      parseFeishuMessageContent(
        "post",
        JSON.stringify({
          title: "周报提醒",
          content: [[{ tag: "text", text: "请提交" }, { tag: "at", user_name: "张三" }]],
        }),
      ),
    ).toBe("周报提醒\n请提交@张三");
    expect(
      parseFeishuMessageContent("file", JSON.stringify({ file_name: "release-notes.pdf" })),
    ).toBe("[文件] release-notes.pdf");
    expect(parseFeishuMessageContent("image", "{}")).toBe("[图片]");
  });

  it("builds valid Card 2.0 interactive form card for pending drafts and locked card when sent", () => {
    const baseDraft: CopilotDraftRecord = {
      id: 7,
      feishuMessageId: "om_real_123",
      chatId: "oc_group_456",
      chatName: "研发发布群",
      chatType: "group",
      senderId: "ou_sender_1",
      senderName: "李四",
      originalText: "紧急：请确认今晚的发布单",
      messageCreatedAt: "2026-12-15T14:00:00.000Z",
      urgency: "high",
      aiSummary: "需确认今晚发布单",
      aiReason: "命中紧急关键词",
      suggestedReply: "收到，我马上核对发布单。",
      editedReply: "",
      cardMessageId: "om_card_1",
      replyMessageId: "",
      status: "pending",
      errorMessage: "",
      createdAt: "2026-12-15T14:00:01.000Z",
      updatedAt: "2026-12-15T14:00:01.000Z",
    };

    const pendingCard = FeishuClient.buildCopilotDraftCard(baseDraft, "feishu") as {
      schema: string;
      header: { template: string; title: { content: string } };
      body: { elements: Array<{ tag: string; name?: string }> };
    };
    expect(pendingCard.schema).toBe("2.0");
    expect(pendingCard.header.template).toBe("red");
    expect(pendingCard.body.elements.some((el) => el.tag === "form" && el.name === "copilot_form_7")).toBe(
      true,
    );

    const sentCard = FeishuClient.buildCopilotDraftCard(
      { ...baseDraft, status: "sent", replyMessageId: "om_reply_999" },
      "feishu",
    ) as {
      header: { template: string };
      body: { elements: Array<{ tag: string }> };
    };
    expect(sentCard.header.template).toBe("green");
    expect(sentCard.body.elements.some((el) => el.tag === "form")).toBe(false);
  });

  it("handles simulate, Web API send/dismiss/regenerate, and WSClient card.action.trigger callbacks", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // Configure app credentials + owner open_id
      await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feishu: {
            appId: "cli_test_app",
            appSecret: "sec_test_123456",
            receiveId: "ou_owner_1",
            receiveIdType: "open_id",
          },
        }),
      });

      // Status endpoint
      const stRes = await app.request("/api/copilot/status");
      expect(stRes.status).toBe(200);
      const st = (await stRes.json()) as {
        auth: { authorized: boolean; requiredScopes: string[] };
        counts: { pending: number };
        redirectCallbackUrl: string;
      };
      expect(st.auth.authorized).toBe(false);
      expect(st.auth.requiredScopes).toContain("im:message.p2p_msg:get_as_user");
      expect(st.auth.requiredScopes).not.toContain("im:message.send_as_user");
      expect(st.redirectCallbackUrl).toContain("/api/copilot/oauth/callback");

      // Web sender initial status endpoint
      const webStRes = await app.request("/api/copilot/web-sender/status");
      expect(webStRes.status).toBe(200);
      const webSt = (await webStRes.json()) as { ok: boolean; status: { state: string } };
      expect(webSt.ok).toBe(true);
      expect(webSt.status.state).toBe("closed");

      // Authorize URL generation
      const authUrlRes = await app.request("/api/copilot/oauth/authorize-url");
      expect(authUrlRes.status).toBe(200);
      const authUrlJson = (await authUrlRes.json()) as { ok: boolean; url: string };
      expect(authUrlJson.ok).toBe(true);
      expect(authUrlJson.url).toContain("accounts.feishu.cn/open-apis/authen/v1/authorize");
      expect(authUrlJson.url).toContain("cli_test_app");

      // Simulate draft #1 (without hitting live Feishu API)
      const simRes = await app.request("/api/copilot/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatType: "p2p",
          senderName: "王五",
          messageText: "紧急，帮忙看下接口文档",
          sendCard: false,
        }),
      });
      expect(simRes.status).toBe(200);
      const simJson = (await simRes.json()) as { ok: boolean; draft: CopilotDraftRecord };
      expect(simJson.ok).toBe(true);
      expect(simJson.draft.urgency).toBe("high");
      expect(simJson.draft.status).toBe("pending");

      // Non-owner callback attempt must be rejected
      const nonOwnerResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_stranger_999" },
        action: {
          name: `btn_send_${simJson.draft.id}`,
          form_value: { reply_text: "越权回复" },
        },
      })) as { toast?: { type: string } };
      expect(nonOwnerResp.toast?.type).toBe("warning");
      expect(rt.storage.getCopilotDraft(simJson.draft.id)?.status).toBe("pending");

      // Owner submits edited text via Card 2.0 form callback
      const ownerResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          name: `btn_send_${simJson.draft.id}`,
          form_value: { reply_text: "收到，10 分钟后给你确认结果！" },
        },
      })) as { toast?: { type: string }; card?: { type: string; data: { header: { template: string } } } };
      expect(ownerResp.toast?.type).toBe("success");
      expect(ownerResp.card?.data.header.template).toBe("green");

      const updated = rt.storage.getCopilotDraft(simJson.draft.id)!;
      expect(updated.status).toBe("sent");
      expect(updated.editedReply).toBe("收到，10 分钟后给你确认结果！");

      // Simulate draft #2 and dismiss via card callback
      const sim2 = await rt.copilot.simulateIncomingMessage({
        chatType: "group",
        chatName: "闲聊群",
        senderName: "赵六",
        messageText: "中午吃什么？",
        sendCard: false,
      });
      const dismissResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          value: { action: "dismiss", draftId: String(sim2.id) },
        },
      })) as { toast?: { type: string } };
      expect(dismissResp.toast?.type).toBe("info");
      expect(rt.storage.getCopilotDraft(sim2.id)?.status).toBe("dismissed");

      // Counts verify
      const listRes = await app.request("/api/copilot/drafts");
      const listJson = (await listRes.json()) as {
        items: CopilotDraftRecord[];
        counts: { total: number; sent: number; dismissed: number };
      };
      expect(listJson.counts.total).toBe(2);
      expect(listJson.counts.sent).toBe(1);
      expect(listJson.counts.dismissed).toBe(1);
    } finally {
      await rt.stop();
    }
  });

  it("scans unread P2P & group messages via user identity, groups consecutive messages, and deduplicates", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [
          "offline_access",
          "im:chat:read",
          "im:chat.user_setting:read",
          "im:message:readonly",
          "im:message.p2p_msg:get_as_user",
          "im:message.group_msg:get_as_user",
          "im:message.send_as_user",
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

      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_p2p_1",
          name: "产品小王",
          chatType: "p2p",
          p2pTargetId: "ou_wang",
          external: false,
        },
      ]);

      const now = Date.now();
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([
        {
          messageId: "om_old_read",
          chatId: "oc_p2p_1",
          msgType: "text",
          text: "早上好",
          senderId: "ou_wang",
          senderType: "user",
          senderName: "产品小王",
          createdAtMs: now - 120_000,
          createdAtIso: new Date(now - 120_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          messageId: "om_unread_1",
          chatId: "oc_p2p_1",
          msgType: "text",
          text: "在吗？",
          senderId: "ou_wang",
          senderType: "user",
          senderName: "产品小王",
          createdAtMs: now - 30_000,
          createdAtIso: new Date(now - 30_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          messageId: "om_unread_2",
          chatId: "oc_p2p_1",
          msgType: "text",
          text: "紧急：上线方案需要你确认",
          senderId: "ou_wang",
          senderType: "user",
          senderName: "产品小王",
          createdAtMs: now - 10_000,
          createdAtIso: new Date(now - 10_000).toISOString(),
          deleted: false,
          threadId: "",
        },
      ]);

      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_old_read", true],
          ["om_unread_1", false],
          ["om_unread_2", false],
        ]),
      );

      // First scan creates 1 grouped draft anchored on om_unread_2 with combined text
      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.ok).toBe(true);
      expect(scan1.unreadFound).toBe(2);
      expect(scan1.draftsCreated).toBe(1);
      expect(scan1.drafts[0].feishuMessageId).toBe("om_unread_2");
      expect(scan1.drafts[0].originalText).toContain("在吗？");
      expect(scan1.drafts[0].originalText).toContain("上线方案需要你确认");
      expect(scan1.drafts[0].urgency).toBe("high");

      // Default delivery mode ("web_browser") routes real drafts via FeishuWebSender
      const webSendSpy = vi
        .spyOn(rt.feishuWebSender, "sendMessageToChat")
        .mockResolvedValue({
          delivered: true,
          filledOnly: false,
          strategy: "sidebar_match",
          resolvedChatTitle: "产品小王",
          currentUrl: "https://acme.larkoffice.com/next/messenger/",
        });
      const sent = await rt.copilot.approveAndSendDraft(scan1.drafts[0].id, "马上确认！");
      expect(webSendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "oc_p2p_1",
          chatName: "产品小王",
          text: "马上确认！",
        }),
      );
      expect(sent.status).toBe("sent");
      expect(sent.replyMessageId).toMatch(/^web_sidebar_match_/);
    } finally {
      await rt.stop();
    }
  });

  it("validates Feishu Web URL detection and strict chat match ranking", () => {
    expect(isFeishuLoginUrl("https://accounts.feishu.cn/accounts/page/login")).toBe(true);
    expect(isFeishuLoginUrl("https://acme.larkoffice.com/next/messenger/")).toBe(false);
    expect(isFeishuMessengerUrl("https://acme.larkoffice.com/next/messenger/")).toBe(true);
    expect(isFeishuMessengerUrl("https://www.feishu.cn/messenger/")).toBe(true);
    expect(isFeishuMessengerUrl("https://accounts.larkoffice.com/login")).toBe(false);

    const best = selectBestChatMatch(
      [
        { index: 0, text: "产品小王的测试群\n最新消息" },
        { index: 1, text: "产品小王\n下午三点开会" },
      ],
      "产品小王",
    );
    expect(best?.index).toBe(1);
    expect(best?.matchType).toBe("line_exact");

    // Must not falsely match unrelated contact
    expect(
      selectBestChatMatch([{ index: 0, text: "研发架构群\n你好" }], "产品小王"),
    ).toBeNull();
  });
});
