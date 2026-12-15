import { describe, expect, it } from "vitest";
import { FilterConfigSchema, type NotificationEvent } from "../src/shared/schemas.js";
import { buildDisplayBody, evaluateRules, isInQuietHours } from "../src/server/core/filters.js";

function evt(sender = "同事A", body = "下午开会", subtitle = ""): NotificationEvent {
  return {
    source: "mac_wechat",
    appBundle: "com.tencent.xinWeChat",
    sender,
    subtitle,
    body,
    receivedAt: new Date().toISOString(),
    externalId: "",
  };
}

describe("rule filter engine", () => {
  it("blacklist blocks even if whitelisted and urgent", () => {
    const cfg = FilterConfigSchema.parse({
      whitelistSenders: ["测试群"],
      blacklistSenders: ["测试群"],
    });
    const res = evaluateRules(evt("测试群", "紧急通知"), cfg);
    expect(res.shouldForward).toBe(false);
    expect(res.reason).toContain("黑名单");
  });

  it("whitelist passes and bypasses overnight quiet hours", () => {
    const cfg = FilterConfigSchema.parse({
      whitelistSenders: ["老板"],
      quietHoursEnabled: true,
      quietStart: "23:00",
      quietEnd: "08:00",
    });
    const res = evaluateRules(evt("老板", "明天聊一下"), cfg, new Date(2026, 11, 15, 23, 30));
    expect(res.shouldForward).toBe(true);
    expect(res.bypassAi).toBe(true);
    expect(res.urgency).toBe("normal");
  });

  it("whitelistOnly blocks non-whitelisted senders", () => {
    const cfg = FilterConfigSchema.parse({
      whitelistOnly: true,
      whitelistSenders: ["家人"],
    });
    const res = evaluateRules(evt("路人甲", "在吗"), cfg);
    expect(res.shouldForward).toBe(false);
  });

  it("urgent keywords override muted keywords and quiet hours", () => {
    const cfg = FilterConfigSchema.parse({
      mutedKeywords: ["拍了拍"],
      urgentKeywords: ["紧急"],
      quietHoursEnabled: true,
      quietStart: "23:00",
      quietEnd: "08:00",
    });
    const res = evaluateRules(
      evt("运维值班", "拍了拍你：线上紧急告警"),
      cfg,
      new Date(2026, 11, 15, 1, 15),
    );
    expect(res.shouldForward).toBe(true);
    expect(res.urgency).toBe("high");
    expect(res.bypassAi).toBe(true);
  });

  it("muted keywords block low-value noise", () => {
    const cfg = FilterConfigSchema.parse({ mutedKeywords: ["[动画表情]"] });
    const res = evaluateRules(evt("朋友", "[动画表情]"), cfg);
    expect(res.shouldForward).toBe(false);
  });

  it("handles overnight quiet hours boundaries", () => {
    const cfg = FilterConfigSchema.parse({
      quietHoursEnabled: true,
      quietStart: "23:00",
      quietEnd: "08:00",
    });
    expect(isInQuietHours(cfg, new Date(2026, 11, 15, 23, 5))).toBe(true);
    expect(isInQuietHours(cfg, new Date(2026, 11, 16, 7, 59))).toBe(true);
    expect(isInQuietHours(cfg, new Date(2026, 11, 16, 8, 0))).toBe(false);
    expect(isInQuietHours(cfg, new Date(2026, 11, 16, 14, 0))).toBe(false);
  });

  it("masks body text when privacyMask is enabled", () => {
    const sample = evt("张三", "银行卡密码 123456");
    const maskedCfg = FilterConfigSchema.parse({ privacyMask: true });
    const rawCfg = FilterConfigSchema.parse({ privacyMask: false });

    expect(buildDisplayBody(sample, rawCfg)).toBe("银行卡密码 123456");
    const masked = buildDisplayBody(sample, maskedCfg);
    expect(masked).not.toContain("123456");
    expect(masked).toContain("隐私脱敏");

    const maskedWithAi = buildDisplayBody(sample, maskedCfg, "询问转账进度");
    expect(maskedWithAi).toContain("询问转账进度");
    expect(maskedWithAi).not.toContain("123456");
  });
});
