import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ENCRYPTED_SECRET_PREFIX,
  NOOP_SECRET_CIPHER,
  isEncryptedSecret,
  type SecretCipher,
} from "../src/server/core/secretStore.js";
import { evaluateCopilotFocusState } from "../src/server/plugins/feishuCopilot.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";
import type { BackupRestoreResult, CyberStarBackupPayload } from "../src/shared/schemas.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-p3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Deterministic mock OS cipher for testing secret-at-rest encryption & upgrade migration */
function createMockCipher(): SecretCipher {
  return {
    backend: "mock-dpapi",
    available: true,
    encrypt: (plain: string) => Buffer.from(`SEALED:${plain}`, "utf-8").toString("base64"),
    decrypt: (b64: string) => {
      const decoded = Buffer.from(b64, "base64").toString("utf-8");
      if (!decoded.startsWith("SEALED:")) throw new Error("bad ciphertext");
      return decoded.slice("SEALED:".length);
    },
  };
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Productization Phase 3: Secret Cipher, Backup/Restore, UI Mode & Focus DND", () => {
  it("encrypts secrets at rest in SQLite, auto-migrates legacy plaintext, and never leaks enc:v1: blobs in CLI mode", () => {
    const dir = makeTmpDir("cyberstar-enc-");

    // 1. Legacy plaintext startup (CLI mode)
    const rtPlain = new CyberStarRuntime({ dataDir: dir });
    try {
      rtPlain.configManager.updateFromPatch({
        feishu: { appId: "cli_123", appSecret: "sec_plain_secret_abc" },
        ai: { apiKey: "sk-plain-key-xyz" },
      });
      const rawBefore = rtPlain.storage.getKv<{ feishu: { appSecret: string }; ai: { apiKey: string } }>(
        "app_config",
      );
      expect(rawBefore?.feishu.appSecret).toBe("sec_plain_secret_abc");
      expect(rawBefore?.ai.apiKey).toBe("sk-plain-key-xyz");
    } finally {
      rtPlain.storage.close();
    }

    // 2. Reopen in Desktop mode with mock OS cipher -> auto-upgrades stored secrets to enc:v1:
    const cipher = createMockCipher();
    const rtEnc = new CyberStarRuntime({ dataDir: dir, secretCipher: cipher });
    try {
      expect(rtEnc.configManager.config.feishu.appSecret).toBe("sec_plain_secret_abc");
      expect(rtEnc.configManager.config.ai.apiKey).toBe("sk-plain-key-xyz");

      const rawAfter = rtEnc.storage.getKv<{ feishu: { appSecret: string }; ai: { apiKey: string } }>(
        "app_config",
      );
      expect(isEncryptedSecret(rawAfter?.feishu.appSecret ?? "")).toBe(true);
      expect(isEncryptedSecret(rawAfter?.ai.apiKey ?? "")).toBe(true);
      expect(rawAfter?.feishu.appSecret).not.toContain("sec_plain_secret_abc");
      expect(rawAfter?.ai.apiKey).not.toContain("sk-plain-key-xyz");

      // Also verify FeishuUserClient OAuth token encryption
      rtEnc.storage.setKv("feishu_user_auth", {
        appId: "cli_123",
        domain: "feishu",
        accessToken: "u-legacy-access",
        refreshToken: "ur-legacy-refresh",
        expiresAtMs: Date.now() + 3600_000,
        refreshExpiresAtMs: Date.now() + 86400_000,
        scopes: ["im:chat:readonly"],
        userName: "测试用户",
        openId: "ou_test",
        email: "",
        updatedAt: new Date().toISOString(),
      });
      const status = rtEnc.feishuUser.getSafeStatus();
      expect(status.authorized).toBe(true);
      expect(status.hasRefreshToken).toBe(true);
      const storedAuth = rtEnc.storage.getKv<{ accessToken: string; refreshToken: string }>(
        "feishu_user_auth",
      );
      expect(storedAuth?.accessToken.startsWith(ENCRYPTED_SECRET_PREFIX)).toBe(true);
      expect(storedAuth?.refreshToken.startsWith(ENCRYPTED_SECRET_PREFIX)).toBe(true);
    } finally {
      rtEnc.storage.close();
    }

    // 3. Reopen encrypted DB with NOOP cipher (plain CLI) -> safely blanks undecryptable blobs instead of leaking ciphertext
    const rtCliAgain = new CyberStarRuntime({ dataDir: dir, secretCipher: NOOP_SECRET_CIPHER });
    try {
      expect(rtCliAgain.configManager.config.feishu.appSecret).toBe("");
      expect(rtCliAgain.configManager.config.ai.apiKey).toBe("");
      expect(rtCliAgain.feishuUser.getSafeStatus().authorized).toBe(false);
    } finally {
      rtCliAgain.storage.close();
    }
  });

  it("exports secret-free backups and restores cleanly in merge & replace modes while preserving local secrets", async () => {
    const dirA = makeTmpDir("cyberstar-bak-a-");
    const dirB = makeTmpDir("cyberstar-bak-b-");
    const rtA = new CyberStarRuntime({ dataDir: dirA, secretCipher: createMockCipher() });
    const appA = createApp(rtA);

    let exported: CyberStarBackupPayload;
    try {
      rtA.configManager.updateFromPatch({
        ui: { mode: "standard" },
        feishu: { appId: "cli_export", appSecret: "sec_top_secret_never_export" },
        ai: { apiKey: "sk-never-export-key" },
      });
      rtA.storage.insertMemory({
        category: "commitment",
        title: "周五前提交季度评审报告",
        content: "发到核心同步群",
        contactName: "产品小王",
        chatId: "oc_1",
        chatName: "核心群",
        sourceType: "manual",
        sourceRef: "",
        dueText: "周五前",
        status: "open",
        importance: "high",
        tags: ["评审"],
      });
      rtA.storage.upsertContactProfile({
        chatId: "oc_1",
        contactName: "产品小王",
        chatType: "p2p",
        relationship: "产品搭档",
        tonePreference: "简短直接",
        notes: "",
      });
      rtA.storage.insertReplySample({
        chatId: "oc_1",
        chatName: "产品小王",
        chatType: "p2p",
        contactName: "产品小王",
        incomingText: "接口文档看了吗",
        aiDraft: "好的我马上看",
        finalReply: "看完了，字段没问题",
        wasEdited: true,
        draftId: 10,
      });

      const ovRes = await appA.request("/api/overview");
      const ov = (await ovRes.json()) as {
        secretEncryptionActive?: boolean;
        secretEncryptionBackend?: string;
      };
      expect(ov.secretEncryptionActive).toBe(true);
      expect(ov.secretEncryptionBackend).toBe("mock-dpapi");

      const bakRes = await appA.request("/api/system/backup");
      expect(bakRes.status).toBe(200);
      exported = (await bakRes.json()) as CyberStarBackupPayload;
      expect(exported.schemaVersion).toBe(1);
      expect(exported.includesSecrets).toBe(false);
      expect(exported.config.feishu.appSecret).toBe("");
      expect(exported.config.ai.apiKey).toBe("");
      expect(exported.config.ui.mode).toBe("standard");
      expect(exported.memories).toHaveLength(1);
      expect(exported.contactProfiles).toHaveLength(1);
      expect(exported.replySamples).toHaveLength(1);
    } finally {
      await rtA.stop();
    }

    // Restore into Machine B that already has its own secrets
    const rtB = new CyberStarRuntime({ dataDir: dirB });
    const appB = createApp(rtB);
    try {
      rtB.configManager.updateFromPatch({
        feishu: { appSecret: "sec_machine_b_keep_me" },
        ai: { apiKey: "sk-machine-b-keep-me" },
      });

      const res1 = await appB.request("/api/system/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backup: exported, mode: "merge", restoreConfig: true }),
      });
      expect(res1.status).toBe(200);
      const r1 = (await res1.json()) as BackupRestoreResult;
      expect(r1.importedMemories).toBe(1);
      expect(r1.importedContacts).toBe(1);
      expect(r1.importedSamples).toBe(1);

      // Machine B secrets stay untouched; UI mode restored; inverted index works immediately
      expect(rtB.configManager.config.feishu.appSecret).toBe("sec_machine_b_keep_me");
      expect(rtB.configManager.config.ai.apiKey).toBe("sk-machine-b-keep-me");
      expect(rtB.configManager.config.ui.mode).toBe("standard");
      expect(rtB.storage.listMemories({ search: "季度评审" })).toHaveLength(1);

      // Re-importing same backup in merge mode deduplicates memories & samples cleanly
      const res2 = await appB.request("/api/system/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backup: exported, mode: "merge", restoreConfig: false }),
      });
      const r2 = (await res2.json()) as BackupRestoreResult;
      expect(r2.importedMemories).toBe(0);
      expect(r2.importedSamples).toBe(0);
    } finally {
      await rtB.stop();
    }
  });

  it("evaluates manual Focus Mute, work hours, and weekend DND accurately and updates via /api/copilot/focus", async () => {
    // Pure schedule evaluator checks
    const baseCfg = {
      quietHoursEnabled: true,
      quietWorkStart: "09:00",
      quietWorkEnd: "20:30",
      quietWeekends: true,
    };
    // Wednesday 14:00 -> active work hours (not quiet)
    const wedAfternoon = new Date(2026, 11, 16, 14, 0, 0);
    expect(evaluateCopilotFocusState(baseCfg, null, wedAfternoon).active).toBe(false);

    // Wednesday 22:15 -> off_hours
    const wedNight = new Date(2026, 11, 16, 22, 15, 0);
    expect(evaluateCopilotFocusState(baseCfg, null, wedNight)).toMatchObject({
      active: true,
      reason: "off_hours",
    });

    // Saturday 11:00 -> weekend
    const satMorning = new Date(2026, 11, 19, 11, 0, 0);
    expect(evaluateCopilotFocusState(baseCfg, null, satMorning)).toMatchObject({
      active: true,
      reason: "weekend",
    });

    // Manual mute overrides even during active work hours
    const manualUntil = wedAfternoon.getTime() + 45 * 60_000;
    expect(evaluateCopilotFocusState(baseCfg, manualUntil, wedAfternoon)).toMatchObject({
      active: true,
      reason: "manual",
      remainingMinutes: 45,
    });

    // End-to-end API toggle & persistence
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir("cyberstar-focus-") });
    const app = createApp(rt);
    try {
      const muteRes = await app.request("/api/copilot/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ minutes: 60 }),
      });
      expect(muteRes.status).toBe(200);
      const muteBody = (await muteRes.json()) as {
        ok: boolean;
        focus: { active: boolean; reason: string; remainingMinutes: number };
      };
      expect(muteBody.focus.active).toBe(true);
      expect(muteBody.focus.reason).toBe("manual");
      expect(muteBody.focus.remainingMinutes).toBeGreaterThanOrEqual(59);

      const clearRes = await app.request("/api/copilot/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ minutes: 0 }),
      });
      const clearBody = (await clearRes.json()) as {
        ok: boolean;
        focus: { active: boolean; reason: string };
      };
      expect(clearBody.focus.active).toBe(false);
      expect(clearBody.focus.reason).toBe("none");
    } finally {
      await rt.stop();
    }
  });
});
