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
import { FeishuConfigSchema, MemoryCategorySchema, replyHabitLearningEnabled } from "../../shared/schemas.js";
import { parseAiCommandText } from "../core/aiCommandRunner.js";
import { resolveRuleTarget } from "../core/projectRules.js";
import { normalizeCommitmentDueText } from "../../shared/commitments.js";
import { registerMatterRoutes } from "./matters.js";
import { getReplyHabits, resetReplyHabits, setHabitGroupExempt } from "../core/replyHabits.js";
import { FeishuClient } from "../core/feishu.js";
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

  function replyFillOnly() {
    return rt.configManager.config.feishuCopilot.webAutoFillOnly &&
      rt.copilot.resolveDeliveryChannel() === "web_browser";
  }

  // Older scripts did not include the delivery mode. A stale web page must
  // reload before a button labelled "fill" can become an actual send.
  function legacyScript(request: Request, value: unknown) {
    return value === undefined && !request.headers.has("origin") && !request.headers.has("sec-fetch-site");
  }

  function deliveryIntent(request: Request, value: unknown) {
    if (legacyScript(request, value)) return;
    if (value !== "fill_only" && value !== "send") throw new Error("请刷新页面后重新确认发送方式。");
    if (replyFillOnly() !== (value === "fill_only")) throw new Error("发送方式已变化，请刷新页面并重新确认。");
    return value;
  }

  function confirmedTurn(request: Request, value: unknown) {
    if (legacyScript(request, value)) return;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("缺少有效的任务轮次，请刷新页面后重新确认。");
    }
    return value;
  }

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

  registerMatterRoutes(app, rt);
  app.get("/api/workbench", (c) => {
    const { auth, webSender, lastScanAt, focus, wsState } = rt.copilot.getStatus("");
    const channel = rt.copilot.resolveDeliveryChannel();
    const { ui, extensions } = rt.configManager.config;
    return c.json({
      ...rt.storage.getWorkbench(ui.mode === "developer", new Date(), extensions.bytedance),
      matters: rt.storage.matters.summary(),
      valueReport: rt.storage.activity.report(),
      account: { name: auth.userName, valid: auth.authorized && auth.tokenValid, missing: auth.missingScopes.length },
      scan: { last: lastScanAt, muted: Boolean(focus?.active), connection: wsState },
      sender: { channel, ready: channel === "web_browser" ? webSender.loggedIn : auth.tokenValid && auth.canSendViaOpenApi },
    } satisfies import("../../shared/workbench.js").Workbench);
  });

  app.get("/api/overview", (c) => {
    const cfg = rt.configManager.config;
    const macDiagnostics = diagnoseMacosDb(
      cfg.macWechat.dbPathOverride,
      cfg.macWechat.bundleIds,
    );
    const payload: OverviewResponse = {
      runtimeMode: opts.desktopService ? "desktop" : "server",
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
      if ("extensions" in patch || "meegoAgent" in patch) {
        if (rt.meegoAgent.isAvailable()) await rt.plugins.restart("meego_agent");
        else await rt.meegoAgent.stop();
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
      todayOnly: c.req.query("todayOnly") === "1",
      id: Number(c.req.query("id")),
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

  // A preview uses a separate client. Do not overwrite credentials or redirect
  // regular notifications while the user is testing an unsaved destination.
  function feishuPreview(raw: string): FeishuClient {
    if (!raw) return rt.feishu; // Legacy clients send no body.
    const saved = rt.configManager.config.feishu;
    const parsed = FeishuConfigSchema.strict().safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error("请检查飞书凭证和接收目标格式");
    const draft = parsed.data;
    draft.appId = draft.appId.trim();
    draft.receiveId = draft.receiveId.trim();
    draft.appSecret = draft.appSecret.trim();
    if (!draft.appSecret && draft.domain === saved.domain && draft.appId === saved.appId) {
      draft.appSecret = saved.appSecret;
    }
    if (!draft.appId || !draft.appSecret) throw new Error("请填写对应应用的 App ID 和 App Secret");
    return new FeishuClient(() => draft);
  }

  app.post("/api/feishu/verify", async (c) => {
    try {
      const client = feishuPreview(await c.req.text());
      return c.json(await client.verifyBot());
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/feishu/test", async (c) => {
    try {
      const client = feishuPreview(await c.req.text());
      if (!client.canSend()) throw new Error("请填写测试卡片的接收目标");
      const messageId = await client.sendTestMessage();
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
      focusId: Number(c.req.query("focusId")),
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
      const body = JSON.parse((await c.req.text()) || "{}") as { replyText?: string; expectedDelivery?: unknown };
      const expectedDelivery = deliveryIntent(c.req.raw, body.expectedDelivery);
      const draft = await rt.copilot.approveAndSendDraft(id, body.replyText, { expectedDelivery });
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

  app.post("/api/copilot/drafts/:id/resolution", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await c.req.json<{ resolved?: unknown; expectedUpdatedAt?: unknown }>().catch(() => null);
    if (!Number.isSafeInteger(id) || id < 1 || typeof body?.resolved !== "boolean") {
      return c.json({ error: "请选择有效草稿和处理状态" }, 400);
    }
    const current = rt.storage.getCopilotDraft(id);
    if (!current) return c.json({ error: "草稿已被清理" }, 404);
    if (body.expectedUpdatedAt !== undefined && current.updatedAt !== body.expectedUpdatedAt) {
      return c.json({ error: "草稿已更新，请刷新后重试" }, 409);
    }
    try {
      const draft = await rt.copilot.setDraftResolution(id, body.resolved ? "manual" : "");
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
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
        replyText?: string;
      };
      const draft = await rt.copilot.regenerateDraft(id, body.instruction, body.style, {
        replyText: body.replyText,
      });
      return c.json({ ok: true, draft });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/:id/probe", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        kind?: "ping" | "dns" | "http";
        target?: string;
      };
      const kind =
        body.kind === "ping" || body.kind === "dns" || body.kind === "http"
          ? body.kind
          : undefined;
      const res = await rt.copilot.runNetworkProbeForDraft(id, kind, body.target);
      return c.json({ ok: true, draft: res.draft, probe: res.probe });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/:id/resolve-links", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        forceRefresh?: boolean;
      };
      const res = await rt.copilot.resolveLinksForDraft(id, {
        mode: "manual",
        forceRefresh: Boolean(body.forceRefresh),
      });
      return c.json({
        ok: true,
        draft: res.draft,
        results: res.results,
        engineUsed: res.engineUsed,
        resolvedCount: res.resolvedCount,
        fromCacheCount: res.fromCacheCount,
        ...(res.error ? { error: res.error } : {}),
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/copilot/drafts/:id/refine", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效草稿 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        instruction?: string;
        projectIds?: number[];
        mode?: "auto" | "investigate" | "resolve_links" | "net_probe" | "rewrite";
      };
      const mode =
        body.mode === "investigate" ||
        body.mode === "resolve_links" ||
        body.mode === "net_probe" ||
        body.mode === "rewrite"
          ? body.mode
          : "auto";
      const projectIds = Array.isArray(body.projectIds)
        ? body.projectIds
            .map((v) => Number(v))
            .filter((n) => Number.isFinite(n) && n > 0)
        : undefined;
      const res = await rt.copilot.refineDraft(id, {
        instruction: typeof body.instruction === "string" ? body.instruction : "",
        projectIds,
        mode,
        source: "web",
      });
      return c.json({
        ok: true,
        draft: res.draft,
        action: res.action,
        summaryNote: res.summaryNote,
        ...(res.projectsInspected ? { projectsInspected: res.projectsInspected } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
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
    const counts = rt.storage.getAiCommandCounts(search);
    return c.json({
      items,
      counts,
      totalAll: search?.trim() ? rt.storage.getAiCommandTotal() : counts.total,
      replyFillOnly: replyFillOnly(),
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
        taskMode?: "auto" | "code" | "action";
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

      const explicitTaskMode =
        body.taskMode === "code" || body.taskMode === "action" ? body.taskMode : "auto";
      if (!body.projectId && !body.linkedDraftId && explicitTaskMode === "auto") {
        const parsed = parseAiCommandText(normalized, prefix);
        const knowledge = rt.memory.runKnowledgeCommand(parsed.matched ? parsed.instruction : rawInput, { dryRun: Boolean(body.dryRun) });
        if (knowledge) return c.json({ ok: true, knowledge });
      }
      if (body.linkedDraftId && !linkedDraft) {
        return c.json({ ok: false, error: "关联草稿已不存在，请刷新后重新选择" }, 400);
      }
      if (body.projectId && !rt.storage.getLocalProject(body.projectId)) {
        return c.json({ ok: false, error: "所选工程已不存在，请刷新后重新选择" }, 400);
      }
      const { ui, aiCommand } = rt.configManager.config;
      if (ui.mode === "standard" && linkedDraft && explicitTaskMode === "action" &&
          (!aiCommand.enabled || !aiCommand.allowExternalActionExecution || aiCommand.executionPolicy !== "confirm_before_write")) {
        return c.json({ ok: false, error: "办公模式拟定方案需开启办公动作并选择写入前确认，请检查执行策略" }, 400);
      }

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
        explicitTaskMode,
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

  app.post("/api/ai-commands/:id/execute-action", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const body = JSON.parse((await c.req.text()) || "{}") as { userNote?: string; expectedTurn?: number };
      const item = await rt.aiCommands.executeConfirmedAction(id, {
        userNote: body.userNote,
        expectedTurn: confirmedTurn(c.req.raw, body.expectedTurn),
      });
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/replan", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as { userNote?: string };
      const item = await rt.aiCommands.replanActionCommand(id, body.userNote);
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/ai-commands/:id/followup", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效任务 ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as { message?: string };
      const message = String(body.message ?? "").trim();
      if (!message) {
        return c.json({ ok: false, error: "追问内容不能为空" }, 400);
      }
      const item = await rt.aiCommands.continueCommand(id, message);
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
      const body = JSON.parse((await c.req.text()) || "{}") as { text?: string; expectedDelivery?: unknown; expectedTurn?: number };
      const expectedDelivery = deliveryIntent(c.req.raw, body.expectedDelivery);
      const expectedTurn = confirmedTurn(c.req.raw, body.expectedTurn);
      const item = await rt.aiCommands.notifyLinkedChat(id, body.text, { expectedDelivery, expectedTurn });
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

  app.get("/api/memory/value-report", c => c.json(rt.storage.activity.report()));
  app.post("/api/memory/items/:id/helped", async c => {
    const id = Number(c.req.param("id"));
    const body = await c.req.json<{ expectedUpdatedAt?: unknown }>().catch(() => null);
    if (!Number.isSafeInteger(id) || id <= 0 || typeof body?.expectedUpdatedAt !== "string") {
      return c.json({ error: "请指定有效的待办和版本" }, 400);
    }
    if (!rt.memory.markHelped(id, body.expectedUpdatedAt)) {
      return c.json({ error: "待办已变更，请刷新后重试" }, 409);
    }
    return c.json({ ok: true });
  });

  const habits = () => getReplyHabits(rt.storage, replyHabitLearningEnabled(rt.configManager.config.memory));
  app.get("/api/memory/habits", c => c.json(habits()));
  app.patch("/api/memory/habits/group", async c => {
    const body = await c.req.json<{ chatId?: unknown; exempt?: unknown }>().catch(() => null);
    if (typeof body?.chatId !== "string" || typeof body.exempt !== "boolean" ||
        !habits().groups.some(group => group.chatId === body.chatId)) {
      return c.json({ error: "未找到该群的习惯记录，请刷新后重试" }, 400);
    }
    setHabitGroupExempt(rt.storage, body.chatId, body.exempt);
    rt.bus.emit({ type: "memory", data: { event: "habits_updated" } });
    return c.json(habits());
  });
  app.delete("/api/memory/habits", c => {
    resetReplyHabits(rt.storage);
    rt.bus.emit({ type: "memory", data: { event: "habits_reset" } });
    return c.json(habits());
  });

  app.get("/api/memory/items", (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "80", 10);
    const due = c.req.query("dueBucket");
    const direction = c.req.query("direction");
    const items = rt.storage.listMemories({
      direction: direction === "mine" || direction === "theirs" ? direction : undefined,
      dueBucket: due === "overdue" || due === "today" || due === "tomorrow" || due === "later" || due === "unscheduled" ? due : undefined,
      todayOnly: c.req.query("todayOnly") === "1",
      focusId: Number(c.req.query("focusId")),
      category: c.req.query("category"),
      status: c.req.query("status"),
      contactName: c.req.query("contactName"),
      chatId: c.req.query("chatId"),
      search: c.req.query("search"),
      limit: Number.isFinite(limit) ? limit : 80,
    });
    const rules = items.filter(m => m.category === "project_rule" && m.status === "open");
    const projects = rules.length ? rt.storage.listLocalProjects() : [];
    return c.json({
      items,
      inactiveRuleIds: rules.filter(r => !rt.configManager.config.memory.enabled || !resolveRuleTarget(projects, r.content)).map(r => r.id),
      helpedIds: rt.storage.activity.helpedIds(items.filter(m => m.category === "commitment").map(m => m.id)),
      stats: rt.storage.getMemoryStats(),
    });
  });

  app.post("/api/memory/command", async (c) => {
    const body = await c.req.json<{ text?: string; dryRun?: boolean }>();
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const parsed = parseAiCommandText(text, rt.configManager.config.aiCommand.prefix);
    const instruction = parsed.matched ? parsed.instruction : text;
    const knowledge = rt.memory.runKnowledgeCommand(instruction, { dryRun: Boolean(body?.dryRun), allowDefinition: true });
    if (!knowledge) return c.json({ ok: false, error: "请用「记住：」开头，或用「查询」「更新」「忘记」管理术语。" }, 400);
    return c.json({ ok: true, knowledge });
  });

  app.post("/api/memory/items", async (c) => {
    try {
      const body = (await c.req.json()) as {
        category?: string;
        direction?: string;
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
      const category = MemoryCategorySchema.catch("fact").parse(body.category);
      if (body.direction !== undefined && body.direction !== "mine" && body.direction !== "theirs") {
        return c.json({ error: "请选择承诺方向" }, 400);
      }
      const importance =
        body.importance === "high" || body.importance === "normal" || body.importance === "low"
          ? body.importance
          : "normal";

      const item = rt.storage.insertMemory({
        category,
        ...(category === "commitment" && body.direction === "theirs" ? { direction: "theirs" as const } : {}),
        title,
        content: body.content ?? "",
        contactName: body.contactName ?? "",
        chatId: body.chatId ?? "",
        chatName: body.chatName ?? "",
        sourceType: "manual",
        sourceRef: "",
        dueText: category === "commitment" ? normalizeCommitmentDueText(body.dueText ?? "") : body.dueText ?? "",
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
      const existing = rt.storage.getMemory(id);
      if (body.expectedUpdatedAt !== undefined && existing?.updatedAt !== body.expectedUpdatedAt) {
        return c.json({ error: existing?.category === "commitment" ? "待办已更新，请刷新后重试" : "记忆已更新，请重新打开编辑。" }, 409);
      }
      const patch: Parameters<typeof rt.storage.updateMemory>[1] = {};
      const category = MemoryCategorySchema.safeParse(body.category);
      if (category.success) patch.category = category.data;
      if (body.direction !== undefined) {
        if ((patch.category ?? existing?.category) !== "commitment" ||
            (body.direction !== "mine" && body.direction !== "theirs")) {
          return c.json({ error: "请选择承诺方向" }, 400);
        }
        patch.direction = body.direction;
      }
      if (body.delivery === null) patch.delivery = undefined;
      if (typeof body.title === "string") patch.title = body.title;
      if (typeof body.content === "string") patch.content = body.content;
      if (typeof body.contactName === "string") patch.contactName = body.contactName;
      if (typeof body.chatName === "string") patch.chatName = body.chatName;
      if (typeof body.dueText === "string") {
        patch.dueText = (patch.category ?? existing?.category) === "commitment"
          ? normalizeCommitmentDueText(body.dueText) : body.dueText;
      }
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
    const rawChatType = c.req.query("chatType");
    const chatType =
      rawChatType === "p2p" || rawChatType === "group" ? rawChatType : "all";
    const pinnedOnly = c.req.query("pinnedOnly") === "1" || c.req.query("pinnedOnly") === "true";
    const distilledOnly =
      c.req.query("distilledOnly") === "1" || c.req.query("distilledOnly") === "true";
    const items = rt.storage.listContactProfiles({
      search: c.req.query("search"),
      chatType,
      pinnedOnly,
      distilledOnly,
      limit: 200,
    });
    return c.json({ items });
  });

  app.post("/api/memory/contacts", async (c) => {
    try {
      const body = (await c.req.json()) as {
        chatId?: string;
        openId?: string;
        contactName?: string;
        chatType?: "p2p" | "group";
        relationship?: string;
        tonePreference?: string;
        notes?: string;
        autoDistillEnabled?: boolean;
        pinnedForDistill?: boolean;
      };
      const contactName = (body.contactName ?? "").trim();
      if (!contactName) {
        return c.json({ ok: false, error: "联系人或群名称不能为空" }, 400);
      }
      const item = rt.storage.upsertContactProfile({
        chatId: body.chatId ?? "",
        openId: body.openId ?? "",
        contactName,
        chatType: body.chatType === "group" ? "group" : "p2p",
        relationship: body.relationship ?? "",
        tonePreference: body.tonePreference ?? "",
        notes: body.notes ?? "",
        ...(typeof body.autoDistillEnabled === "boolean"
          ? { autoDistillEnabled: body.autoDistillEnabled }
          : {}),
        ...(typeof body.pinnedForDistill === "boolean"
          ? { pinnedForDistill: body.pinnedForDistill }
          : {}),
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
      if (typeof body.openId === "string") patch.openId = body.openId;
      if (typeof body.relationship === "string") patch.relationship = body.relationship;
      if (typeof body.tonePreference === "string") patch.tonePreference = body.tonePreference;
      if (typeof body.notes === "string") patch.notes = body.notes;
      if (typeof body.autoDistillEnabled === "boolean") {
        patch.autoDistillEnabled = body.autoDistillEnabled;
      }
      if (typeof body.pinnedForDistill === "boolean") {
        patch.pinnedForDistill = body.pinnedForDistill;
      }
      if (body.clearAutoProfile === true) {
        patch.clearAutoProfile = true;
      }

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

  // ---- Profile Cold-Start & Periodic Distillation APIs ----

  app.get("/api/memory/profiles/candidates", async (c) => {
    try {
      const rawTypes = (c.req.query("types") ?? "").trim();
      const types = rawTypes
        ? rawTypes
            .split(",")
            .map((t) => t.trim())
            .filter((t): t is "p2p" | "group" => t === "p2p" || t === "group")
        : (["p2p", "group"] as Array<"p2p" | "group">);
      const includeMuted = c.req.query("includeMuted") !== "0" && c.req.query("includeMuted") !== "false";
      const query = c.req.query("query") ?? "";
      const items = await rt.profileDistiller.listCandidateChats({
        types,
        query,
        includeMuted,
      });
      return c.json({ ok: true, items });
    } catch (err) {
      return c.json(
        { ok: false, items: [], error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/memory/profiles/distill/status", (c) => {
    return c.json({
      ok: true,
      running: rt.profileDistiller.isRunning(),
      job: rt.profileDistiller.getJobStatus(),
    });
  });

  app.post("/api/memory/profiles/distill", async (c) => {
    try {
      const body = (await c.req.json()) as {
        targets?: Array<{
          chatId?: string;
          contactName?: string;
          chatType?: "p2p" | "group";
          openId?: string;
        }>;
        mode?: "rebuild" | "incremental";
        lookbackDays?: number;
        maxMessages?: number;
        pinSelected?: boolean;
        importSamples?: boolean;
        enableAutoDistill?: boolean;
      };
      const rawTargets = Array.isArray(body.targets) ? body.targets : [];
      const targets = rawTargets
        .filter((t) => Boolean(t && typeof t.chatId === "string" && t.chatId.trim()))
        .map((t) => ({
          chatId: String(t.chatId).trim(),
          contactName: typeof t.contactName === "string" ? t.contactName.trim() : "",
          chatType: (t.chatType === "group" ? "group" : "p2p") as "p2p" | "group",
          openId: typeof t.openId === "string" ? t.openId.trim() : "",
        }));
      const mode = body.mode === "incremental" ? "incremental" : "rebuild";
      const job = rt.profileDistiller.startBatchJob({
        targets,
        mode,
        lookbackDays: typeof body.lookbackDays === "number" ? body.lookbackDays : undefined,
        maxMessages: typeof body.maxMessages === "number" ? body.maxMessages : undefined,
        pinSelected: typeof body.pinSelected === "boolean" ? body.pinSelected : undefined,
        importSamples: typeof body.importSamples === "boolean" ? body.importSamples : undefined,
        enableAutoDistill: body.enableAutoDistill === true,
        enforceMinThreshold: mode === "incremental" && targets.length > 1,
      });
      return c.json({ ok: true, job }, 202);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/memory/profiles/distill/scheduled-now", async (c) => {
    try {
      const job = await rt.profileDistiller.triggerScheduledNow();
      if (!job) {
        return c.json({
          ok: true,
          job: null,
          message: "当前没有到达冷却周期或待更新的常用联系人/群会话",
        });
      }
      return c.json({
        ok: true,
        job,
        message: `已启动增量提炼任务（待检查 ${job.total} 个候选会话）`,
      }, 202);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/memory/profiles/distill/cancel", (c) => {
    const res = rt.profileDistiller.cancelActiveJob();
    return c.json({ ok: true, ...res });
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
      const body = await c.req.json<{ dryRun?: boolean; expectedTarget?: Record<string, unknown> }>().catch(() => null);
      if (typeof body?.dryRun !== "boolean") return c.json({ error: "请选择预览或确认推送" }, 400);
      const target = rt.configManager.config.feishu;
      const expected = body.expectedTarget;
      if (!body.dryRun && expected && (["appId", "domain", "receiveId", "receiveIdType"] as const).some(key => expected[key] !== target[key])) {
        return c.json({ error: "飞书接收目标已变化，请刷新页面后重新核对。" }, 409);
      }
      const res = await rt.memory.sendDailyRecap({ dryRun: body.dryRun });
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
      const body = await c.req.json<{ dryRun?: boolean; expectedTarget?: Record<string, unknown> }>().catch(() => null);
      if (typeof body?.dryRun !== "boolean") return c.json({ error: "请选择预览或确认推送" }, 400);
      const cal = await rt.copilot.loadUpcomingCalendarEventsSafe(1);
      const target = rt.configManager.config.feishu;
      const expected = body.expectedTarget;
      if (!body.dryRun && expected && (["appId", "domain", "receiveId", "receiveIdType"] as const).some(key => expected[key] !== target[key])) {
        return c.json({ error: "飞书接收目标已变化，请刷新页面后重新核对。" }, 409);
      }
      const res = await rt.memory.sendMorningBriefing({
        dryRun: body.dryRun,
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
      senderId?: string;
      senderName?: string;
      messageText?: string;
    };
    const res = rt.memory.buildDraftMemoryContext({
      chatId: body.chatId,
      chatName: body.chatName ?? "",
      chatType: body.chatType === "group" ? "group" : "p2p",
      senderId: body.senderId,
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
      matters: data.matters,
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
      const result: BackupRestoreResult = rt.configManager.restoreBackup(
        body.backup, body.mode ?? "merge", body.restoreConfig !== false,
      );
      rt.bus.emit({ type: "memory", data: { event: "backup_restored", ...result } });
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
        { dryRun: body.dryRun !== false, skipDedup: true },
      );
      return c.json(record);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  // ==================== Meego Proactive Agent Routes ====================

  app.use("/api/meego/*", async (c, next) => {
    if (!rt.configManager.config.extensions.bytedance) {
      return c.json({ ok: false, error: "企业扩展未开启" }, 403);
    }
    await next();
  });

  app.get("/api/meego/status", async (c) => {
    try {
      const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
      const status = await rt.meegoAgent.getStatus({ refreshAuth: refresh });
      return c.json(status);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.get("/api/meego/proposals", (c) => {
    const id = c.req.query("id");
    if (id !== undefined) {
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
        return c.json({ error: "无效的提案 ID" }, 400);
      }
      const proposal = rt.storage.getMeegoProposalById(Number(id));
      return c.json({ items: proposal ? [proposal] : [], counts: rt.storage.getMeegoProposalCounts() });
    }
    const status = c.req.query("status");
    const relation = c.req.query("relation");
    const limit = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const items = rt.storage.listMeegoProposals({
      status,
      relation,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return c.json({
      items,
      counts: rt.storage.getMeegoProposalCounts(),
    });
  });

  app.post("/api/meego/scan", async (c) => {
    try {
      const body = ((await c.req.json().catch(() => ({}))) ?? {}) as {
        dryRun?: boolean;
        notifyNow?: boolean;
        forceReanalyze?: boolean;
        maxItems?: number;
      };
      const result = await rt.meegoAgent.runScan({
        dryRun: Boolean(body.dryRun),
        notifyNow: Boolean(body.notifyNow),
        forceReanalyze: Boolean(body.forceReanalyze),
        maxItemsOverride:
          typeof body.maxItems === "number" && Number.isFinite(body.maxItems)
            ? body.maxItems
            : undefined,
        trigger: "manual",
      });
      return c.json(result, result.ok ? 200 : 400);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/meego/deliver", async (c) => {
    try {
      const body = ((await c.req.json().catch(() => ({}))) ?? {}) as { limit?: number };
      const res = await rt.meegoAgent.deliverPendingDigest({
        limit:
          typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined,
      });
      return c.json(res, res.ok ? 200 : 400);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/meego/proposals/:id/publish", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效的提案 ID" }, 400);
    }
    try {
      const body = ((await c.req.json().catch(() => ({}))) ?? {}) as {
        comment?: string;
        dryRun?: boolean;
      };
      const res = await rt.meegoAgent.publishProposal(
        id,
        typeof body.comment === "string" ? body.comment : undefined,
        { dryRun: Boolean(body.dryRun) },
      );
      return c.json(res, res.ok ? 200 : 400);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/meego/proposals/:id/dismiss", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效的提案 ID" }, 400);
    }
    const updated = await rt.meegoAgent.dismissProposal(id);
    if (!updated) {
      return c.json({ ok: false, error: `未找到提案 #${id}` }, 404);
    }
    return c.json({ ok: true, proposal: updated });
  });

  app.post("/api/meego/proposals/:id/notify", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效的提案 ID" }, 400);
    }
    const res = await rt.meegoAgent.notifyProposal(id);
    return c.json(res, res.ok ? 200 : 400);
  });

  app.delete("/api/meego/proposals/:id", (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return c.json({ ok: false, error: "无效的提案 ID" }, 400);
    }
    const deleted = rt.storage.deleteMeegoProposal(id);
    return c.json({ ok: deleted });
  });

  app.delete("/api/meego/proposals", (c) => {
    const status = c.req.query("status");
    const deleted = rt.storage.clearMeegoProposals({ status });
    return c.json({ ok: true, deleted });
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
