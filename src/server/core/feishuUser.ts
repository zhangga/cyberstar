import crypto from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  COPILOT_OPTIONAL_CALENDAR_SCOPES,
  COPILOT_REQUIRED_USER_SCOPES,
  normalizeFeishuEmojiType,
  type AppUpgradeSessionView,
  type CopilotChatType,
  type DeviceAuthSessionView,
  type FeishuCalendarEventItem,
  type FeishuConfig,
  type FeishuDomain,
  type SafeFeishuUserAuthStatus,
} from "../../shared/schemas.js";
import type { Storage } from "../storage.js";
import { FeishuAPIError } from "./feishu.js";
import {
  NOOP_SECRET_CIPHER,
  protectSecret,
  unprotectSecret,
  type SecretCipher,
} from "./secretStore.js";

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

export interface FeishuMessageReactionItem {
  reactionId: string;
  emojiType: string;
  operatorId: string;
  operatorType: string;
  actionTimeMs: number;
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
  parentId?: string;
  rootId?: string;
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

function collectAtMentionsFromValue(val: unknown, out: FeishuMessageMention[]): void {
  if (typeof val === "string") {
    if (!val.includes("<at")) return;
    const re = /<at\s+id=["']?([^"'\s>\\]+)["']?\s*>/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(val)) !== null) {
      const id = match[1]?.trim() ?? "";
      if (!id) continue;
      out.push({
        key: id === "all" ? "@_all" : "",
        id,
        idType: id === "all" ? "" : "open_id",
        name: id === "all" ? "所有人" : "",
      });
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectAtMentionsFromValue(item, out);
    return;
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (obj.tag === "at" && typeof obj.user_id === "string" && obj.user_id.trim()) {
      const id = obj.user_id.trim();
      out.push({
        key: id === "all" ? "@_all" : "",
        id,
        idType: id === "all" ? "" : "open_id",
        name: typeof obj.user_name === "string" ? obj.user_name : id === "all" ? "所有人" : "",
      });
    }
    for (const child of Object.values(obj)) {
      collectAtMentionsFromValue(child, out);
    }
  }
}

