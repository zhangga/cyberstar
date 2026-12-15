import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-api-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CyberStar Hono API end-to-end", () => {
  it("handles overview, secret redaction/preservation, simulator, and history", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // 1. Overview
      const ovRes = await app.request("/api/overview");
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as { plugins: Array<{ id: string }>; stats: { total: number } };
      expect(ov.plugins.map((p) => p.id)).toEqual(
        expect.arrayContaining(["mac_wechat", "feishu_copilot", "attendance_guard"]),
      );
      expect(ov.stats.total).toBe(0);

      // 2. Save secret and confirm redaction + preservation
      const put1 = await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feishu: {
            appId: "cli_ts_1234",
            appSecret: "sec_super_secret_9999",
            receiveId: "ou_user_1",
            receiveIdType: "open_id",
          },
        }),
      });
      expect(put1.status).toBe(200);
      const saved = (await put1.json()) as {
        feishu: { appId: string; appSecret: string; hasAppSecret: boolean; appSecretPreview: string };
      };
      expect(saved.feishu.appId).toBe("cli_ts_1234");
      expect(saved.feishu.appSecret).toBe("");
      expect(saved.feishu.hasAppSecret).toBe(true);
      expect(saved.feishu.appSecretPreview).not.toContain("super_secret");

      // Patch receiveId without secret -> old secret remains intact
      await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feishu: { receiveId: "ou_user_2" } }),
      });
      expect(rt.configManager.config.feishu.appSecret).toBe("sec_super_secret_9999");
      expect(rt.configManager.config.feishu.receiveId).toBe("ou_user_2");

      // 3. Simulate urgent WeChat message in dryRun mode
      const simRes = await app.request("/api/simulate/wechat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sender: "测试群",
          body: "紧急：请核对上线单",
          dryRun: true,
        }),
      });
      const sim = (await simRes.json()) as { status: string; urgency: string; reason: string };
      expect(sim.status).toBe("dry_run");
      expect(sim.urgency).toBe("high");
      expect(sim.reason).toContain("紧急");

      // 4. Simulate muted noise
      const sim2Res = await app.request("/api/simulate/wechat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sender: "同事B",
          body: "[动画表情]",
          dryRun: true,
        }),
      });
      const sim2 = (await sim2Res.json()) as { status: string };
      expect(sim2.status).toBe("filtered");

      // 5. Query filtered history & clear
      const histRes = await app.request("/api/events?status=dry_run");
      const hist = (await histRes.json()) as { items: Array<{ sender: string }> };
      expect(hist.items).toHaveLength(1);
      expect(hist.items[0].sender).toBe("测试群");

      const delRes = await app.request("/api/events", { method: "DELETE" });
      const del = (await delRes.json()) as { deleted: number };
      expect(del.deleted).toBe(2);
    } finally {
      await rt.stop();
    }
  });
});
