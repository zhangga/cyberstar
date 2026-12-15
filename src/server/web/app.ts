import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { OverviewResponse } from "../../shared/schemas.js";
import { currentPlatformName } from "../core/plugin.js";
import { diagnoseMacosDb } from "../plugins/macWechat.js";
import { CYBERSTAR_VERSION, type CyberStarRuntime } from "../runtime.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function resolveWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../web"), // when running compiled dist/server/web/app.js -> dist/web
    path.resolve(process.cwd(), "dist/web"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return candidates[1];
}

export function createApp(rt: CyberStarRuntime): Hono {
  const app = new Hono();

  app.get("/api/overview", (c) => {
    const cfg = rt.configManager.config;
    const macDiagnostics = diagnoseMacosDb(
      cfg.macWechat.dbPathOverride,
      cfg.macWechat.bundleIds,
    );
    const payload: OverviewResponse = {
      version: CYBERSTAR_VERSION,
      platform: currentPlatformName(),
      hostname: os.hostname(),
      dataDir: rt.dataDir,
      feishuConfigured: rt.feishu.isConfigured(),
      feishuCanSend: rt.feishu.canSend(),
      aiReady: rt.ai.isReady(),
      stats: rt.storage.getStats(),
      plugins: rt.plugins.listInfo(),
      macDiagnostics,
    };
    return c.json(payload);
  });

  app.get("/api/config", (c) => {
    return c.json(rt.configManager.toSafeConfig());
  });

  app.put("/api/config", async (c) => {
    try {
      const patch = (await c.req.json()) as Record<string, unknown>;
      rt.configManager.updateFromPatch(patch);
      if ("macWechat" in patch) {
        await rt.plugins.restart("mac_wechat");
      }
      return c.json(rt.configManager.toSafeConfig());
    } catch (err) {
      return c.json(
        { error: `配置校验失败: ${err instanceof Error ? err.message : String(err)}` },
        400,
      );
    }
  });

  app.get("/api/plugins", (c) => {
    return c.json(rt.plugins.listInfo());
  });

  app.post("/api/plugins/:id/toggle", async (c) => {
    const id = c.req.param("id");
    try {
      const body = (await c.req.json()) as { enabled?: boolean };
      const info = await rt.plugins.toggle(id, Boolean(body.enabled));
      return c.json(info);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.post("/api/plugins/:id/restart", async (c) => {
    const id = c.req.param("id");
    try {
      const info = await rt.plugins.restart(id);
      return c.json(info);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.get("/api/events", (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const status = c.req.query("status");
    const search = c.req.query("search");
    const items = rt.storage.listEvents({
      limit: Number.isFinite(limit) ? limit : 50,
      status,
      search,
    });
    return c.json({
      items,
      stats: rt.storage.getStats(),
    });
  });

  app.delete("/api/events", (c) => {
    const deleted = rt.storage.clearEvents();
    return c.json({ deleted });
  });

  app.get("/api/events/stream", (c) => {
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: "connected", data: "{}" });

      const unsubscribe = rt.bus.subscribe((msg) => {
        void stream.writeSSE({
          event: msg.type,
          data: JSON.stringify(msg),
        });
      });

      const keepalive = setInterval(() => {
        void stream.writeSSE({ event: "ping", data: "{}" });
      }, 20_000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(keepalive);
          unsubscribe();
          resolve();
        });
      });
    });
  });

  app.post("/api/feishu/verify", async (c) => {
    const res = await rt.feishu.verifyBot();
    return c.json(res);
  });

  app.post("/api/feishu/test", async (c) => {
    try {
      const messageId = await rt.feishu.sendTestMessage();
      return c.json({ ok: true, messageId });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/feishu/chats", async (c) => {
    try {
      const chats = await rt.feishu.listBotChats();
      return c.json({ ok: true, chats });
    } catch (err) {
      return c.json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        chats: [],
      });
    }
  });

  app.post("/api/feishu/lookup-user", async (c) => {
    try {
      const body = (await c.req.json()) as { email?: string; mobile?: string };
      const res = await rt.feishu.lookupUserOpenId({
        email: body.email,
        mobile: body.mobile,
      });
      return c.json({ ok: true, ...res });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/ai/test", async (c) => {
    const res = await rt.ai.testConnection();
    return c.json(res);
  });

  app.post("/api/simulate/wechat", async (c) => {
    const body = (await c.req.json()) as {
      sender?: string;
      subtitle?: string;
      body?: string;
      dryRun?: boolean;
    };
    const record = await rt.bus.process(
      {
        source: "simulator",
        appBundle: "com.tencent.xinWeChat",
        sender: (body.sender ?? "").trim() || "测试联系人",
        subtitle: (body.subtitle ?? "").trim(),
        body: (body.body ?? "").trim() || "这是一条测试微信消息",
        receivedAt: new Date().toISOString(),
        externalId: "",
      },
      { dryRun: Boolean(body.dryRun), skipDedup: true },
    );
    return c.json(record);
  });

  // Serve built React SPA static files (dist/web)
  const webDistDir = resolveWebDistDir();
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "Not Found" }, 404);
    }
    const indexHtmlPath = path.join(webDistDir, "index.html");
    if (!fs.existsSync(indexHtmlPath)) {
      return c.html(
        `<html><body style="font-family:sans-serif;padding:40px">
          <h2>CyberStar API 运行中</h2>
          <p>管理后台尚未构建，请运行 <code>npm run build</code>（或开发模式运行 <code>npm run dev</code> 访问 <code>http://127.0.0.1:5173</code>）。</p>
        </body></html>`,
      );
    }

    const reqRel = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
    const resolved = path.resolve(webDistDir, reqRel);
    const insideRoot =
      resolved === webDistDir || resolved.startsWith(`${webDistDir}${path.sep}`);

    const target =
      insideRoot && fs.existsSync(resolved) && fs.statSync(resolved).isFile()
        ? resolved
        : indexHtmlPath;

    const ext = path.extname(target).toLowerCase();
    const mime = MIME_TYPES[ext] ?? "application/octet-stream";
    const data = fs.readFileSync(target);
    return c.body(data, 200, { "Content-Type": mime });
  });

  return app;
}
