import { describe, expect, it } from "vitest";
import { FeishuConfigSchema, type NotificationEvent } from "../src/shared/schemas.js";
import { FeishuAPIError, FeishuClient } from "../src/server/core/feishu.js";

describe("FeishuClient", () => {
  it("builds red interactive card for high urgency notifications", () => {
    const evt: NotificationEvent = {
      source: "mac_wechat",
      appBundle: "com.tencent.xinWeChat",
      sender: "老板",
      subtitle: "",
      body: "马上打个电话",
      receivedAt: "2026-12-15T04:00:00.000Z",
      externalId: "mac_nc:1",
    };

    const card = FeishuClient.buildNotificationCard(evt, {
      urgency: "high",
      aiSummary: "要求立即电话沟通",
      displayBody: "马上打个电话",
      reason: "命中紧急关键词：马上",
    }) as {
      header: { template: string; title: { content: string } };
      elements: Array<{ text?: { content: string } }>;
    };

    expect(card.header.template).toBe("red");
    expect(card.header.title.content).toContain("重要微信提醒");
    const md = card.elements[0].text?.content ?? "";
    expect(md).toContain("老板");
    expect(md).toContain("要求立即电话沟通");
    expect(md).toContain("马上打个电话");
  });

  it("throws friendly FeishuAPIError when credentials are missing", async () => {
    const client = new FeishuClient(() => FeishuConfigSchema.parse({}));
    await expect(client.sendTestMessage()).rejects.toThrow(FeishuAPIError);
  });
});
