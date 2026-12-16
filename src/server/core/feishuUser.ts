import crypto from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  COPILOT_REQUIRED_USER_SCOPES,
  type AppUpgradeSessionView,
  type CopilotChatType,
  type DeviceAuthSessionView,
  type FeishuConfig,
  type FeishuDomain,
  type SafeFeishuUserAuthStatus,
} from "../../shared/schemas.js";
import type { Storage } from "../storage.js";
import { FeishuAPIError } from "./feishu.js";

const USER_AUTH_KV_KEY = "feishu_user_auth";

interface StoredUserAuth {
  appId: string;
  domain: FeishuDomain;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number | null;
  scopes: string[];
  openId: string;
  userName: string;
  email: string;
  updatedAt: string;
}

interface DeviceSessionInternal {
  sessionId: string;
  appId: string;
  domain: FeishuDomain;
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  verificationUriComplete: string;
  expiresAtMs: number;
  intervalSeconds: number;
  status: DeviceAuthSessionView["status"];
  error?: string;
  requestedScopes: string[];
  pollTimer?: ReturnType<typeof setTimeout>;
}

interface AppUpgradeSessionInternal {
  sessionId: string;
  status: AppUpgradeSessionView["status"];
  url: string;
  expiresAt: string | null;
  error?: string;
  abortController: AbortController;
}

export interface FeishuUserChatItem {
  chatId: string;
  name: string;
  chatType: CopilotChatType;
  p2pTargetId: string;
  external: boolean;
  isMuted?: boolean;
}

export interface FeishuMessageMention {
  key: string;
  id: string;
  idType: string;
  name: string;
}

export interface FeishuUserMessageItem {
  messageId: string;
  chatId: string;
  msgType: string;
  text: string;
  senderId: string;
  senderType: string;
  senderName: string;
  createdAtMs: number;
  createdAtIso: string;
  deleted: boolean;
  threadId: string;
  mentions?: FeishuMessageMention[];
  mentionedMe?: boolean;
  mentionedAll?: boolean;
}

function accountsBaseUrl(domain: FeishuDomain): string {
  return domain === "lark" ? "https://accounts.larksuite.com" : "https://accounts.feishu.cn";
}

function openApiBaseUrl(domain: FeishuDomain): string {
  return domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

function scopeHintForCode(code: number, msg: string): string {
  if (code === 99991679) {
    return "用户态 OAuth 缺少权限，请先在开发者后台开通对应用户权限并重新授权登录";
  }
  if (code === 99991672) {
    return "应用缺少对应权限，请在飞书开放平台开通并发布版本";
  }
  if (code === 99991668 || code === 99991669 || code === 20003) {
    return "user_access_token 已过期或无效，请重新授权登录";
  }
  if (msg.toLowerCase().includes("scope")) {
    return "权限不足，请检查应用权限并重新完成用户授权";
  }
  return "";
}

function applyMentionReplacements(text: string, mentions?: FeishuMessageMention[]): string {
  if (!text || !mentions || mentions.length === 0) return text;
  let out = text;
  for (const m of mentions) {
    if (!m.key) continue;
    const label = m.name.trim()
      ? `@${m.name.trim()}`
      : m.key === "@_all" || m.id === "all"
        ? "@所有人"
        : m.key;
    out = out.split(m.key).join(label);
  }
  return out;
}

function extractPostAtMentions(rawContent: string): FeishuMessageMention[] {
  if (!rawContent) return [];
  const found: FeishuMessageMention[] = [];
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    const walkRows = (rows: unknown) => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        for (const node of row) {
          if (!node || typeof node !== "object") continue;
          const n = node as Record<string, unknown>;
          if (n.tag !== "at") continue;
          const uid = String(n.user_id ?? "").trim();
          const uname = String(n.user_name ?? "").trim();
          if (uid) {
            found.push({
              key: uid === "all" ? "@_all" : "",
              id: uid,
              idType: uid === "all" ? "" : "open_id",
              name: uname || (uid === "all" ? "所有人" : ""),
            });
          }
        }
      }
    };
    if (Array.isArray(parsed.content)) {
      walkRows(parsed.content);
    } else {
      const locale = (parsed.zh_cn ?? parsed.en_us ?? Object.values(parsed)[0]) as
        | Record<string, unknown>
        | undefined;
      if (locale && typeof locale === "object") {
        walkRows(locale.content);
      }
    }
  } catch {
    // Ignore malformed JSON
  }
  return found;
}

