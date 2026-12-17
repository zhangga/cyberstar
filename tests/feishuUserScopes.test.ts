import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COPILOT_OPTIONAL_CALENDAR_SCOPES,
  COPILOT_OPTIONAL_REACTION_SCOPES,
  COPILOT_OPTIONAL_SEARCH_SCOPES,
  COPILOT_REQUIRED_USER_SCOPES,
  FeishuConfigSchema,
} from "../src/shared/schemas.js";
import { Storage } from "../src/server/storage.js";

const registerAppMock = vi.hoisted(() => vi.fn());

vi.mock("@larksuiteoapi/node-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@larksuiteoapi/node-sdk")>();
  return {
    ...actual,
    registerApp: registerAppMock,
  };
});

import { FeishuUserClient } from "../src/server/core/feishuUser.js";

function makeTempStorage(): { storage: Storage; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-feishu-user-"));
  const storage = new Storage(path.join(dir, "test.db"));
  return {
    storage,
    cleanup: () => {
      storage.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFeishuConfig() {
  return FeishuConfigSchema.parse({
    domain: "feishu",
    appId: "cli_test_app",
    appSecret: "sec_test_secret",
    receiveId: "ou_test_owner",
    receiveIdType: "open_id",
  });
}

describe("FeishuUserClient scopes & upgrade", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    registerAppMock.mockReset();
  });

  it("recognizes im:message as granting reaction read/write capability", () => {
    const { storage, cleanup } = makeTempStorage();
    try {
      storage.setKv("feishu_user_auth", {
        appId: "cli_test_app",
        domain: "feishu",
        accessToken: "u-token",
        refreshToken: "r-token",
        expiresAtMs: Date.now() + 3600_000,
        refreshExpiresAtMs: Date.now() + 86_400_000,
        scopes: [
          ...COPILOT_REQUIRED_USER_SCOPES,
          "im:message",
          "im:message.send_as_user",
        ],
        openId: "ou_test_owner",
        userName: "测试用户",
        email: "",
        updatedAt: new Date().toISOString(),
      });

      const client = new FeishuUserClient(makeFeishuConfig, storage);
      const status = client.getSafeStatus();
      expect(status.canSendViaOpenApi).toBe(true);
      expect(status.canReactViaOpenApi).toBe(true);
      expect(status.canReadReactionsViaOpenApi).toBe(true);
      expect(status.canSearchMessagesViaOpenApi).toBe(false);
      client.dispose();
    } finally {
      cleanup();
    }
  });

  it("requests optional send, reaction, calendar, and search scopes by default in device auth", async () => {
    const { storage, cleanup } = makeTempStorage();
    const client = new FeishuUserClient(makeFeishuConfig, storage);
    const seenScopes: string[][] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      seenScopes.push((params.get("scope") ?? "").split(/\s+/).filter(Boolean));
      return new Response(
        JSON.stringify({
          device_code: "dev_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://accounts.feishu.cn/verify",
          verification_uri_complete: "https://accounts.feishu.cn/verify?code=ABCD",
          expires_in: 300,
          interval: 60,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const session = await client.startDeviceAuth();
      expect(session.status).toBe("pending");
      expect(seenScopes).toHaveLength(1);
      expect(seenScopes[0]).toEqual(
        expect.arrayContaining([
          ...COPILOT_REQUIRED_USER_SCOPES,
          "im:message.send_as_user",
          ...COPILOT_OPTIONAL_REACTION_SCOPES,
          ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
          ...COPILOT_OPTIONAL_SEARCH_SCOPES,
        ]),
      );
    } finally {
      client.dispose();
      cleanup();
    }
  });

  it("strips explicitly rejected optional scopes without dropping other enabled optional scopes", async () => {
    const { storage, cleanup } = makeTempStorage();
    const client = new FeishuUserClient(makeFeishuConfig, storage);
    const seenScopes: string[][] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const reqScopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
      seenScopes.push(reqScopes);

      if (reqScopes.includes("search:message")) {
        return new Response(
          JSON.stringify({
            error: "invalid_scope",
            error_description: "scope not enabled: search:message",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          device_code: "dev_456",
          user_code: "WXYZ",
          verification_uri: "https://accounts.feishu.cn/verify",
          expires_in: 300,
          interval: 60,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      await client.startDeviceAuth();
      expect(seenScopes).toHaveLength(2);
      expect(seenScopes[1]).not.toContain("search:message");
      expect(seenScopes[1]).toEqual(
        expect.arrayContaining([
          ...COPILOT_REQUIRED_USER_SCOPES,
          "im:message.send_as_user",
          ...COPILOT_OPTIONAL_REACTION_SCOPES,
          ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
        ]),
      );
    } finally {
      client.dispose();
      cleanup();
    }
  });

  it.each([
    { name: "reactions and calendar", extra: [...COPILOT_OPTIONAL_REACTION_SCOPES, ...COPILOT_OPTIONAL_CALENDAR_SCOPES] },
    { name: "reactions and search", extra: [...COPILOT_OPTIONAL_REACTION_SCOPES, ...COPILOT_OPTIONAL_SEARCH_SCOPES] },
    { name: "reactions only", extra: [...COPILOT_OPTIONAL_REACTION_SCOPES] },
    { name: "core only", extra: [] },
  ])("keeps supported scopes on generic invalid_scope errors ($name)", async ({ extra }) => {
    const { storage, cleanup } = makeTempStorage();
    const client = new FeishuUserClient(makeFeishuConfig, storage);
    const seenScopes: string[][] = [];
    const supported = new Set<string>([...COPILOT_REQUIRED_USER_SCOPES, ...extra]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const reqScopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
      seenScopes.push(reqScopes);

      if (reqScopes.some(scope => !supported.has(scope))) {
        return new Response(
          JSON.stringify({
            error: "invalid_scope",
            error_description: "invalid scope",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          device_code: "dev_789",
          user_code: "FALLBACK",
          verification_uri: "https://accounts.feishu.cn/verify",
          expires_in: 300,
          interval: 60,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      await client.startDeviceAuth();
      const last = seenScopes[seenScopes.length - 1];
      expect(new Set(last)).toEqual(supported);
      expect(new Set(seenScopes.map(list => [...list].sort().join(" "))).size).toBe(seenScopes.length);
    } finally {
      client.dispose();
      cleanup();
    }
  });

  it("includes search:message, reactions, contact:user.id:readonly, and im:chat:readonly in one-click app upgrade", async () => {
    const { storage, cleanup } = makeTempStorage();
    const client = new FeishuUserClient(makeFeishuConfig, storage);

    registerAppMock.mockImplementation(
      (opts: { onQRCodeReady: (info: { url: string; expireIn: number }) => void }) => {
        opts.onQRCodeReady({ url: "https://accounts.feishu.cn/upgrade", expireIn: 300 });
        return new Promise(() => {});
      },
    );

    try {
      const view = await client.startAppUpgrade();
      expect(view.url).toBe("https://accounts.feishu.cn/upgrade");
      expect(registerAppMock).toHaveBeenCalledTimes(1);
      const callArg = registerAppMock.mock.calls[0][0] as {
        addons: { scopes: { tenant: string[]; user: string[] } };
      };
      expect(callArg.addons.scopes.tenant).toEqual(
        expect.arrayContaining([
          "im:message",
          "im:message:send_as_bot",
          "im:message:readonly",
          "contact:user.id:readonly",
          "im:chat:readonly",
        ]),
      );
      expect(callArg.addons.scopes.user).toEqual(
        expect.arrayContaining([
          ...COPILOT_REQUIRED_USER_SCOPES,
          ...COPILOT_OPTIONAL_REACTION_SCOPES,
          ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
          ...COPILOT_OPTIONAL_SEARCH_SCOPES,
        ]),
      );
    } finally {
      client.dispose();
      cleanup();
    }
  });
});
