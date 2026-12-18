import { describe, expect, it } from "vitest";
import { searchSettings } from "../src/web/lib/settingsSearch.js";

const targets = (text: string) => searchSettings(text, "developer").map(item => item.target);

describe("settings search", () => {
  it("distinguishes quiet hours from muted groups and qualifies results by channel", () => {
    expect(targets("免打扰").slice(0, 2).sort()).toEqual([
      "/copilot#strategy/quietHoursEnabled", "/rules#rule-quiet",
    ]);
    expect(targets("夜间免打扰")[0]).toBe("/rules#rule-quiet");
    expect(targets("微信 免打扰 开始")[0]).toBe("/rules#rule-start");
    expect(targets("飞书免打扰")[0]).toBe("/copilot#strategy/quietHoursEnabled");
    expect(targets("副驾 周末静音")[0]).toBe("/copilot#strategy/quietWeekends");
  });

  it.each([
    ["ＡＰＩ　Ｋｅｙ", "/settings#ai/ai-key"],
    ["app_secret", "/settings#feishu/app-secret"],
    ["系统 提示词 微信", "/settings#ai/ai-prompt"],
    ["副驾 系统提示词", "/copilot#capabilities/systemPrompt"],
    ["用户 OAuth", "/copilot#channels/auth"],
    ["晨报 时间", "/memory#samples/morningBriefingTime"],
    ["日常聊天 学习", "/memory#samples/learnFromChat"],
    ["飞书 口头禅", "/memory#samples/learnFromChat"],
    ["提交策略", "/ai-commands#config/commitMode"],
    ["隐私 脱敏", "/rules#rule-mask"],
    ["巡检策略", "/copilot#strategy"],
    ["后台巡检", "/copilot#inbox/autoScan"],
    ["自动巡检", "/copilot#inbox/autoScan"],
    ["专注", "/copilot#inbox/focus"],
    ["快捷操作", "/copilot#inbox/actionShortcuts"],
    ["快速回复", "/copilot#inbox/actionShortcuts"],
    ["微信 模拟演练", "/#simulate"],
  ])("maps %s to a specific field", (term, target) => {
    expect(targets(term)[0]).toBe(target);
  });

  it.each(["standard", "developer"] as const)("only indexes enabled extensions in %s mode", mode => {
    expect(searchSettings("Meego", mode)).toEqual([]);
    expect(searchSettings("bytedcli", mode)).toEqual([]);
    const all = searchSettings("", mode, true).map(link => link.target);
    expect(all.some(target => target.startsWith("/plugins#meego/"))).toBe(false);
    expect(all).not.toContain("/plugins#proposals");
    expect(searchSettings("企业扩展", mode)[0]?.target).toBe("/settings#general/enterprise-extension");
    const extensions = { bytedance: true };
    expect(searchSettings("Meego 指定空间", mode, false, extensions)[0]?.target).toBe("/plugins#meego/projectKeys");
    expect(searchSettings("", mode, true, extensions).map(link => link.target)).toContain("/plugins#proposals");
  });

  it("exposes only distinct, visible links for shortcuts and favorites", () => {
    expect(targets("   ")).toEqual([]);
    expect(targets("...")).toEqual([]);
    const all = searchSettings("", "developer", true).map(link => link.target);
    expect(new Set(all).size).toBe(all.length);
    const standard = searchSettings("", "standard", true).map(link => link.target);
    expect(standard.some(url => url.startsWith("/ai-commands"))).toBe(false);
    expect(standard).not.toContain("/memory#projects");
    expect(standard).not.toContain("/memory#samples/injectProjectsIntoDrafts");
    expect(standard).not.toContain("/memory#samples/autoInvestigateOnDraft");
    expect(searchSettings("提交策略", "standard")).toEqual([]);
  });
});