function extractInteractiveAtMentions(rawContent: string): FeishuMessageMention[] {
  if (!rawContent || !rawContent.includes("<at")) return [];
  const found: FeishuMessageMention[] = [];
  const re = /<at\s+id=["']?([^"'\s>]+)["']?\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawContent)) !== null) {
    const id = match[1]?.trim() ?? "";
    if (!id) continue;
    found.push({
      key: id === "all" ? "@_all" : "",
      id,
      idType: id === "all" ? "" : "open_id",
      name: id === "all" ? "所有人" : "",
    });
  }
  return found;
}

/**
 * Parse raw Feishu message content JSON into readable plain text,
 * replacing raw mention placeholders (`@_user_1`, `@_all`) with real names when provided.
 */
export function parseFeishuMessageContent(
  msgType: string,
  rawContent: string,
  mentions?: FeishuMessageMention[],
): string {
  if (!rawContent) return "";
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (msgType === "text") {
      return applyMentionReplacements(String(parsed.text ?? "").trim(), mentions);
    }
    if (msgType === "post") {
      const parts: string[] = [];
      const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
      if (title) parts.push(title);

      const walkRows = (rows: unknown) => {
        if (!Array.isArray(rows)) return;
        for (const row of rows) {
          if (!Array.isArray(row)) continue;
          const rowText = row
            .map((node) => {
              if (!node || typeof node !== "object") return "";
              const n = node as Record<string, unknown>;
              if (n.tag === "text" || n.tag === "a") return String(n.text ?? "");
              if (n.tag === "at") return `@${String(n.user_name ?? n.user_id ?? "某人")}`;
              if (n.tag === "img") return "[图片]";
              if (n.tag === "media") return "[视频]";
              return String(n.text ?? "");
            })
            .join("")
            .trim();
          if (rowText) parts.push(rowText);
        }
      };

      if (Array.isArray(parsed.content)) {
        walkRows(parsed.content);
      } else {
        const locale = (parsed.zh_cn ?? parsed.en_us ?? Object.values(parsed)[0]) as
          | Record<string, unknown>
          | undefined;
        if (locale && typeof locale === "object") {
          if (typeof locale.title === "string" && locale.title.trim()) {
            parts.push(locale.title.trim());
          }
          walkRows(locale.content);
        }
      }
      return applyMentionReplacements(parts.join("\n").trim(), mentions) || "[富文本消息]";
    }
    if (msgType === "interactive") {
      const title =
        typeof parsed.title === "string"
          ? parsed.title.trim()
          : typeof (parsed.header as Record<string, unknown> | undefined)?.title === "object"
            ? String(
                (
                  (parsed.header as Record<string, unknown>).title as Record<string, unknown>
                ).content ?? "",
              ).trim()
            : "";
      return title ? `[卡片] ${title}` : "[交互卡片]";
    }
    if (msgType === "image") return "[图片]";
    if (msgType === "file") {
      const name = typeof parsed.file_name === "string" ? parsed.file_name : "";
      return name ? `[文件] ${name}` : "[文件]";
    }
    if (msgType === "audio") return "[语音]";
    if (msgType === "media") return "[视频]";
    if (msgType === "sticker") return "[表情]";
    if (msgType === "share_chat") return "[分享群聊]";
    if (msgType === "share_user") return "[分享名片]";
    if (msgType === "merge_forward") return "[合并转发消息]";
    if (typeof parsed.text === "string" && parsed.text.trim()) {
      return parsed.text.trim();
    }
    return `[${msgType || "消息"}]`;
  } catch {
    return rawContent.trim();
  }
}

export class FeishuUserClient {
  private readonly deviceSessions = new Map<string, DeviceSessionInternal>();
  private readonly upgradeSessions = new Map<string, AppUpgradeSessionInternal>();
  private readonly pendingOAuthStates = new Map<
    string,
    { redirectUri: string; createdAtMs: number }
  >();
  private refreshInFlight: Promise<string> | null = null;

  constructor(
    private readonly getConfig: () => FeishuConfig,
    private readonly storage: Storage,
  ) {}

  private loadStoredAuth(): StoredUserAuth | null {
    const raw = this.storage.getKv<StoredUserAuth>(USER_AUTH_KV_KEY);
    if (!raw || typeof raw !== "object" || !raw.accessToken) return null;
    const cfg = this.getConfig();
    if (cfg.appId && raw.appId && raw.appId !== cfg.appId) {
      return null;
    }
    return raw;
  }

  private saveStoredAuth(auth: StoredUserAuth): void {
    this.storage.setKv(USER_AUTH_KV_KEY, auth);
  }

  logout(): void {
    this.storage.deleteKv(USER_AUTH_KV_KEY);
  }

