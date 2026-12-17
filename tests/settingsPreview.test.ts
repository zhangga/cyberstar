import { describe, expect, it, vi } from "vitest";
import { FeishuClient } from "../src/server/core/feishu.js";
import type { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import { AppConfigSchema, type FeishuConfig } from "../src/shared/schemas.js";

describe("Feishu settings preview", () => {
  it("tests the current form and retains saved credentials only for the same application", async () => {
    const config = AppConfigSchema.parse({
      feishu: { appId: "cli_saved", appSecret: "secret", receiveId: "ou_saved" },
    });
    const saved = { ...config.feishu };
    const app = createApp({
      configManager: { config },
      feishu: new FeishuClient(() => config.feishu),
    } as CyberStarRuntime);
    const captured: FeishuConfig[] = [];
    const snapshot = function (this: FeishuClient) {
      const client = this as unknown as { getConfig: () => FeishuConfig };
      captured.push({ ...client.getConfig() });
    };
    const verify = vi.spyOn(FeishuClient.prototype, "verifyBot").mockImplementation(async function (this: FeishuClient) {
      snapshot.call(this);
      return { ok: true };
    });
    const send = vi.spyOn(FeishuClient.prototype, "sendTestMessage").mockImplementation(async function (this: FeishuClient) {
      snapshot.call(this);
      return "mock";
    });
    const post = async (method: "verify" | "test", body?: Partial<FeishuConfig>) => {
      const res = await app.request("/api/feishu/" + method, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.json();
    };
    try {
      const draft = { ...saved, appSecret: "", receiveIdType: "chat_id" as const, receiveId: "oc_draft" };
      expect(await post("test", draft)).toMatchObject({ ok: true });
      expect(captured[0]).toEqual({ ...draft, appSecret: "secret" });
      const other = { ...draft, appId: "cli_other", appSecret: "other-key" };
      expect(await post("verify", other)).toMatchObject({ ok: true });
      expect(captured[1]).toEqual(other);
      expect(await post("verify", { ...draft, domain: "lark" })).toMatchObject({ ok: false });
      expect(await post("test", { ...draft, appId: "cli_other" })).toMatchObject({ ok: false });
      expect(await post("test", { ...draft, receiveId: "  " })).toMatchObject({ ok: false });
      expect(captured).toHaveLength(2);
      expect(await post("verify")).toMatchObject({ ok: true });
      expect(captured[2]).toEqual(saved);
      expect(config.feishu).toEqual(saved);
    } finally {
      verify.mockRestore();
      send.mockRestore();
    }
  });
});

describe("Meego deep links", () => {
  it("directly retrieves a proposal independent of its status and list position", async () => {
    const config = AppConfigSchema.parse({ extensions: { bytedance: true } });
    const getMeegoProposalById = vi.fn((id: number) => id === 80 ? { id, status: "failed" } : null);
    const app = createApp({
      configManager: { config },
      storage: { getMeegoProposalById, getMeegoProposalCounts: () => ({ total: 1 }) },
    } as unknown as CyberStarRuntime);
    const selected = await app.request("/api/meego/proposals?id=80");
    expect(await selected.json()).toMatchObject({ items: [{ id: 80, status: "failed" }] });
    const missing = await app.request("/api/meego/proposals?id=1");
    expect(await missing.json()).toMatchObject({ items: [] });
    expect((await app.request("/api/meego/proposals?id=invalid")).status).toBe(400);
    expect(getMeegoProposalById).toHaveBeenCalledTimes(2);
  });
});