export function extractInteractiveAtMentions(rawContent: string): FeishuMessageMention[] {
  if (!rawContent || (!rawContent.includes("<at") && !rawContent.includes('"at"'))) return [];
  const found: FeishuMessageMention[] = [];
  try {
    const parsed = JSON.parse(rawContent) as unknown;
    collectAtMentionsFromValue(parsed, found);
    if (found.length > 0) return found;
  } catch {
    // Fall back to regex supporting both raw and JSON-escaped quotes
  }
  const re = /<at\s+id=(?:\\?["'])?([^"'\s>\\]+)(?:\\?["'])?\s*>/gi;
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

const DEFAULT_FEISHU_FETCH_TIMEOUT_MS = 18_000;
const REACTIVE_REFRESH_CODES = new Set([99991668, 99991669, 99991677, 20003]);

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FEISHU_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`飞书接口请求超时（>${Math.round(timeoutMs / 1000)}s）：${url.split("?")[0]}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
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
      let text = String(parsed.text ?? "").trim();
      // Feishu edited text messages occasionally wrap lines in simple <p>...</p> tags
      if (text.startsWith("<p>") && text.endsWith("</p>")) {
        text = text
          .replace(/<\/p>\s*<p>/gi, "\n")
          .replace(/^<p>|<\/p>$/gi, "")
          .trim();
      }
      return applyMentionReplacements(text, mentions);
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
  private authGeneration = 0;
  private disposed = false;
  private cachedPrimaryCalendar: { openId: string; calendarId: string; cachedAtMs: number } | null =
    null;

  constructor(
    private readonly getConfig: () => FeishuConfig,
    private readonly storage: Storage,
    private readonly secretCipher: SecretCipher = NOOP_SECRET_CIPHER,
  ) {}

  private pruneSessions(): void {
    const now = Date.now();
    for (const [id, s] of this.deviceSessions.entries()) {
      if (s.status !== "pending" && now - s.expiresAtMs > 10 * 60_000) {
        this.deviceSessions.delete(id);
      }
    }
    while (this.deviceSessions.size > 30) {
      const oldest = this.deviceSessions.keys().next().value;
      if (!oldest) break;
      const old = this.deviceSessions.get(oldest);
      if (old?.pollTimer) clearTimeout(old.pollTimer);
      this.deviceSessions.delete(oldest);
    }
    while (this.upgradeSessions.size > 20) {
      const oldest = this.upgradeSessions.keys().next().value;
      if (!oldest) break;
      const old = this.upgradeSessions.get(oldest);
      old?.abortController.abort();
      this.upgradeSessions.delete(oldest);
    }
    const stateCutoff = now - 15 * 60_000;
    for (const [k, v] of this.pendingOAuthStates.entries()) {
      if (v.createdAtMs < stateCutoff) this.pendingOAuthStates.delete(k);
    }
    while (this.pendingOAuthStates.size > 100) {
      const oldest = this.pendingOAuthStates.keys().next().value;
      if (!oldest) break;
      this.pendingOAuthStates.delete(oldest);
    }
  }

  private loadStoredAuth(): StoredUserAuth | null {
    const raw = this.storage.getKv<StoredUserAuth>(USER_AUTH_KV_KEY);
    if (!raw || typeof raw !== "object" || !raw.accessToken) return null;
    const cfg = this.getConfig();
    if (cfg.appId && raw.appId && raw.appId !== cfg.appId) {
      return null;
    }
    const decAccess = unprotectSecret(raw.accessToken, this.secretCipher);
    const decRefresh = unprotectSecret(raw.refreshToken || "", this.secretCipher);
    if (decAccess.undecryptable || !decAccess.value) {
      return null;
    }
    const decoded: StoredUserAuth = {
      ...raw,
      accessToken: decAccess.value,
      refreshToken: decRefresh.undecryptable ? "" : decRefresh.value,
    };
    if (
      this.secretCipher.available &&
      (!decAccess.wasEncrypted || (decoded.refreshToken && !decRefresh.wasEncrypted))
    ) {
      this.saveStoredAuth(decoded);
    }
    return decoded;
  }

  private saveStoredAuth(auth: StoredUserAuth): void {
    const protectedAuth: StoredUserAuth = {
      ...auth,
      accessToken: protectSecret(auth.accessToken, this.secretCipher),
      refreshToken: protectSecret(auth.refreshToken, this.secretCipher),
    };
    this.storage.setKv(USER_AUTH_KV_KEY, protectedAuth);
  }

  logout(): void {
    this.authGeneration += 1;
    this.refreshInFlight = null;
    this.cachedPrimaryCalendar = null;
    this.storage.deleteKv(USER_AUTH_KV_KEY);
  }

  dispose(): void {
    this.disposed = true;
    this.authGeneration += 1;
    for (const s of this.deviceSessions.values()) {
      if (s.pollTimer) clearTimeout(s.pollTimer);
    }
    this.deviceSessions.clear();
    for (const u of this.upgradeSessions.values()) {
      u.abortController.abort();
    }
    this.upgradeSessions.clear();
    this.pendingOAuthStates.clear();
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
        canReactViaOpenApi: false,
        canReadReactionsViaOpenApi: false,
        canReadCalendarViaOpenApi: false,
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
      canReactViaOpenApi:
        grantedSet.has("im:message.reactions:write_only") ||
        grantedSet.has("im:message:write_only"),
      canReadReactionsViaOpenApi:
        grantedSet.has("im:message.reactions:read") ||
        grantedSet.has("im:message:readonly"),
      canReadCalendarViaOpenApi:
        grantedSet.has("calendar:calendar.event:read") ||
        grantedSet.has("calendar:calendar:readonly") ||
        grantedSet.has("calendar:calendar"),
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
    this.pendingOAuthStates.delete(state);
    if (!pending || Date.now() - pending.createdAtMs > 15 * 60_000) {
      throw new FeishuAPIError(0, "OAuth state 无效或已过期，请重新点击授权登录");
    }

    const gen = this.authGeneration;
    const redirectUri = pending.redirectUri || fallbackRedirectUri;
    const tokenResp = await this.postOAuthToken(domain, {
      grant_type: "authorization_code",
      client_id: appId,
      client_secret: appSecret,
      code,
      redirect_uri: redirectUri,
    });

    await this.finalizeAndSaveToken(appId, domain, tokenResp, gen);
    return this.getSafeStatus();
  }

  // ---- OAuth Flow B: Device Authorization Flow (zero redirect URI setup) ----

  async startDeviceAuth(
    explicitScopes?: string[],
  ): Promise<DeviceAuthSessionView> {
    const { appId, appSecret, domain } = this.requireAppCreds();
    const basic = Buffer.from(`${appId}:${appSecret}`, "utf-8").toString("base64");

    const requestDevice = async (reqScopes: string[]) => {
      const form = new URLSearchParams({
        client_id: appId,
        scope: reqScopes.join(" "),
      });
      const resp = await fetchWithTimeout(
        `${accountsBaseUrl(domain)}/oauth/v1/device_authorization`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${basic}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        },
      );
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
      return { resp, data, reqScopes };
    };

    this.pruneSessions();
    // Try requesting core + optional read-only calendar scopes first; gracefully fall back
    // to core-only scopes if the Feishu app hasn't enabled calendar scopes yet.
    const desiredScopes = explicitScopes ?? [
      ...COPILOT_REQUIRED_USER_SCOPES,
      ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
    ];
    let attempt = await requestDevice(desiredScopes);
    if (
      !explicitScopes &&
      (!attempt.resp.ok || !attempt.data.device_code) &&
      String(attempt.data.error ?? attempt.data.error_description ?? attempt.data.msg ?? "")
        .toLowerCase()
        .includes("scope")
    ) {
      attempt = await requestDevice([...COPILOT_REQUIRED_USER_SCOPES]);
    }
    const { resp, data, reqScopes: scopes } = attempt;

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
    if (this.disposed || session.status !== "pending") return;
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
    if (cfg.appId !== session.appId) {
      session.status = "error";
      session.error = "应用 App ID 已变更，请重新发起授权";
      return;
    }

    const gen = this.authGeneration;
    try {
      const resp = await fetchWithTimeout(
        `${openApiBaseUrl(session.domain)}/open-apis/authen/v2/oauth/token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: session.appId,
            client_secret: cfg.appSecret,
            device_code: session.deviceCode,
          }),
        },
      );
      if (this.disposed) return;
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
        await this.finalizeAndSaveToken(
          session.appId,
          session.domain,
          {
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            expires_in: data.expires_in,
            refresh_token_expires_in: data.refresh_token_expires_in ?? data.refresh_expires_in,
            scope: data.scope || session.requestedScopes.join(" "),
          },
          gen,
        );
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
    this.pruneSessions();
    this.upgradeSessions.set(sessionId, internal);

    const readyPromise = new Promise<AppUpgradeSessionView>((resolve, reject) => {
      const timeout = setTimeout(() => {
        abortController.abort();
        internal.status = "expired";
        internal.error = "生成应用权限升级链接超时";
        this.upgradeSessions.delete(sessionId);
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
              user: [
                ...COPILOT_REQUIRED_USER_SCOPES,
                "im:message.reactions:read",
                "im:message.reactions:write_only",
                ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
              ],
            },
            events: {
              items: {
                tenant: ["im.message.receive_v1"],
              },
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
    const resp = await fetchWithTimeout(
      `${openApiBaseUrl(domain)}/open-apis/authen/v2/oauth/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
      },
    );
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
    expectedGeneration?: number,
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
      const userResp = await fetchWithTimeout(
        `${openApiBaseUrl(domain)}/open-apis/authen/v1/user_info`,
        {
          headers: { Authorization: `Bearer ${tokenResp.access_token}` },
        },
        12_000,
      );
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

    // Abort save if user logged out or client was disposed while refresh/user_info was in flight
    if (
      this.disposed ||
      (expectedGeneration !== undefined && expectedGeneration !== this.authGeneration)
    ) {
      return;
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

  async getValidAccessToken(opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const stored = this.loadStoredAuth();
    if (!stored) {
      throw new FeishuAPIError(
        0,
        "尚未完成飞书用户态 OAuth 授权",
        "请先在「飞书 AI 副驾」页面点击授权登录",
      );
    }

    const now = Date.now();
    if (!opts.forceRefresh && stored.expiresAtMs > now + 5 * 60_000) {
      return stored.accessToken;
    }

    const refreshUsable = Boolean(
      stored.refreshToken &&
        (!stored.refreshExpiresAtMs || stored.refreshExpiresAtMs > now + 30_000),
    );
    if (!refreshUsable) {
      if (!opts.forceRefresh && stored.expiresAtMs > now + 15_000) {
        return stored.accessToken;
      }
      throw new FeishuAPIError(
        0,
        stored.refreshToken
          ? "refresh_token 已过期，请重新完成飞书用户态授权登录"
          : "user_access_token 已过期且无 refresh_token",
        "请在「飞书 AI 副驾」页面重新授权登录（确保应用已开启 offline_access）",
      );
    }

    const gen = this.authGeneration;
    if (!this.refreshInFlight) {
      this.refreshInFlight = (async () => {
        const { appId, appSecret, domain } = this.requireAppCreds();
        const refreshed = await this.postOAuthToken(domain, {
          grant_type: "refresh_token",
          client_id: appId,
          client_secret: appSecret,
          refresh_token: stored.refreshToken,
        });
        await this.finalizeAndSaveToken(appId, domain, refreshed, gen);
        if (this.disposed || gen !== this.authGeneration) {
          throw new FeishuAPIError(0, "登录态已注销，刷新已中止");
        }
        return refreshed.access_token;
      })().finally(() => {
        this.refreshInFlight = null;
      });
    }

    try {
      return await this.refreshInFlight;
    } catch (err) {
      // If proactive refresh hit a transient error while current access token still has time, fall back cleanly
      if (!opts.forceRefresh && stored.expiresAtMs > now + 30_000) {
        return stored.accessToken;
      }
      throw err;
    }
  }

  // ---- Generic user-identity OpenAPI request ----

  private async requestAsUser<T>(opts: {
    method: "GET" | "POST" | "PUT" | "PATCH";
    path: string;
    params?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
  }): Promise<T> {
    const { domain } = this.requireAppCreds();
    const url = new URL(`${openApiBaseUrl(domain)}${opts.path}`);
    if (opts.params) {
      for (const [k, v] of Object.entries(opts.params)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    let retriedAuth = false;
    let attempt = 0;

    while (true) {
      const token = await this.getValidAccessToken({ forceRefresh: retriedAuth && attempt === 0 });
      let resp: Response;
      try {
        resp = await fetchWithTimeout(url.toString(), {
          method: opts.method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(opts.body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
      } catch (err) {
        if (opts.method === "GET" && attempt < 2) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw err;
      }

      // Bounded retry on HTTP 429 or transient 5xx for idempotent GET calls
      if ((resp.status === 429 || resp.status >= 500) && opts.method === "GET" && attempt < 2) {
        attempt += 1;
        const retryAfterSec = Number.parseFloat(resp.headers.get("retry-after") ?? "");
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 5_000)
            : 500 * attempt;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      const json = (await resp.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        data?: T;
      };

      const errCode = Number(json.code ?? resp.status);
      const isAuthExpired =
        resp.status === 401 || REACTIVE_REFRESH_CODES.has(errCode);
      if (isAuthExpired && !retriedAuth) {
        retriedAuth = true;
        attempt = 0;
        continue;
      }

      if (!resp.ok || (json.code !== undefined && json.code !== 0)) {
        const msg = String(json.msg ?? `HTTP ${resp.status}`);
        throw new FeishuAPIError(errCode, msg, scopeHintForCode(errCode, msg));
      }

      return (json.data ?? {}) as T;
    }
  }

  // ---- User-identity IM operations ----

  private async fetchChatsByTypes(
    types: CopilotChatType[],
    pageSize: number,
  ): Promise<FeishuUserChatItem[]> {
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
        page_size: Math.max(1, Math.min(pageSize, 100)),
      },
    });

    return (data.items ?? [])
      .filter((c): c is typeof c & { chat_id: string } => Boolean(c.chat_id))
      .map((c) => ({
        chatId: c.chat_id,
        name: c.name?.trim() || (c.chat_mode === "p2p" ? "单聊" : "(未命名群聊)"),
        chatType: c.chat_mode === "p2p" ? "p2p" : "group",
        p2pTargetId: c.p2p_target_id ?? "",
        external: Boolean(c.external),
      }));
  }

  async listUserChats(opts: {
    types: CopilotChatType[];
    pageSize?: number;
    excludeMuted?: boolean;
    keepMutedLimit?: number;
  }): Promise<FeishuUserChatItem[]> {
    const types = opts.types.length ? opts.types : (["p2p", "group"] as CopilotChatType[]);
    const targetUnmuted = Math.max(1, Math.min(opts.pageSize ?? 20, 100));
    const keepMutedLimit = Math.max(0, Math.min(opts.keepMutedLimit ?? 0, 50));
    const wantsP2P = types.includes("p2p");
    const wantsGroup = types.includes("group");

    // Fetch P2P and Group separately when both are requested so high-volume company groups
    // never crowd out recent P2P chats (e.g. from 2-3 hours ago) out of the active window!
    let p2pItems: FeishuUserChatItem[] = [];
    let groupItems: FeishuUserChatItem[] = [];

    if (wantsP2P && wantsGroup) {
      const p2pLimit = Math.min(50, Math.max(targetUnmuted, 20));
      const groupFetchSize = opts.excludeMuted
        ? Math.min(100, Math.max(targetUnmuted * 4, targetUnmuted + keepMutedLimit, 60))
        : Math.min(100, Math.max(targetUnmuted, 20));
      [p2pItems, groupItems] = await Promise.all([
        this.fetchChatsByTypes(["p2p"], p2pLimit),
        this.fetchChatsByTypes(["group"], groupFetchSize),
      ]);
    } else if (wantsP2P) {
      p2pItems = await this.fetchChatsByTypes(["p2p"], targetUnmuted);
    } else {
      const groupFetchSize = opts.excludeMuted
        ? Math.min(100, Math.max(targetUnmuted * 4, targetUnmuted + keepMutedLimit, 60))
        : targetUnmuted;
      groupItems = await this.fetchChatsByTypes(["group"], groupFetchSize);
    }

    const p2pResults = p2pItems.map((c) => ({ ...c, isMuted: false }));

    if (!wantsGroup || groupItems.length === 0) {
      return p2pResults;
    }

    if (!opts.excludeMuted) {
      return [
        ...p2pResults,
        ...groupItems.slice(0, targetUnmuted).map((c) => ({ ...c, isMuted: false })),
      ];
    }

    // Batch query mute settings on group chats (max 10 chat IDs per call). Degrade gracefully if scope missing.
    const mutedMap = new Map<string, boolean>();
    for (let i = 0; i < groupItems.length; i += 10) {
      const chunk = groupItems.slice(i, i + 10).map((c) => c.chatId);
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
        if (
          err instanceof FeishuAPIError &&
          (err.code === 0 || err.code === 99991679 || err.code === 99991672 || err.code === 99991668)
        ) {
          break;
        }
      }

      let unmutedSeen = 0;
      let mutedSeen = 0;
      let unresolved = false;
      for (const c of groupItems) {
        if (mutedMap.has(c.chatId)) {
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

    const unmutedGroups: FeishuUserChatItem[] = [];
    const mutedGroups: FeishuUserChatItem[] = [];
    for (const c of groupItems) {
      const isMuted = mutedMap.get(c.chatId) ?? false;
      if (isMuted) {
        if (mutedGroups.length < keepMutedLimit) {
          mutedGroups.push({ ...c, isMuted: true });
        }
      } else if (unmutedGroups.length < targetUnmuted) {
        unmutedGroups.push({ ...c, isMuted: false });
      }
      if (unmutedGroups.length >= targetUnmuted && mutedGroups.length >= keepMutedLimit) {
        break;
      }
    }

    const seen = new Set<string>();
    const merged: FeishuUserChatItem[] = [];
    for (const c of [...p2pResults, ...unmutedGroups, ...mutedGroups]) {
      if (seen.has(c.chatId)) continue;
      seen.add(c.chatId);
      merged.push(c);
    }
    return merged;
  }

  private mapRawMessages(
    rawItems: Array<{
      message_id?: string;
      chat_id?: string;
      msg_type?: string;
      create_time?: string;
      deleted?: boolean;
      thread_id?: string;
      parent_id?: string;
      root_id?: string;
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
          ...(m.parent_id ? { parentId: m.parent_id } : {}),
          ...(m.root_id ? { rootId: m.root_id } : {}),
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
        parent_id?: string;
        root_id?: string;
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
        parent_id?: string;
        root_id?: string;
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

  /**
   * Add an official Feishu emoji reaction to a specific message as the authorized user.
   * Uses `im:message.reactions:write_only` user_access_token directly (fast, zero browser automation).
   */
  async addMessageReactionAsUser(
    messageId: string,
    emojiType: string,
  ): Promise<{ reactionId: string; emojiType: string }> {
    const cleanMsgId = messageId.trim();
    if (!cleanMsgId) {
      throw new FeishuAPIError(0, "缺少目标消息 ID，无法添加表情回复");
    }
    const normalized = normalizeFeishuEmojiType(emojiType) || emojiType.trim();
    if (!normalized) {
      throw new FeishuAPIError(0, "表情类型不能为空");
    }
    const data = await this.requestAsUser<{
      reaction_id?: string;
      reaction_type?: { emoji_type?: string };
    }>({
      method: "POST",
      path: `/open-apis/im/v1/messages/${encodeURIComponent(cleanMsgId)}/reactions`,
      body: {
        reaction_type: { emoji_type: normalized },
      },
    });
    return {
      reactionId: data.reaction_id ?? "",
      emojiType: data.reaction_type?.emoji_type ?? normalized,
    };
  }

  /**
   * Batch query message reactions filtered by an optional `emojiType` (e.g. `"Typing"`).
   * Splits into server-capped batches of 20 message IDs (`page_size_per_message` <= 10).
   * Degrades gracefully to empty map if the user lacks `im:message.reactions:read`.
   */
  async batchQueryMessageReactions(
    messageIds: string[],
    emojiType?: string,
  ): Promise<Map<string, FeishuMessageReactionItem[]>> {
    const result = new Map<string, FeishuMessageReactionItem[]>();
    const unique = Array.from(new Set(messageIds.filter(Boolean)));
    if (unique.length === 0) return result;

    const filterType = emojiType?.trim() || "";
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += 20) {
      chunks.push(unique.slice(i, i + 20));
    }

    let abortedOnAuth = false;
    const concurrency = 4;
    for (let idx = 0; idx < chunks.length && !abortedOnAuth; idx += concurrency) {
      const wave = chunks.slice(idx, idx + concurrency);
      await Promise.all(
        wave.map(async (chunk) => {
          if (abortedOnAuth) return;
          try {
            const data = await this.requestAsUser<{
              success_msg_reaction_details?: Array<{
                message_id?: string;
                message_reaction_items?: Array<{
                  reaction_id?: string;
                  emoji_type?: string;
                  reaction_type?: { emoji_type?: string };
                  action_time?: string;
                  operator?: {
                    operator_id?: string;
                    operator_type?: string;
                    id?: string;
                  };
                }>;
              }>;
            }>({
              method: "POST",
              path: "/open-apis/im/v1/messages/reactions/batch_query",
              params: { user_id_type: "open_id" },
              body: {
                queries: chunk.map((id) => ({ message_id: id })),
                page_size_per_message: 10,
                ...(filterType ? { reaction_type: filterType } : {}),
              },
            });

            for (const detail of data.success_msg_reaction_details ?? []) {
              const mid = detail.message_id?.trim();
              if (!mid) continue;
              const items: FeishuMessageReactionItem[] = [];
              for (const raw of detail.message_reaction_items ?? []) {
                const rawTs = Number(raw.action_time ?? 0);
                const actionTimeMs =
                  Number.isFinite(rawTs) && rawTs > 0
                    ? rawTs > 1e12
                      ? rawTs
                      : rawTs * 1000
                    : 0;
                const eType = String(
                  raw.emoji_type ?? raw.reaction_type?.emoji_type ?? filterType,
                ).trim();
                const opId = String(raw.operator?.operator_id ?? raw.operator?.id ?? "").trim();
                const opType = String(raw.operator?.operator_type ?? "user").trim();
                items.push({
                  // batch_query omits reaction_id, so include actionTimeMs so removing & re-adding triggers cleanly
                  reactionId:
                    String(raw.reaction_id ?? "").trim() ||
                    `${mid}:${opId}:${eType}:${actionTimeMs}`,
                  emojiType: eType,
                  operatorId: opId,
                  operatorType: opType,
                  actionTimeMs,
                });
              }
              if (items.length > 0) {
                result.set(mid, items);
              }
            }
          } catch (err) {
            if (
              err instanceof FeishuAPIError &&
              (err.code === 0 ||
                err.code === 99991679 ||
                err.code === 99991672 ||
                err.code === 99991668)
            ) {
              abortedOnAuth = true;
            }
          }
        }),
      );
    }

    return result;
  }

  // ---- Feishu Calendar v4 (read-only) ----

  async getPrimaryCalendarId(): Promise<string> {
    const openId = this.getSafeStatus().openId;
    if (
      this.cachedPrimaryCalendar &&
      this.cachedPrimaryCalendar.openId === openId &&
      Date.now() - this.cachedPrimaryCalendar.cachedAtMs < 6 * 60 * 60_000
    ) {
      return this.cachedPrimaryCalendar.calendarId;
    }

    const data = await this.requestAsUser<{
      calendars?: Array<{ calendar?: { calendar_id?: string } }>;
    }>({
      method: "POST",
      path: "/open-apis/calendar/v4/calendars/primary",
      body: {},
    });

    const calendarId =
      data?.calendars?.[0]?.calendar?.calendar_id?.trim() || "primary";
    this.cachedPrimaryCalendar = { openId, calendarId, cachedAtMs: Date.now() };
    return calendarId;
  }

  /**
   * Read the authorized user's upcoming Feishu primary-calendar events in [startMs, endMs].
   * Prefers `instance_view` (expands recurring events) and falls back to `events` list.
   */
  async listCalendarEvents(startMs: number, endMs: number): Promise<FeishuCalendarEventItem[]> {
    const calendarId = await this.getPrimaryCalendarId();
    const startSec = String(Math.floor(startMs / 1000));
    const endSec = String(Math.ceil(endMs / 1000));

    type RawCalEvent = {
      event_id?: string;
      summary?: string;
      status?: string;
      rsvp_status?: string;
      start_time?: { timestamp?: string; date?: string };
      end_time?: { timestamp?: string; date?: string };
      location?: { name?: string; address?: string };
    };

    const parseRawTime = (
      t: { timestamp?: string; date?: string } | undefined,
    ): { ms: number; isAllDay: boolean } => {
      if (!t) return { ms: 0, isAllDay: false };
      if (t.timestamp && /^\d+$/.test(t.timestamp.trim())) {
        const n = Number(t.timestamp.trim());
        return { ms: n > 1e12 ? n : n * 1000, isAllDay: false };
      }
      if (t.date && /^\d{4}-\d{2}-\d{2}$/.test(t.date.trim())) {
        const [y, m, d] = t.date.trim().split("-").map((x) => Number.parseInt(x, 10));
        const base = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
        return { ms: base, isAllDay: true };
      }
      return { ms: 0, isAllDay: false };
    };

    let rawItems: RawCalEvent[] = [];
    try {
      const iv = await this.requestAsUser<{ items?: RawCalEvent[] }>({
        method: "GET",
        path: `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events/instance_view`,
        params: {
          start_time: startSec,
          end_time: endSec,
        },
      });
      rawItems = iv?.items ?? [];
    } catch {
      const list = await this.requestAsUser<{ items?: RawCalEvent[] }>({
        method: "GET",
        path: `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events`,
        params: {
          start_time: startSec,
          end_time: endSec,
          page_size: 50,
        },
      });
      rawItems = list?.items ?? [];
    }

    const events: FeishuCalendarEventItem[] = [];
    for (const raw of rawItems) {
      const status = String(raw.status ?? "confirmed").toLowerCase();
      const rsvp = String(raw.rsvp_status ?? "").toLowerCase();
      if (status === "cancelled" || rsvp === "declined") continue;

      const s = parseRawTime(raw.start_time);
      const e = parseRawTime(raw.end_time);
      const isAllDay = s.isAllDay || e.isAllDay;
      const endMsResolved = isAllDay && s.ms > 0 && e.ms <= s.ms ? s.ms + 86_400_000 : e.ms;
      if (s.ms <= 0 || endMsResolved <= s.ms) continue;

      events.push({
        eventId: String(raw.event_id ?? "").trim(),
        summary: String(raw.summary ?? "").trim() || "（无标题日程）",
        startMs: s.ms,
        endMs: endMsResolved,
        isAllDay,
        location: String(raw.location?.name ?? raw.location?.address ?? "").trim(),
        status,
      });
    }

    events.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    return events;
  }
}
