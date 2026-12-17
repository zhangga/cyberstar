import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "../src/server/config.js";
import { Storage } from "../src/server/storage.js";
import { createApp } from "../src/server/web/app.js";
import type { CyberStarRuntime } from "../src/server/runtime.js";
import { parseBackup } from "../src/shared/backup.js";

const complete = {
  schemaVersion: 1,
  memories: [{ title: "导入待办" }],
  contactProfiles: [{ contactName: "导入联系人" }],
  replySamples: [{ finalReply: "导入样本" }],
};

describe("backup restore", () => {
  let storage: Storage;
  let config: ConfigManager;
  beforeEach(() => {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("CYBERSTAR_")) vi.stubEnv(name, undefined);
    }
    storage = new Storage(":memory:");
    config = new ConfigManager(storage);
    config.updateFromPatch({
      ai: { baseUrl: "https://first.invalid/v1", apiKey: "local-key" },
      feishu: { appId: "cli_local", appSecret: "local-secret" },
    });
    storage.importMemoryBackupData({
      memories: [{ title: "机器原有待办" }],
      contactProfiles: [{ contactName: "原有联系人" }],
      replySamples: [{ finalReply: "原有样本" }],
    });
  });

  afterEach(() => {
    storage.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function restore(backup: unknown, mode: "merge" | "replace" = "replace", restoreConfig = true) {
    const app = createApp({ configManager: config, storage, bus: { emit: vi.fn() } } as unknown as CyberStarRuntime);
    return app.request("/api/system/restore", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backup, mode, restoreConfig }),
    });
  }

  it.each([
    { schemaVersion: 1 },
    { ...complete, contactProfiles: undefined },
    { ...complete, memories: {} },
    { ...complete, memories: [{ title: " " }] },
    { ...complete, replySamples: [{ finalReply: 3 }] },
    { ...complete, config: { ai: { timeoutSeconds: -1 } } },
    { ...complete, config: { feishuCopilot: [] } },
  ])("rejects malformed replacements without clearing data %#", async backup => {
    const data = storage.exportMemoryBackupData();
    const saved = config.config;
    expect((await restore(backup)).status).toBe(400);
    expect(storage.exportMemoryBackupData()).toEqual(data);
    expect(config.config).toEqual(saved);
  });

  it("rolls back the data, index and persisted settings on a late write failure", async () => {
    const before = storage.exportMemoryBackupData();
    const saved = storage.getKv("app_config");
    const write = storage.setKv.bind(storage);
    vi.spyOn(storage, "setKv").mockImplementation((key, value) => {
      write(key, value);
      if (key === "app_config") throw new Error("simulated storage failure");
    });
    const res = await restore({ ...complete, config: { ui: { mode: "standard" } } });
    expect(res.status).toBe(400);
    expect(storage.exportMemoryBackupData()).toEqual(before);
    expect(storage.listMemories({ search: "原有" })).toHaveLength(1);
    expect(storage.getKv("app_config")).toEqual(saved);
    expect(config.config.ui.mode).toBe("developer");
  });

  it("keeps local connection settings on service changes but restores independent settings", async () => {
    const res = await restore({ ...complete, config: {
      ai: { baseUrl: "https://other.invalid/v1", apiKey: "foreign-key" },
      feishu: { appId: "cli_other", appSecret: "foreign-secret" },
      ui: { mode: "standard" },
    } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ preservedConnections: ["feishu", "ai"], importedMemories: 1 });
    const reopened = new ConfigManager(storage).config;
    expect(reopened.ui.mode).toBe("standard");
    expect(reopened.ai).toMatchObject({ baseUrl: "https://first.invalid/v1", apiKey: "local-key" });
    expect(reopened.feishu).toMatchObject({ appId: "cli_local", appSecret: "local-secret" });
    expect(storage.listMemories({ search: "导入" })).toHaveLength(1);
  });

  it("allows legacy config-only merges and same-origin paths, ignoring backup secrets", async () => {
    const legacy = { schemaVersion: 1, config: {
      ai: { baseUrl: "https://first.invalid/v2", apiKey: "foreign-key" },
      feishu: { appSecret: "foreign-secret" },
      feishuCopilot: { draftRetentionHours: 240 },
    } };
    expect((await restore(legacy, "merge")).status).toBe(200);
    expect(config.config.ai).toMatchObject({ baseUrl: "https://first.invalid/v2", apiKey: "local-key" });
    expect(config.config.feishu.appSecret).toBe("local-secret");
    expect(config.config.feishuCopilot.pendingDraftRetentionHours).toBe(240);
    expect(storage.exportMemoryBackupData().memories).toHaveLength(1);
    expect((await restore({ ...complete, config: { ai: { timeoutSeconds: -1 } } }, "merge", false)).status).toBe(200);
  });

  it("only migrates a previous local Meego opt-in, and respects an explicit opt-out on restart", () => {
    expect(config.config.extensions.bytedance).toBe(false);
    storage.setKv("app_config", { meegoAgent: { enabled: false } });
    expect(new ConfigManager(storage).config.extensions.bytedance).toBe(false);
    storage.setKv("app_config", { meegoAgent: { enabled: true, projectKeys: ["demo"] } });
    const upgraded = new ConfigManager(storage);
    expect(upgraded.config.extensions.bytedance).toBe(true);
    upgraded.updateFromPatch({ extensions: { bytedance: false } });
    expect(new ConfigManager(storage).config).toMatchObject({
      extensions: { bytedance: false }, meegoAgent: { enabled: true, projectKeys: ["demo"] },
    });
  });

  it.each([false, true])("keeps the local enterprise extension choice (%s) when restoring settings", async bytedance => {
    config.updateFromPatch({ extensions: { bytedance }, meegoAgent: { enabled: !bytedance } });
    const res = await restore({ ...complete, config: {
      extensions: { bytedance: !bytedance }, meegoAgent: { enabled: bytedance, projectKeys: ["remote"] },
    } });
    expect(res.status).toBe(200);
    expect(new ConfigManager(storage).config).toMatchObject({
      extensions: { bytedance }, meegoAgent: { enabled: !bytedance, projectKeys: ["remote"] },
    });
  });

  it("does not transfer credentials through partial edits or environment fallback", async () => {
    for (const apiKey of ["", "  ", "__KEEP_EXISTING__", undefined]) {
      expect(() => config.updateFromPatch({ ai: { baseUrl: "https://other.invalid", apiKey } })).toThrow(/API Key/);
    }
    expect(() => config.updateFromPatch({ feishu: { domain: "lark" } })).toThrow(/App Secret/);
    config.updateFromPatch({ ai: { baseUrl: "https://other.invalid", apiKey: "new-key" } });
    expect(config.config.ai.apiKey).toBe("new-key");
    vi.stubEnv("CYBERSTAR_AI_API_KEY", "env-key");
    vi.stubEnv("CYBERSTAR_FEISHU_APP_SECRET", "env-secret");
    vi.stubEnv("CYBERSTAR_FEISHU_APP_ID", "cli_env");
    storage.setKv("app_config", config.exportSanitizedConfig());
    const reopened = new ConfigManager(storage).config;
    expect(reopened.ai.apiKey).toBe("");
    expect(reopened.feishu.appSecret).toBe("");
  });

  it("round-trips a large exported backup without silently truncating lists", async () => {
    const data = {
      ...complete,
      memories: Array.from({ length: 5001 }, (_, i) => ({ title: "memory-" + i })),
      contactProfiles: Array.from({ length: 2001 }, (_, i) => ({ contactName: "contact-" + i })),
      replySamples: Array.from({ length: 5001 }, (_, i) => ({ finalReply: "reply-" + i })),
    };
    expect((await restore(data)).status).toBe(200);
    const exported = { schemaVersion: 1, ...storage.exportMemoryBackupData(), config: config.exportSanitizedConfig() };
    const parsed = parseBackup(exported, "replace");
    expect(parsed.memories).toHaveLength(5001);
    expect(parsed.contactProfiles).toHaveLength(2001);
    expect(parsed.replySamples).toHaveLength(5001);
    expect((await restore(parsed)).status).toBe(200);
    const restored = storage.exportMemoryBackupData();
    expect(restored.memories).toHaveLength(5001);
    expect(restored.contactProfiles).toHaveLength(2001);
    expect(restored.replySamples).toHaveLength(5001);
  });
});