  dispose(): void {
    for (const s of this.deviceSessions.values()) {
      if (s.pollTimer) clearTimeout(s.pollTimer);
    }
    this.deviceSessions.clear();
    for (const u of this.upgradeSessions.values()) {
      u.abortController.abort();
    }
    this.upgradeSessions.clear();
  }

  getSafeStatus(): SafeFeishuUserAuthStatus {
    const required = [...COPILOT_REQUIRED_USER_SCOPES];
    const stored = this.loadStoredAuth();
    if (!stored) {
      return {
        authorized: false,
        userName: "",
        openId: "",
        email: "",
        scopes: [],
        missingScopes: required,
        requiredScopes: required,
        canSendViaOpenApi: false,
        expiresAt: null,
        refreshExpiresAt: null,
        hasRefreshToken: false,
        tokenValid: false,
        updatedAt: null,
      };
    }

    const now = Date.now();
    const grantedSet = new Set(stored.scopes);
    const missing = required.filter((s) => !grantedSet.has(s));
    const hasRefreshToken = Boolean(
      stored.refreshToken &&
        (!stored.refreshExpiresAtMs || stored.refreshExpiresAtMs > now + 60_000),
    );
    const tokenValid = stored.expiresAtMs > now + 30_000 || hasRefreshToken;

    return {
      authorized: true,
      userName: stored.userName,
      openId: stored.openId,
      email: stored.email,
      scopes: [...stored.scopes],
      missingScopes: missing,
      requiredScopes: required,
      canSendViaOpenApi: grantedSet.has("im:message.send_as_user"),
      expiresAt: new Date(stored.expiresAtMs).toISOString(),
      refreshExpiresAt: stored.refreshExpiresAtMs
        ? new Date(stored.refreshExpiresAtMs).toISOString()
        : null,
      hasRefreshToken,
      tokenValid,
      updatedAt: stored.updatedAt,
    };
  }

  private requireAppCreds(): { appId: string; appSecret: string; domain: FeishuDomain } {
    const cfg = this.getConfig();
    if (!cfg.appId || !cfg.appSecret) {
      throw new FeishuAPIError(
        0,
        "未配置飞书 App ID 或 App Secret",
        "请先在「飞书与 AI 配置」页面保存独立自建应用凭证",
      );
    }
    return { appId: cfg.appId, appSecret: cfg.appSecret, domain: cfg.domain };
  }

  // ---- OAuth Flow A: Standard Authorization Code Flow ----

