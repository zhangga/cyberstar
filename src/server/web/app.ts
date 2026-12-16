import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type {
  BackupRestoreResult,
  CyberStarBackupPayload,
  DaemonServiceStatus,
  OverviewResponse,
} from "../../shared/schemas.js";
import { currentPlatformName } from "../core/plugin.js";
import { escapeHtml } from "../core/security.js";
import {
  getDaemonServiceStatus,
  installAutostart,
  uninstallAutostart,
} from "../core/serviceManager.js";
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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function extractHostname(hostHeader: string): string {
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  return raw.split(":")[0] ?? "";
}

export interface CreateAppOptions {
  desktopService?: {
    getStatus: () => DaemonServiceStatus;
    setAutostart: (enabled: boolean) => DaemonServiceStatus;
  };
}

export function createApp(rt: CyberStarRuntime, opts: CreateAppOptions = {}): Hono {
  const app = new Hono();

  // Global error handler returning consistent JSON on /api/*
  app.onError((err, c) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (c.req.path.startsWith("/api/")) {
      return c.json({ ok: false, error: msg || "服务器内部错误" }, 500);
    }
    return c.text(`Internal Server Error: ${msg}`, 500);
  });

  // Security headers + DNS rebinding / cross-site CSRF protection for local control plane
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");

    if (c.req.path.startsWith("/api/")) {
      const configuredHost = rt.configManager.config.server.host.trim().toLowerCase();
      const hostHeader = c.req.header("host");
      if (hostHeader) {
        const reqHost = extractHostname(hostHeader);
        const hostAllowed =
          LOOPBACK_HOSTS.has(reqHost) ||
          (configuredHost !== "" &&
            configuredHost !== "0.0.0.0" &&
            configuredHost !== "::" &&
            reqHost === configuredHost) ||
          configuredHost === "0.0.0.0" ||
          configuredHost === "::";
        if (!hostAllowed) {
          return c.json({ ok: false, error: `已拒绝非法 Host 请求头：${reqHost}` }, 403);
        }
      }

      const method = c.req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        const origin = c.req.header("origin");
        if (origin) {
          let originAllowed = false;
          try {
            const originUrl = new URL(origin);
            const originHost = originUrl.hostname.toLowerCase();
            const reqHost = hostHeader ? extractHostname(hostHeader).replace(/^\[|\]$/g, "") : "";
            originAllowed =
              LOOPBACK_HOSTS.has(originHost) ||
              (Boolean(reqHost) && originHost === reqHost) ||
              (configuredHost !== "" &&
                configuredHost !== "0.0.0.0" &&
                originHost === configuredHost);
          } catch {
            originAllowed = false;
          }
          if (!originAllowed) {
            return c.json({ ok: false, error: `已拦截跨站请求 Origin：${origin}` }, 403);
          }
        }
      }
    }

    await next();
  });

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
      copilotAuthorized: rt.feishuUser.getSafeStatus().authorized,
      projectCount: rt.storage.listLocalProjects().length,
      secretEncryptionActive: rt.secretCipher.available,
      secretEncryptionBackend: rt.secretCipher.backend,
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
      if ("feishuCopilot" in patch || "feishu" in patch || "aiCommand" in patch) {
        if (rt.copilot.isEnabled()) {
          await rt.plugins.restart("feishu_copilot");
        } else if (!rt.configManager.config.feishuCopilot.wsCallbacksEnabled) {
          rt.copilot.stopWsClient();
        }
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
      let cleaned = false;
      let keepalive: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;
      let finishResolve: (() => void) | null = null;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        finishResolve?.();
      };

      const done = new Promise<void>((resolve) => {
        finishResolve = resolve;
      });
      stream.onAbort(cleanup);

      const safeWrite = async (payload: { event: string; data: string }) => {
        if (cleaned || stream.aborted) {
          cleanup();
          return;
        }
        try {
          await stream.writeSSE(payload);
        } catch {
          cleanup();
        }
      };

      await safeWrite({ event: "connected", data: "{}" });
      if (cleaned || stream.aborted) {
        cleanup();
        return;
      }

      unsubscribe = rt.bus.subscribe((msg) => {
        void safeWrite({
          event: msg.type,
          data: JSON.stringify(msg),
        });
      });

      keepalive = setInterval(() => {
        void safeWrite({ event: "ping", data: "{}" });
      }, 20_000);

      try {
        await done;
      } finally {
        cleanup();
      }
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
    const body = (await c.req.json().catch(() => ({}))) as {
      provider?: "openai" | "agy_cli" | "codex_cli";
      baseUrl?: string;
      apiKey?: string;
      model?: string;
      reasoningEffort?: "default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
      cliBin?: string;
      timeoutSeconds?: number;
    };
    const res = await rt.ai.testConnection(body);
    return c.json(res);
  });

  app.post("/api/ai/models", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      provider?: "openai" | "agy_cli" | "codex_cli";
      baseUrl?: string;
      apiKey?: string;
    };
    const res = await rt.ai.listModels({
      provider: body.provider,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
    });
    return c.json(res);
  });

  // ---- Feishu Copilot (Phase 2) APIs ----

  function resolveCopilotCallbackUrl(reqUrl: string): string {
    try {
      const u = new URL(reqUrl);
      return `${u.origin}/api/copilot/oauth/callback`;
    } catch {
      const { host, port } = rt.configManager.config.server;
      return `http://${host}:${port}/api/copilot/oauth/callback`;
    }
  }

  app.get("/api/copilot/status", (c) => {
    return c.json(rt.copilot.getStatus(resolveCopilotCallbackUrl(c.req.url)));
  });

  app.post("/api/copilot/focus", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { minutes?: number };
      const minutes = typeof body.minutes === "number" ? body.minutes : 0;
      const focus = rt.copilot.setFocusMute(minutes);
      return c.json({ ok: true, focus });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/copilot/calendar/upcoming", async (c) => {
    const rawDays = Number.parseInt(c.req.query("days") ?? "3", 10);
    const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(7, rawDays)) : 3;
    const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const { events, connected } = await rt.copilot.loadUpcomingCalendarEventsSafe(
      days,
      new Date(),
      forceRefresh,
    );
    return c.json({
      ok: true,
      connected,
      days,
      events,
    });
  });

  app.post("/api/copilot/ws/connect", (c) => {
    rt.copilot.ensureWsConnected();
    return c.json({ ok: true, ...rt.copilot.getWsState() });
  });

  app.post("/api/copilot/ws/disconnect", (c) => {
    rt.copilot.stopWsClient();
    return c.json({ ok: true, ...rt.copilot.getWsState() });
  });

  // ---- Feishu Web Browser Sender (Option A) ----

  app.get("/api/copilot/web-sender/status", async (c) => {
    const status = await rt.feishuWebSender.checkLoginStatus({ launchIfClosed: false });
    return c.json({ ok: true, status });
  });

  app.post("/api/copilot/web-sender/open", async (c) => {
    try {
      const status = await rt.feishuWebSender.openForLogin();
      rt.bus.emit({ type: "copilot", data: { event: "web_sender_updated", status } });
      return c.json({ ok: true, status });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/web-sender/headless", async (c) => {
    try {
      const status = await rt.feishuWebSender.switchToHeadless();
      rt.bus.emit({ type: "copilot", data: { event: "web_sender_updated", status } });
      return c.json({ ok: status.loggedIn, status, ...(status.lastError ? { error: status.lastError } : {}) });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/web-sender/check", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { launchIfClosed?: boolean };
      const status = await rt.feishuWebSender.checkLoginStatus({
        launchIfClosed: Boolean(body.launchIfClosed),
      });
      rt.bus.emit({ type: "copilot", data: { event: "web_sender_updated", status } });
      return c.json({ ok: true, status });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/web-sender/close", async (c) => {
    await rt.feishuWebSender.close();
    const status = rt.feishuWebSender.getStatus();
    rt.bus.emit({ type: "copilot", data: { event: "web_sender_updated", status } });
    return c.json({ ok: true, status });
  });

  app.get("/api/copilot/web-sender/inspect", async (c) => {
    try {
      const probeSearch = c.req.query("probeSearch") ?? "";
      const info = await rt.feishuWebSender.inspectDom({ probeSearch });
      return c.json({ ok: true, info });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/web-sender/test-send", async (c) => {
    try {
      const body = (await c.req.json()) as {
        chatId?: string;
        chatName?: string;
        senderName?: string;
        chatType?: "p2p" | "group";
        text?: string;
        fillOnly?: boolean;
      };
      const res = await rt.feishuWebSender.sendMessageToChat({
        chatId: body.chatId,
        chatName: (body.chatName ?? "").trim(),
        senderName: (body.senderName ?? "").trim(),
        chatType: body.chatType === "group" ? "group" : "p2p",
        text: (body.text ?? "").trim(),
        fillOnly: Boolean(body.fillOnly),
      });
      return c.json({ ok: true, result: res, status: rt.feishuWebSender.getStatus() });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/upgrade-app/start", async (c) => {
    try {
      const session = await rt.feishuUser.startAppUpgrade();
      return c.json({ ok: true, session });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/copilot/upgrade-app/:sessionId", (c) => {
    const session = rt.feishuUser.getAppUpgradeSession(c.req.param("sessionId"));
    if (!session) {
      return c.json({ ok: false, error: "未找到该权限升级会话" }, 404);
    }
    return c.json({ ok: true, session });
  });

  app.post("/api/copilot/oauth/device/start", async (c) => {
    try {
      const session = await rt.feishuUser.startDeviceAuth();
      return c.json({ ok: true, session });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/copilot/oauth/device/:sessionId", (c) => {
    const session = rt.feishuUser.getDeviceSession(c.req.param("sessionId"));
    if (!session) {
      return c.json({ ok: false, error: "未找到该设备授权会话" }, 404);
    }
    return c.json({
      ok: true,
      session,
      auth: rt.feishuUser.getSafeStatus(),
    });
  });

  app.get("/api/copilot/oauth/authorize-url", (c) => {
    try {
      const redirectUri = resolveCopilotCallbackUrl(c.req.url);
      const { url } = rt.feishuUser.buildAuthorizeUrl(redirectUri);
      return c.json({ ok: true, url, redirectUri });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/copilot/oauth/callback", async (c) => {
    const error = c.req.query("error");
    const code = c.req.query("code");
    const state = c.req.query("state");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");

    if (error) {
      return c.html(
        `<html><meta charset="utf-8"><body style="font-family:sans-serif;padding:40px;max-width:560px;margin:auto">
          <h2>❌ 飞书用户态授权未完成</h2>
          <p>飞书返回错误：<code>${escapeHtml(error)}</code></p>
          <p><a href="/">返回 CyberStar 管理后台</a></p>
        </body></html>`,
        400,
      );
    }

    if (!code || !state) {
      return c.html(
        `<html><meta charset="utf-8"><body style="font-family:sans-serif;padding:40px;max-width:560px;margin:auto">
          <h2>❌ 缺少 OAuth 回调参数</h2>
          <p>未收到 code 或 state 参数，请从 CyberStar 管理后台重新发起授权。</p>
          <p><a href="/">返回 CyberStar 管理后台</a></p>
        </body></html>`,
        400,
      );
    }

    try {
      const auth = await rt.feishuUser.exchangeAuthorizationCode(
        code,
        state,
        resolveCopilotCallbackUrl(c.req.url),
      );
      rt.bus.emit({ type: "copilot", data: { event: "auth_updated", auth } });
      const safeUser = escapeHtml(auth.userName || auth.openId);
      return c.html(
        `<html><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=/copilot" /><body style="font-family:sans-serif;padding:40px;max-width:560px;margin:auto">
          <h2>✅ CyberStar 飞书用户态授权成功</h2>
          <p>已绑定账号：<strong>${safeUser}</strong></p>
          <p>2 秒后自动返回 CyberStar 飞书 AI 副驾…… <a href="/copilot">立即返回</a></p>
        </body></html>`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.html(
        `<html><meta charset="utf-8"><body style="font-family:sans-serif;padding:40px;max-width:560px;margin:auto">
          <h2>❌ 飞书 OAuth 换取 Token 失败</h2>
          <p>${escapeHtml(msg)}</p>
          <p><a href="/">返回 CyberStar 管理后台</a></p>
        </body></html>`,
        400,
      );
    }
  });

  app.post("/api/copilot/oauth/logout", (c) => {
    rt.feishuUser.logout();
    const auth = rt.feishuUser.getSafeStatus();
    rt.bus.emit({ type: "copilot", data: { event: "auth_updated", auth } });
    return c.json({ ok: true, auth });
  });

  app.get("/api/copilot/drafts", (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const status = c.req.query("status");
    const search = c.req.query("search");
    const items = rt.storage.listCopilotDrafts({
      limit: Number.isFinite(limit) ? limit : 50,
      status,
      search,
    });
    return c.json({
      items,
      counts: rt.storage.getCopilotDraftCounts(),
    });
  });

  app.delete("/api/copilot/drafts", (c) => {
    const deleted = rt.storage.clearCopilotDrafts();
    rt.bus.emit({ type: "copilot", data: { event: "drafts_cleared" } });
    return c.json({ deleted });
  });

  app.post("/api/copilot/scan", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
      const res = await rt.copilot.scanUnreadMessages({ dryRun: Boolean(body.dryRun) });
      return c.json(res);
    } catch (err) {
      return c.json(
        {
          ok: false,
          scannedChats: 0,
          unreadFound: 0,
          draftsCreated: 0,
          skippedByAi: 0,
          drafts: [],
          message: err instanceof Error ? err.message : String(err),
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.post("/api/copilot/simulate", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        chatName?: string;
        chatType?: "p2p" | "group";
        senderName?: string;
        messageText?: string;
        sendCard?: boolean;
        respectDigest?: boolean;
      };
      const draft = await rt.copilot.simulateIncomingMessage(body);
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/digest/flush", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
      const res = await rt.copilot.flushLowUrgencyDigest({ dryRun: Boolean(body.dryRun) });
      return c.json(res);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/prune", (c) => {
    const res = rt.copilot.pruneExpiredDrafts();
    return c.json({
      ok: true,
      deleted: res.deletedDrafts,
      retentionHours: res.retentionHours,
      counts: rt.storage.getCopilotDraftCounts(),
    });
  });

  app.post("/api/copilot/drafts/:id/send", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as { replyText?: string };
      const draft = await rt.copilot.approveAndSendDraft(id, body.replyText);
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/:id/react", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as { emojiType?: string };
      const draft = await rt.copilot.reactToDraft(id, (body.emojiType ?? "THUMBSUP").trim());
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/:id/dismiss", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const draft = await rt.copilot.dismissDraft(id);
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/:id/regenerate", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        instruction?: string;
        style?: "concise" | "polite" | "defer";
      };
      const draft = await rt.copilot.regenerateDraft(id, body.instruction, body.style);
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  // ---- /ai Chat Code Command APIs ----

  app.get("/api/ai-commands", (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "40", 10);
    const status = c.req.query("status");
    const search = c.req.query("search");
    const items = rt.storage.listAiCommands({
      limit: Number.isFinite(limit) ? limit : 40,
      status,
      search,
    });
    return c.json({
      items,
      counts: rt.storage.getAiCommandCounts(),
    });
  });

  app.get("/api/ai-commands/:id", (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    const item = rt.storage.getAiCommand(id);
    if (!item) {
      return c.json({ ok: false, error: "未找到该 /ai 任务" }, 404);
    }
    return c.json({ ok: true, item });
  });

  app.post("/api/ai-commands/run", async (c) => {
    try {
      const body = (await c.req.json()) as {
        rawText?: string;
        projectId?: number;
        linkedDraftId?: number;
        chatName?: string;
        sendCard?: boolean;
        dryRun?: boolean;
      };
      const prefix = rt.configManager.config.aiCommand.prefix || "/ai";
      const rawInput = (body.rawText ?? "").trim();
      if (!rawInput) {
        return c.json({ ok: false, error: "请输入 /ai 指令内容" }, 400);
      }
      const normalized = rawInput.toLowerCase().startsWith(prefix.toLowerCase())
        ? rawInput
        : `${prefix} ${rawInput}`;
      const linkedDraft =
        body.linkedDraftId && body.linkedDraftId > 0
          ? rt.storage.getCopilotDraft(body.linkedDraftId)
          : null;

      const item = await rt.aiCommands.enqueueCommand({
        feishuMessageId: `console_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
        sourceChannel: linkedDraft ? "draft_card" : "console",
        chatId: linkedDraft ? linkedDraft.chatId : "console_workbench",
        chatName: body.chatName?.trim() || linkedDraft?.chatName || "CyberStar 控制台",
        chatType: linkedDraft?.chatType ?? "p2p",
        isBotDm: !linkedDraft,
        rawText: normalized,
        explicitProjectId: body.projectId && body.projectId > 0 ? body.projectId : undefined,
        explicitDraftId: linkedDraft?.id,
        sendCard: body.sendCard !== false,
        dryRun: Boolean(body.dryRun),
      });
      if (!item) {
        return c.json({ ok: false, error: "指令格式未命中 /ai 前缀" }, 400);
      }
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/commit", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        commitMessage?: string;
        push?: boolean;
      };
      const item = await rt.aiCommands.commitCommand(id, {
        commitMessage: body.commitMessage,
        push: body.push,
      });
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/push", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const item = await rt.aiCommands.pushCommand(id);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/revert", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const item = await rt.aiCommands.revertCommand(id);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/cancel", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const item = await rt.aiCommands.cancelCommand(id);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/retry", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const item = await rt.aiCommands.retryCommand(id);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/notify-chat", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as { text?: string };
      const item = await rt.aiCommands.notifyLinkedChat(id, body.text);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/ai-commands", (c) => {
    const deleted = rt.storage.clearAiCommands();
    rt.aiCommands.clearSavedBaselines();
    rt.bus.emit({ type: "ai_command", data: { event: "cleared" } });
    return c.json({ deleted });
  });

  // ---- Digital Memory Core APIs ----

  app.get("/api/memory/items", (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "80", 10);
    const items = rt.storage.listMemories({
      category: c.req.query("category"),
      status: c.req.query("status"),
      contactName: c.req.query("contactName"),
      chatId: c.req.query("chatId"),
      search: c.req.query("search"),
      limit: Number.isFinite(limit) ? limit : 80,
    });
    return c.json({
      items,
      stats: rt.storage.getMemoryStats(),
    });
  });

  app.post("/api/memory/items", async (c) => {
    try {
      const body = (await c.req.json()) as {
        category?: "commitment" | "fact" | "preference" | "contact_note";
        title?: string;
        content?: string;
        contactName?: string;
        chatId?: string;
        chatName?: string;
        dueText?: string;
        importance?: "high" | "normal" | "low";
        tags?: string[];
      };
      const title = (body.title ?? "").trim();
      if (!title) {
        return c.json({ ok: false, error: "记忆标题不能为空" }, 400);
      }
      const category =
        body.category === "commitment" ||
        body.category === "fact" ||
        body.category === "preference" ||
        body.category === "contact_note"
          ? body.category
          : "fact";
      const importance =
        body.importance === "high" || body.importance === "normal" || body.importance === "low"
          ? body.importance
          : "normal";

      const item = rt.storage.insertMemory({
        category,
        title,
        content: body.content ?? "",
        contactName: body.contactName ?? "",
        chatId: body.chatId ?? "",
        chatName: body.chatName ?? "",
        sourceType: "manual",
        sourceRef: "",
        dueText: body.dueText ?? "",
        status: "open",
        importance,
        tags: Array.isArray(body.tags) ? body.tags : [],
      });
      rt.bus.emit({ type: "memory", data: { event: "memory_created", id: item.id } });
      return c.json({ ok: true, item, stats: rt.storage.getMemoryStats() });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.patch("/api/memory/items/:id", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效记忆 ID" }, 400);
    }
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      const patch: Parameters<typeof rt.storage.updateMemory>[1] = {};
      if (
        body.category === "commitment" ||
        body.category === "fact" ||
        body.category === "preference" ||
        body.category === "contact_note"
      ) {
        patch.category = body.category;
      }
      if (typeof body.title === "string") patch.title = body.title;
      if (typeof body.content === "string") patch.content = body.content;
      if (typeof body.contactName === "string") patch.contactName = body.contactName;
      if (typeof body.chatName === "string") patch.chatName = body.chatName;
      if (typeof body.dueText === "string") patch.dueText = body.dueText;
      if (body.status === "open" || body.status === "done" || body.status === "archived") {
        patch.status = body.status;
      }
      if (body.importance === "high" || body.importance === "normal" || body.importance === "low") {
        patch.importance = body.importance;
      }
      if (Array.isArray(body.tags)) {
        patch.tags = body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12);
      }

      const updated = rt.storage.updateMemory(id, patch);
      if (!updated) {
        return c.json({ ok: false, error: "记忆不存在" }, 404);
      }
      rt.bus.emit({ type: "memory", data: { event: "memory_updated", id } });
      return c.json({ ok: true, item: updated, stats: rt.storage.getMemoryStats() });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/memory/items/:id", (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效记忆 ID" }, 400);
    }
    const deleted = rt.storage.deleteMemory(id);
    if (deleted) {
      rt.bus.emit({ type: "memory", data: { event: "memory_deleted", id } });
    }
    return c.json({ ok: deleted, stats: rt.storage.getMemoryStats() });
  });

  app.get("/api/memory/contacts", (c) => {
    const items = rt.storage.listContactProfiles({
      search: c.req.query("search"),
      limit: 120,
    });
    return c.json({ items });
  });

  app.post("/api/memory/contacts", async (c) => {
    try {
      const body = (await c.req.json()) as {
        chatId?: string;
        contactName?: string;
        chatType?: "p2p" | "group";
        relationship?: string;
        tonePreference?: string;
        notes?: string;
      };
      const contactName = (body.contactName ?? "").trim();
      if (!contactName) {
        return c.json({ ok: false, error: "联系人或群名称不能为空" }, 400);
      }
      const item = rt.storage.upsertContactProfile({
        chatId: body.chatId ?? "",
        contactName,
        chatType: body.chatType === "group" ? "group" : "p2p",
        relationship: body.relationship ?? "",
        tonePreference: body.tonePreference ?? "",
        notes: body.notes ?? "",
      });
      rt.bus.emit({ type: "memory", data: { event: "contact_updated", id: item.id } });
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.patch("/api/memory/contacts/:id", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效联系人画像 ID" }, 400);
    }
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      const patch: Parameters<typeof rt.storage.updateContactProfile>[1] = {};
      if (typeof body.contactName === "string") patch.contactName = body.contactName;
      if (body.chatType === "p2p" || body.chatType === "group") patch.chatType = body.chatType;
      if (typeof body.relationship === "string") patch.relationship = body.relationship;
      if (typeof body.tonePreference === "string") patch.tonePreference = body.tonePreference;
      if (typeof body.notes === "string") patch.notes = body.notes;

      const item = rt.storage.updateContactProfile(id, patch);
      if (!item) {
        return c.json({ ok: false, error: "联系人画像不存在" }, 404);
      }
      rt.bus.emit({ type: "memory", data: { event: "contact_updated", id } });
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/memory/contacts/:id", (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效联系人画像 ID" }, 400);
    }
    const deleted = rt.storage.deleteContactProfile(id);
    return c.json({ ok: deleted });
  });

  app.get("/api/memory/samples", (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "60", 10);
    const items = rt.storage.listReplySamples({
      contactName: c.req.query("contactName"),
      limit: Number.isFinite(limit) ? limit : 60,
    });
    return c.json({ items });
  });

  app.delete("/api/memory/samples/:id", (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效样本 ID" }, 400);
    }
    return c.json({ ok: rt.storage.deleteReplySample(id) });
  });

  app.post("/api/memory/bootstrap", (c) => {
    const res = rt.memory.bootstrapFromSentDrafts();
    return c.json({
      ok: true,
      ...res,
      stats: rt.storage.getMemoryStats(),
    });
  });

  app.post("/api/memory/recap/send", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
      const res = await rt.memory.sendDailyRecap({ dryRun: Boolean(body.dryRun) });
      return c.json(res);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/memory/morning-briefing", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
      const cal = await rt.copilot.loadUpcomingCalendarEventsSafe(1);
      const res = await rt.memory.sendMorningBriefing({
        dryRun: Boolean(body.dryRun),
        todayEvents: cal.events,
        calendarConnected: cal.connected,
      });
      return c.json(res);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/memory/recall-preview", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      chatId?: string;
      chatName?: string;
      chatType?: "p2p" | "group";
      senderName?: string;
      messageText?: string;
    };
    const res = rt.memory.buildDraftMemoryContext({
      chatId: body.chatId,
      chatName: body.chatName ?? "",
      chatType: body.chatType === "group" ? "group" : "p2p",
      senderName: body.senderName ?? "",
      messageText: body.messageText ?? "",
    });
    return c.json({ ok: true, ...res });
  });

  // ---- Local Project Registry & Code Locator APIs ----

  app.get("/api/memory/projects", (c) => {
    return c.json({ items: rt.storage.listLocalProjects() });
  });

  app.post("/api/memory/projects", async (c) => {
    try {
      const body = (await c.req.json()) as {
        rootPath?: string;
        name?: string;
        description?: string;
        aliases?: string[];
        boundChats?: string[];
      };
      if (!body.rootPath?.trim()) {
        return c.json({ ok: false, error: "请填写本地工程目录路径" }, 400);
      }
      const item = await rt.projects.addAndIndexProjectAsync({
        rootPath: body.rootPath,
        name: body.name,
        description: body.description,
        aliases: Array.isArray(body.aliases) ? body.aliases : undefined,
        boundChats: Array.isArray(body.boundChats) ? body.boundChats : undefined,
      });
      return c.json({ ok: true, item, stats: rt.storage.getMemoryStats() });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.patch("/api/memory/projects/:id", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效工程 ID" }, 400);
    }
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      const patch: Parameters<typeof rt.storage.updateLocalProject>[1] = {};
      if (typeof body.name === "string") patch.name = body.name;
      if (typeof body.description === "string") patch.description = body.description;
      if (Array.isArray(body.aliases)) {
        patch.aliases = body.aliases.map((a) => String(a).trim()).filter(Boolean);
      }
      if (Array.isArray(body.boundChats)) {
        patch.boundChats = body.boundChats.map((b) => String(b).trim()).filter(Boolean);
      }
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled;

      const item = rt.storage.updateLocalProject(id, patch);
      if (!item) {
        return c.json({ ok: false, error: "本地工程不存在" }, 404);
      }
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/memory/projects/:id", (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效工程 ID" }, 400);
    }
    const deleted = rt.storage.deleteLocalProject(id);
    return c.json({ ok: deleted, stats: rt.storage.getMemoryStats() });
  });

  app.post("/api/memory/projects/:id/reindex", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效工程 ID" }, 400);
    }
    try {
      const item = await rt.projects.reindexProjectAsync(id);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/memory/projects/discover", async (c) => {
    try {
      const body = (await c.req.json()) as { parentDir?: string };
      if (!body.parentDir?.trim()) {
        return c.json({ ok: false, error: "请填写要扫描的父目录路径" }, 400);
      }
      const items = await rt.projects.discoverProjectsInParentDirAsync(body.parentDir);
      return c.json({ ok: true, items });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/memory/projects/search", async (c) => {
    const q = c.req.query("q") ?? "";
    const projectIdRaw = Number.parseInt(c.req.query("projectId") ?? "", 10);
    const limitRaw = Number.parseInt(c.req.query("limit") ?? "40", 10);
    const items = await rt.projects.searchCodeAndFilesAsync({
      query: q,
      projectId: Number.isFinite(projectIdRaw) && projectIdRaw > 0 ? projectIdRaw : undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : 40,
    });
    return c.json({ ok: true, items });
  });

  app.post("/api/memory/projects/investigate", async (c) => {
    try {
      const body = (await c.req.json()) as {
        question?: string;
        chatName?: string;
        senderName?: string;
        projectIds?: number[];
        engine?: "auto" | "openai_tools" | "codex_cli" | "agy_cli";
        maxSteps?: number;
      };
      const res = await rt.investigator.investigate({
        question: body.question ?? "",
        chatName: body.chatName,
        senderName: body.senderName,
        projectIds: Array.isArray(body.projectIds) ? body.projectIds : undefined,
        engine: body.engine,
        maxSteps: body.maxSteps,
      });
      return c.json(res, res.ok ? 200 : 400);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/memory/projects/normalize-aliases", (c) => {
    const changes = rt.projects.normalizeAllProjectAliases();
    return c.json({ ok: true, changes, items: rt.storage.listLocalProjects() });
  });

  app.post("/api/memory/projects/open", async (c) => {
    try {
      const body = (await c.req.json()) as {
        absPath?: string;
        line?: number;
        editor?: "vscode" | "cursor" | "explorer";
      };
      if (!body.absPath?.trim()) {
        return c.json({ ok: false, error: "缺少目标路径" }, 400);
      }
      const preferred = body.editor ?? rt.configManager.config.memory.preferredEditor;
      const res = rt.projects.openInEditor({
        absPath: body.absPath,
        line: body.line,
        editor: preferred,
      });
      return c.json(res);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  // ---- Background Daemon & Autostart APIs ----

  app.get("/api/system/service", (c) => {
    const service = opts.desktopService
      ? opts.desktopService.getStatus()
      : getDaemonServiceStatus(rt.dataDir);
    return c.json({ ok: true, service });
  });

  app.post("/api/system/service/autostart", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
      const enabled = Boolean(body.enabled);
      const service = opts.desktopService
        ? opts.desktopService.setAutostart(enabled)
        : enabled
          ? installAutostart(rt.dataDir)
          : uninstallAutostart(rt.dataDir);
      return c.json({ ok: true, service });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/system/backup", (c) => {
    const data = rt.storage.exportMemoryBackupData();
    const payload: CyberStarBackupPayload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      appVersion: CYBERSTAR_VERSION,
      includesSecrets: false,
      config: rt.configManager.exportSanitizedConfig(),
      memories: data.memories,
      contactProfiles: data.contactProfiles,
      replySamples: data.replySamples,
    };
    const dateStamp = new Date().toISOString().slice(0, 10);
    return c.body(JSON.stringify(payload, null, 2), 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="cyberstar-backup-${dateStamp}.json"`,
      "Cache-Control": "no-store",
    });
  });

  app.post("/api/system/restore", async (c) => {
    try {
      const body = (await c.req.json()) as {
        mode?: "merge" | "replace";
        restoreConfig?: boolean;
        backup?: Partial<CyberStarBackupPayload>;
      };
      const backup = body.backup;
      if (!backup || typeof backup !== "object" || backup.schemaVersion !== 1) {
        return c.json({ ok: false, error: "无效的 CyberStar 备份文件（schemaVersion 需为 1）" }, 400);
      }
      const mode = body.mode === "replace" ? "replace" : "merge";
      const imported = rt.storage.importMemoryBackupData(
        {
          memories: Array.isArray(backup.memories) ? backup.memories : [],
          contactProfiles: Array.isArray(backup.contactProfiles) ? backup.contactProfiles : [],
          replySamples: Array.isArray(backup.replySamples) ? backup.replySamples : [],
        },
        mode,
      );

      let configUpdated = false;
      if (body.restoreConfig !== false && backup.config && typeof backup.config === "object") {
        // Never overwrite local secrets from a backup file
        const safePatch = structuredClone(backup.config) as Record<string, Record<string, unknown>>;
        if (safePatch.feishu) delete safePatch.feishu.appSecret;
        if (safePatch.ai) delete safePatch.ai.apiKey;
        rt.configManager.updateFromPatch(safePatch);
        configUpdated = true;
      }

      rt.bus.emit({ type: "memory", data: { event: "backup_restored", ...imported } });
      const result: BackupRestoreResult = {
        ok: true,
        mode,
        importedMemories: imported.importedMemories,
        importedContacts: imported.importedContacts,
        importedSamples: imported.importedSamples,
        configUpdated,
      };
      return c.json(result);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/simulate/wechat", async (c) => {
    try {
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
          sender: String(body.sender ?? "").trim() || "测试联系人",
          subtitle: String(body.subtitle ?? "").trim(),
          body: String(body.body ?? "").trim() || "这是一条测试微信消息",
          receivedAt: new Date().toISOString(),
          externalId: "",
        },
        { dryRun: Boolean(body.dryRun), skipDedup: true },
      );
      return c.json(record);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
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
    const cacheControl =
      target === indexHtmlPath
        ? "no-cache"
        : c.req.path.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "public, max-age=3600";
    return c.body(data, 200, { "Content-Type": mime, "Cache-Control": cacheControl });
  });

  return app;
}