  buildAuthorizeUrl(
    redirectUri: string,
    scopes: string[] = [...COPILOT_REQUIRED_USER_SCOPES],
  ): { url: string; state: string } {
    const { appId, domain } = this.requireAppCreds();
    const state = crypto.randomBytes(16).toString("hex");
    this.pendingOAuthStates.set(state, { redirectUri, createdAtMs: Date.now() });

    // Prune states older than 15 minutes
    const cutoff = Date.now() - 15 * 60_000;
    for (const [k, v] of this.pendingOAuthStates.entries()) {
      if (v.createdAtMs < cutoff) this.pendingOAuthStates.delete(k);
    }

    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      state,
    });
    const url = `${accountsBaseUrl(domain)}/open-apis/authen/v1/authorize?${params.toString()}`;
    return { url, state };
  }

  async exchangeAuthorizationCode(
    code: string,
    state: string,
    fallbackRedirectUri: string,
  ): Promise<SafeFeishuUserAuthStatus> {
    const { appId, appSecret, domain } = this.requireAppCreds();
    const pending = this.pendingOAuthStates.get(state);
    if (!pending) {
      throw new FeishuAPIError(0, "OAuth state 无效或已过期，请重新点击授权登录");
    }
    this.pendingOAuthStates.delete(state);

    const redirectUri = pending.redirectUri || fallbackRedirectUri;
    const tokenResp = await this.postOAuthToken(domain, {
      grant_type: "authorization_code",
      client_id: appId,
      client_secret: appSecret,
      code,
      redirect_uri: redirectUri,
    });

    await this.finalizeAndSaveToken(appId, domain, tokenResp);
    return this.getSafeStatus();
  }

  // ---- OAuth Flow B: Device Authorization Flow (zero redirect URI setup) ----

  async startDeviceAuth(
    scopes: string[] = [...COPILOT_REQUIRED_USER_SCOPES],
  ): Promise<DeviceAuthSessionView> {
    const { appId, appSecret, domain } = this.requireAppCreds();
    const basic = Buffer.from(`${appId}:${appSecret}`, "utf-8").toString("base64");
    const form = new URLSearchParams({
      client_id: appId,
      scope: scopes.join(" "),
    });

    const resp = await fetch(`${accountsBaseUrl(domain)}/oauth/v1/device_authorization`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });

    const data = (await resp.json().catch(() => ({}))) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
      msg?: string;
    };

    if (!resp.ok || !data.device_code || !data.verification_uri) {
      throw new FeishuAPIError(
        resp.status,
        data.error_description || data.error || data.msg || "发起设备码授权失败",
        "请确认应用已开通对应用户权限并发布版本，或改用「网页 OAuth 授权」",
      );
    }

    const sessionId = crypto.randomBytes(12).toString("hex");
    const expiresInSec = Number(data.expires_in) || 300;
    const intervalSeconds = Math.max(2, Number(data.interval) || 5);
    const session: DeviceSessionInternal = {
      sessionId,
      appId,
      domain,
      deviceCode: data.device_code,
      userCode: data.user_code ?? "",
      verificationUrl: data.verification_uri,
      verificationUriComplete: data.verification_uri_complete || data.verification_uri,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      intervalSeconds,
      status: "pending",
      requestedScopes: scopes,
    };

    this.deviceSessions.set(sessionId, session);
    this.scheduleDevicePoll(session, intervalSeconds * 1000);
    return this.toDeviceSessionView(session);
  }

  getDeviceSession(sessionId: string): DeviceAuthSessionView | null {
    const s = this.deviceSessions.get(sessionId);
    if (!s) return null;
    if (s.status === "pending" && Date.now() >= s.expiresAtMs) {
      s.status = "expired";
      if (s.pollTimer) clearTimeout(s.pollTimer);
    }
    return this.toDeviceSessionView(s);
  }

  private toDeviceSessionView(s: DeviceSessionInternal): DeviceAuthSessionView {
    return {
      sessionId: s.sessionId,
      status: s.status,
      userCode: s.userCode,
      verificationUrl: s.verificationUrl,
      verificationUriComplete: s.verificationUriComplete,
      expiresAt: new Date(s.expiresAtMs).toISOString(),
      intervalSeconds: s.intervalSeconds,
      ...(s.error ? { error: s.error } : {}),
    };
  }

  private scheduleDevicePoll(session: DeviceSessionInternal, delayMs: number): void {
    if (session.status !== "pending") return;
    session.pollTimer = setTimeout(() => {
      void this.pollDeviceOnce(session);
    }, delayMs);
  }

  private async pollDeviceOnce(session: DeviceSessionInternal): Promise<void> {
    if (session.status !== "pending") return;
    if (Date.now() >= session.expiresAtMs) {
      session.status = "expired";
      session.error = "设备授权已超时，请重新发起";
      return;
    }

    const cfg = this.getConfig();
    if (!cfg.appId || !cfg.appSecret) {
      session.status = "error";
      session.error = "应用凭证缺失";
      return;
    }

    try {
      const resp = await fetch(`${openApiBaseUrl(session.domain)}/open-apis/authen/v2/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: session.appId,
          client_secret: cfg.appSecret,
          device_code: session.deviceCode,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        code?: number;
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        refresh_token_expires_in?: number;
        refresh_expires_in?: number;
        scope?: string;
        error?: string;
        error_description?: string;
      };

      if (data.access_token) {
        await this.finalizeAndSaveToken(session.appId, session.domain, {
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          expires_in: data.expires_in,
          refresh_token_expires_in: data.refresh_token_expires_in ?? data.refresh_expires_in,
          scope: data.scope || session.requestedScopes.join(" "),
        });
        session.status = "authorized";
        return;
      }

      const errCode = String(data.error ?? "");
      if (errCode === "authorization_pending") {
        this.scheduleDevicePoll(session, session.intervalSeconds * 1000);
        return;
      }
      if (errCode === "slow_down") {
        session.intervalSeconds = Math.min(30, session.intervalSeconds + 5);
        this.scheduleDevicePoll(session, session.intervalSeconds * 1000);
        return;
      }
      if (errCode === "expired_token") {
        session.status = "expired";
        session.error = "设备授权链接已过期，请重新发起";
        return;
      }
      if (errCode === "access_denied") {
        session.status = "denied";
        session.error = "用户取消了授权";
        return;
      }

      session.status = "error";
      session.error = data.error_description || errCode || `HTTP ${resp.status}`;
    } catch (err) {
      // Transient network hiccup: keep polling until expiry
      if (Date.now() < session.expiresAtMs) {
        this.scheduleDevicePoll(session, session.intervalSeconds * 1000);
      } else {
        session.status = "error";
        session.error = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // ---- One-click Feishu App Upgrade (add Phase 2 user scopes + card.action.trigger) ----

  async startAppUpgrade(): Promise<AppUpgradeSessionView> {
    const { appId, domain } = this.requireAppCreds();
    const sessionId = crypto.randomBytes(10).toString("hex");
    const abortController = new AbortController();
    const internal: AppUpgradeSessionInternal = {
      sessionId,
      status: "pending",
      url: "",
      expiresAt: null,
      abortController,
    };
    this.upgradeSessions.set(sessionId, internal);

    const readyPromise = new Promise<AppUpgradeSessionView>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("生成应用权限升级链接超时"));
      }, 15_000);

      void lark
        .registerApp({
          appId,
          domain: domain === "lark" ? "accounts.larksuite.com" : "accounts.feishu.cn",
          signal: abortController.signal,
          addons: {
            scopes: {
              tenant: ["im:message", "im:message:send_as_bot", "im:message:readonly"],
              user: [...COPILOT_REQUIRED_USER_SCOPES],
            },
            callbacks: {
              items: ["card.action.trigger"],
            },
          },
          onQRCodeReady: (info) => {
            clearTimeout(timeout);
            internal.url = info.url;
            internal.expiresAt = info.expireIn
              ? new Date(Date.now() + info.expireIn * 1000).toISOString()
              : null;
            resolve(this.toUpgradeSessionView(internal));
          },
        })
        .then(() => {
          internal.status = "completed";
        })
        .catch((err) => {
          clearTimeout(timeout);
          if (!abortController.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err);
            internal.status = msg.toLowerCase().includes("expire") ? "expired" : "error";
            internal.error = msg;
          }
          if (!internal.url) {
            reject(err);
          }
        });
    });

    return readyPromise;
  }

  getAppUpgradeSession(sessionId: string): AppUpgradeSessionView | null {
    const u = this.upgradeSessions.get(sessionId);
    return u ? this.toUpgradeSessionView(u) : null;
  }

  private toUpgradeSessionView(u: AppUpgradeSessionInternal): AppUpgradeSessionView {
    return {
      sessionId: u.sessionId,
      status: u.status,
      url: u.url,
      expiresAt: u.expiresAt,
      ...(u.error ? { error: u.error } : {}),
    };
  }

  // ---- Token exchange & auto refresh ----

  private async postOAuthToken(
    domain: FeishuDomain,
    body: Record<string, string>,
  ): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    scope?: string;
  }> {
    const resp = await fetch(`${openApiBaseUrl(domain)}/open-apis/authen/v2/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      code?: number;
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      refresh_expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
      msg?: string;
    };

    if (!resp.ok || (data.code && data.code !== 0) || !data.access_token) {
      throw new FeishuAPIError(
        Number(data.code ?? resp.status),
        data.error_description || data.msg || data.error || "获取 user_access_token 失败",
        "请核对应用凭证、重定向 URL 与权限配置",
      );
    }

    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: data.expires_in,
      refresh_token_expires_in: data.refresh_token_expires_in ?? data.refresh_expires_in,
      scope: data.scope,
    };
  }

  private async finalizeAndSaveToken(
    appId: string,
    domain: FeishuDomain,
    tokenResp: {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      scope?: string;
    },
  ): Promise<void> {
    const now = Date.now();
    const expiresAtMs = now + (Number(tokenResp.expires_in) || 7200) * 1000;
    const refreshExpiresAtMs = tokenResp.refresh_token_expires_in
      ? now + Number(tokenResp.refresh_token_expires_in) * 1000
      : null;

    let openId = "";
    let userName = "";
    let email = "";
    try {
      const userResp = await fetch(`${openApiBaseUrl(domain)}/open-apis/authen/v1/user_info`, {
        headers: { Authorization: `Bearer ${tokenResp.access_token}` },
      });
      const userJson = (await userResp.json().catch(() => ({}))) as {
        code?: number;
        data?: { open_id?: string; name?: string; email?: string; enterprise_email?: string };
      };
      if (userJson.code === 0 && userJson.data) {
        openId = userJson.data.open_id ?? "";
        userName = userJson.data.name ?? "";
        email = userJson.data.enterprise_email || userJson.data.email || "";
      }
    } catch {
      // Best-effort user profile lookup
    }

    const existing = this.loadStoredAuth();
    const scopes = (tokenResp.scope ?? "")
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    this.saveStoredAuth({
      appId,
      domain,
      accessToken: tokenResp.access_token,
      refreshToken: tokenResp.refresh_token || existing?.refreshToken || "",
      expiresAtMs,
      refreshExpiresAtMs: refreshExpiresAtMs ?? existing?.refreshExpiresAtMs ?? null,
      scopes: scopes.length ? scopes : existing?.scopes ?? [],
      openId: openId || existing?.openId || "",
      userName: userName || existing?.userName || "",
      email: email || existing?.email || "",
      updatedAt: new Date().toISOString(),
    });
  }

  async getValidAccessToken(): Promise<string> {
    const stored = this.loadStoredAuth();
    if (!stored) {
      throw new FeishuAPIError(
        0,
        "尚未完成飞书用户态 OAuth 授权",
        "请先在「飞书 AI 副驾」页面点击授权登录",
      );
    }

    const now = Date.now();
    if (stored.expiresAtMs > now + 5 * 60_000) {
      return stored.accessToken;
    }

    if (!stored.refreshToken) {
      if (stored.expiresAtMs > now + 15_000) {
        return stored.accessToken;
      }
      throw new FeishuAPIError(
        0,
        "user_access_token 已过期且无 refresh_token",
        "请在开发者后台开启 offline_access 权限后重新授权登录",
      );
    }

    if (!this.refreshInFlight) {
      this.refreshInFlight = (async () => {
        const { appId, appSecret, domain } = this.requireAppCreds();
        const refreshed = await this.postOAuthToken(domain, {
          grant_type: "refresh_token",
          client_id: appId,
          client_secret: appSecret,
          refresh_token: stored.refreshToken,
        });
        await this.finalizeAndSaveToken(appId, domain, refreshed);
        return refreshed.access_token;
      })().finally(() => {
        this.refreshInFlight = null;
      });
    }

    return this.refreshInFlight;
  }

  // ---- Generic user-identity OpenAPI request ----

  private async requestAsUser<T>(opts: {
    method: "GET" | "POST" | "PUT" | "PATCH";
    path: string;
    params?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
  }): Promise<T> {
    const token = await this.getValidAccessToken();
    const { domain } = this.requireAppCreds();

    const url = new URL(`${openApiBaseUrl(domain)}${opts.path}`);
    if (opts.params) {
      for (const [k, v] of Object.entries(opts.params)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const resp = await fetch(url.toString(), {
      method: opts.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(opts.body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });

    const json = (await resp.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: T;
    };

    if (!resp.ok || (json.code !== undefined && json.code !== 0)) {
      const code = Number(json.code ?? resp.status);
      const msg = String(json.msg ?? `HTTP ${resp.status}`);
      throw new FeishuAPIError(code, msg, scopeHintForCode(code, msg));
    }

    return (json.data ?? {}) as T;
  }

  // ---- User-identity IM operations ----

  async listUserChats(opts: {
    types: CopilotChatType[];
    pageSize?: number;
    excludeMuted?: boolean;
    keepMutedLimit?: number;
  }): Promise<FeishuUserChatItem[]> {
    const types = opts.types.length ? opts.types : (["p2p", "group"] as CopilotChatType[]);
    const targetUnmuted = Math.max(1, Math.min(opts.pageSize ?? 20, 100));
    const keepMutedLimit = Math.max(0, Math.min(opts.keepMutedLimit ?? 0, 50));

    // When filtering muted chats, fetch a wider active window (1 API call up to 100)
    // so noisy muted groups occupying the top of ByActiveTimeDesc don't starve unmuted chats.
    const fetchSize = opts.excludeMuted
      ? Math.min(100, Math.max(targetUnmuted * 3, targetUnmuted + keepMutedLimit, 40))
      : targetUnmuted;

    const data = await this.requestAsUser<{
      items?: Array<{
        chat_id?: string;
        name?: string;
        chat_mode?: string;
        p2p_target_id?: string;
        external?: boolean;
      }>;
    }>({
      method: "GET",
      path: "/open-apis/im/v1/chats",
      params: {
        sort_type: "ByActiveTimeDesc",
        types: types.join(","),
        user_id_type: "open_id",
        page_size: fetchSize,
      },
    });

    const items: FeishuUserChatItem[] = (data.items ?? [])
      .filter((c): c is typeof c & { chat_id: string } => Boolean(c.chat_id))
      .map((c) => ({
        chatId: c.chat_id,
        name: c.name?.trim() || (c.chat_mode === "p2p" ? "单聊" : "(未命名群聊)"),
        chatType: c.chat_mode === "p2p" ? "p2p" : "group",
        p2pTargetId: c.p2p_target_id ?? "",
        external: Boolean(c.external),
      }));

    if (!opts.excludeMuted || items.length === 0) {
      return items.slice(0, targetUnmuted).map((c) => ({ ...c, isMuted: false }));
    }

    // Batch query mute settings (max 10 chat IDs per call). Degrade gracefully if scope missing.
    const mutedMap = new Map<string, boolean>();
    const groupChats = items.filter((c) => c.chatType === "group");
    for (let i = 0; i < groupChats.length; i += 10) {
      const chunk = groupChats.slice(i, i + 10).map((c) => c.chatId);
      try {
        const muteRes = await this.requestAsUser<{
          items?: Array<{ chat_id?: string; is_muted?: boolean }>;
        }>({
          method: "POST",
          path: "/open-apis/im/v1/chat_user_setting/batch_query",
          body: { chat_ids: chunk },
        });
        for (const entry of muteRes.items ?? []) {
          if (entry.chat_id) {
            mutedMap.set(entry.chat_id, Boolean(entry.is_muted));
          }
        }
      } catch (err) {
        if (err instanceof FeishuAPIError && (err.code === 99991679 || err.code === 99991672)) {
          break;
        }
      }

      // Stop querying remaining chunks once both quotas are already satisfied
      let unmutedSeen = 0;
      let mutedSeen = 0;
      let unresolved = false;
      for (const c of items) {
        if (c.chatType === "p2p") {
          unmutedSeen += 1;
        } else if (mutedMap.has(c.chatId)) {
          if (mutedMap.get(c.chatId)) mutedSeen += 1;
          else unmutedSeen += 1;
        } else {
          unresolved = true;
          break;
        }
      }
      if (!unresolved && unmutedSeen >= targetUnmuted && mutedSeen >= keepMutedLimit) {
        break;
      }
    }

    const unmuted: FeishuUserChatItem[] = [];
    const muted: FeishuUserChatItem[] = [];
    for (const c of items) {
      const isMuted = c.chatType === "group" ? (mutedMap.get(c.chatId) ?? false) : false;
      if (isMuted) {
        if (muted.length < keepMutedLimit) {
          muted.push({ ...c, isMuted: true });
        }
      } else if (unmuted.length < targetUnmuted) {
        unmuted.push({ ...c, isMuted: false });
      }
      if (unmuted.length >= targetUnmuted && muted.length >= keepMutedLimit) {
        break;
      }
    }

    return [...unmuted, ...muted];
  }

  private mapRawMessages(
    rawItems: Array<{
      message_id?: string;
      chat_id?: string;
      msg_type?: string;
      create_time?: string;
      deleted?: boolean;
      thread_id?: string;
      body?: { content?: string };
      mentions?: Array<{
        key?: string;
        id?: string;
        id_type?: string;
        name?: string;
      }>;
      sender?: {
        id?: string;
        sender_type?: string;
        sender_name?: string;
      };
    }>,
    fallbackChatId: string,
  ): FeishuUserMessageItem[] {
    const ownerOpenId = this.loadStoredAuth()?.openId ?? "";

    return rawItems
      .filter((m): m is typeof m & { message_id: string } => Boolean(m.message_id))
      .map((m) => {
        const rawTs = Number(m.create_time ?? 0);
        const createdAtMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
        const msgType = m.msg_type ?? "text";
        const rawContent = m.body?.content ?? "";

        const apiMentions: FeishuMessageMention[] = (m.mentions ?? [])
          .filter((mt) => Boolean(mt && (mt.id || mt.key)))
          .map((mt) => ({
            key: String(mt.key ?? ""),
            id: String(mt.id ?? ""),
            idType: String(mt.id_type ?? ""),
            name: String(mt.name ?? ""),
          }));
        const extraMentions =
          msgType === "post"
            ? extractPostAtMentions(rawContent)
            : msgType === "interactive"
              ? extractInteractiveAtMentions(rawContent)
              : [];
        const mergedMentions: FeishuMessageMention[] = [...apiMentions];
        for (const em of extraMentions) {
          if (!mergedMentions.some((existing) => existing.id && existing.id === em.id)) {
            mergedMentions.push(em);
          }
        }

        const mentionedAll = mergedMentions.some(
          (mt) => mt.key === "@_all" || mt.id === "all" || mt.id === "@_all",
        );
        const mentionedMe = Boolean(
          ownerOpenId &&
            mergedMentions.some(
              (mt) => mt.id === ownerOpenId && (!mt.idType || mt.idType === "open_id"),
            ),
        );

        return {
          messageId: m.message_id,
          chatId: m.chat_id || fallbackChatId,
          msgType,
          text: parseFeishuMessageContent(msgType, rawContent, mergedMentions),
          senderId: m.sender?.id ?? "",
          senderType: m.sender?.sender_type ?? "",
          senderName: m.sender?.sender_name?.trim() || "",
          createdAtMs: Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : Date.now(),
          createdAtIso:
            Number.isFinite(createdAtMs) && createdAtMs > 0
              ? new Date(createdAtMs).toISOString()
              : new Date().toISOString(),
          deleted: Boolean(m.deleted),
          threadId: m.thread_id ?? "",
          ...(mergedMentions.length > 0 ? { mentions: mergedMentions } : {}),
          mentionedMe,
          mentionedAll,
        };
      });
  }

  async listChatMessages(
    chatId: string,
    opts: { pageSize?: number; startTimeSec?: number; onlyThreadRoots?: boolean } = {},
  ): Promise<FeishuUserMessageItem[]> {
    const pageSize = Math.max(1, Math.min(opts.pageSize ?? 15, 50));
    const data = await this.requestAsUser<{
      items?: Array<{
        message_id?: string;
        chat_id?: string;
        msg_type?: string;
        create_time?: string;
        deleted?: boolean;
        thread_id?: string;
        body?: { content?: string };
        mentions?: Array<{
          key?: string;
          id?: string;
          id_type?: string;
          name?: string;
        }>;
        sender?: {
          id?: string;
          sender_type?: string;
          sender_name?: string;
        };
      }>;
    }>({
      method: "GET",
      path: "/open-apis/im/v1/messages",
      params: {
        container_id_type: "chat",
        container_id: chatId,
        sort_type: "ByCreateTimeDesc",
        page_size: pageSize,
        with_sender_name: "true",
        ...(opts.onlyThreadRoots ? { only_thread_root_messages: "true" } : {}),
        ...(opts.startTimeSec ? { start_time: String(Math.floor(opts.startTimeSec)) } : {}),
      },
    });

    return this.mapRawMessages(data.items ?? [], chatId);
  }

  async listThreadMessages(
    threadId: string,
    chatId: string,
    opts: { pageSize?: number } = {},
  ): Promise<FeishuUserMessageItem[]> {
    if (!threadId) return [];
    const pageSize = Math.max(1, Math.min(opts.pageSize ?? 10, 50));
    const data = await this.requestAsUser<{
      items?: Array<{
        message_id?: string;
        chat_id?: string;
        msg_type?: string;
        create_time?: string;
        deleted?: boolean;
        thread_id?: string;
        body?: { content?: string };
        mentions?: Array<{
          key?: string;
          id?: string;
          id_type?: string;
          name?: string;
        }>;
        sender?: {
          id?: string;
          sender_type?: string;
          sender_name?: string;
        };
      }>;
    }>({
      method: "GET",
      path: "/open-apis/im/v1/messages",
      params: {
        container_id_type: "thread",
        container_id: threadId,
        sort_type: "ByCreateTimeDesc",
        page_size: pageSize,
        with_sender_name: "true",
      },
    });

    return this.mapRawMessages(data.items ?? [], chatId);
  }

  async batchGetReadStatus(messageIds: string[]): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const unique = Array.from(new Set(messageIds.filter(Boolean)));
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const data = await this.requestAsUser<{
        items?: Array<{ message_id?: string; is_read?: boolean }>;
      }>({
        method: "POST",
        path: "/open-apis/im/v1/messages/read_status",
        body: { message_ids: chunk },
      });
      for (const item of data.items ?? []) {
        if (item.message_id) {
          result.set(item.message_id, Boolean(item.is_read));
        }
      }
    }
    return result;
  }

  async replyMessageAsUser(
    messageId: string,
    text: string,
    uuid?: string,
  ): Promise<string> {
    const clean = text.trim();
    if (!clean) {
      throw new FeishuAPIError(0, "回复内容不能为空");
    }
    const data = await this.requestAsUser<{ message_id?: string }>({
      method: "POST",
      path: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      body: {
        msg_type: "text",
        content: JSON.stringify({ text: clean }),
        ...(uuid ? { uuid } : {}),
      },
    });
    return data.message_id ?? "";
  }

  async sendChatMessageAsUser(
    chatId: string,
    text: string,
    uuid?: string,
  ): Promise<string> {
    const clean = text.trim();
    if (!clean) {
      throw new FeishuAPIError(0, "消息内容不能为空");
    }
    const data = await this.requestAsUser<{ message_id?: string }>({
      method: "POST",
      path: "/open-apis/im/v1/messages",
      params: { receive_id_type: "chat_id" },
      body: {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text: clean }),
        ...(uuid ? { uuid } : {}),
      },
    });
    return data.message_id ?? "";
  }
}
