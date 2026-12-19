import crypto from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  COPILOT_OPTIONAL_CALENDAR_SCOPES,
  COPILOT_OPTIONAL_REACTION_SCOPES,
  COPILOT_OPTIONAL_SEARCH_SCOPES,
  COPILOT_OPTIONAL_SEND_SCOPES,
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
import { isSensitiveFileName, redactSecrets } from "./security.js";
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

export interface FeishuMessageImageRef {
  messageId: string;
  imageKey: string;
}

export interface FeishuMessageFileRef {
  messageId: string;
  fileKey: string;
  fileName: string;
}

export interface FeishuMessageLinkRef {
  url: string;
  label?: string;
  source: "text" | "post_link" | "card_button" | "card_link" | "card_markdown" | "card_body";
}

export interface DownloadedFeishuImage {
  messageId: string;
  imageKey: string;
  mimeType: string;
  data: Buffer;
  sizeBytes: number;
}

export interface DownloadedFeishuFile {
  messageId: string;
  fileKey: string;
  fileName: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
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
  images?: FeishuMessageImageRef[];
  files?: FeishuMessageFileRef[];
  links?: FeishuMessageLinkRef[];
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
const DEFAULT_FEISHU_RESOURCE_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TEXT_FILE_BYTES = 128 * 1024;
const SAFE_FEISHU_RESOURCE_KEY_RE = /^[A-Za-z0-9_.-]{4,200}$/;
const REACTIVE_REFRESH_CODES = new Set([99991668, 99991669, 99991677, 20003]);

const READABLE_TEXT_ATTACHMENT_EXTS = new Set([
  ".txt",
  ".log",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".csv",
  ".tsv",
  ".xml",
  ".sql",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".bash",
  ".zsh",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".java",
  ".kt",
  ".go",
  ".rs",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".lua",
  ".gradle",
  ".properties",
  ".diff",
  ".patch",
  ".html",
  ".css",
]);

function normalizeSafeImageKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const key = raw.trim();
  if (!key || key.includes("..") || !SAFE_FEISHU_RESOURCE_KEY_RE.test(key)) return "";
  return key;
}

/**
 * Check whether a chat attachment filename is a safe, readable plain-text/code/script/log file
 * (explicitly excludes sensitive credential files like `.env`, `.pem`, `.key`, `credentials.json`).
 */
export function isReadableTextAttachment(fileName: string): boolean {
  const clean = fileName.trim();
  if (!clean) return false;
  const base = clean.split(/[/\\]/).pop() ?? clean;
  if (isSensitiveFileName(base)) return false;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  const ext = base.slice(dotIdx).toLowerCase();
  return READABLE_TEXT_ATTACHMENT_EXTS.has(ext);
}

/**
 * Extract downloadable file attachment refs (`file_key` + `file_name`) from Feishu `file` or `post` messages.
 */
export function extractFeishuMessageFiles(
  msgType: string,
  rawContent: string,
): Array<{ fileKey: string; fileName: string }> {
  if (!rawContent) return [];
  if (msgType !== "file" && msgType !== "post") return [];
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return [];

    if (msgType === "file") {
      const fileKey = normalizeSafeImageKey(parsed.file_key);
      const fileName = typeof parsed.file_name === "string" ? parsed.file_name.trim() : "";
      return fileKey ? [{ fileKey, fileName }] : [];
    }

    const out: Array<{ fileKey: string; fileName: string }> = [];
    const seen = new Set<string>();
    const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];
    for (const entry of rawFiles) {
      if (!entry || typeof entry !== "object") continue;
      const f = entry as Record<string, unknown>;
      if (f.is_folder) continue;
      const fileKey = normalizeSafeImageKey(f.file_key ?? f.key);
      if (!fileKey || seen.has(fileKey)) continue;
      seen.add(fileKey);
      const fileName = typeof f.file_name === "string" ? f.file_name.trim() : "";
      out.push({ fileKey, fileName });
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Inject read-only text excerpts for chat file attachments into parsed message text.
 */
export function injectFileContentsIntoText(
  text: string,
  entries: Array<{ fileName: string; content: string | null | undefined }>,
): string {
  const valid = entries.filter((e) => Boolean(e.content && e.content.trim()));
  if (valid.length === 0) return text;

  let out = text;
  const extras: string[] = [];
  for (const entry of valid) {
    const snippet = entry.content!.trim();
    const block = `[文件内容摘要（${entry.fileName || "文本附件"}，仅只读解析未执行）：\n${snippet}\n]`;
    const marker = entry.fileName ? `[文件] ${entry.fileName}` : "[文件]";
    if (out.includes(marker) && !out.includes(`[文件内容摘要（${entry.fileName || "文本附件"}`)) {
      out = out.replace(marker, `${marker}\n${block}`);
    } else {
      extras.push(block);
    }
  }
  if (extras.length === 0) return out;
  return out.trim() ? `${out.trim()}\n${extras.join("\n")}` : extras.join("\n");
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) return false;
  let weird = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) {
      weird += 1;
    }
  }
  return weird / sampleLen > 0.12;
}

const RAW_HTTP_URL_RE =
  /https?:\/\/[^\s<>"'{}|\\^`\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi;
const MARKDOWN_LINK_RE = /\[([^\]\r\n]{1,120})\]\((https?:\/\/[^\s)]+)\)/gi;

export function stripHttpUrls(text: string): string {
  return text.replace(RAW_HTTP_URL_RE, " ");
}

/**
 * Normalize and validate an extracted HTTP(S) URL, stripping trailing punctuation
 * while preserving balanced parentheses (e.g. Wikipedia or doc anchor URLs).
 */
export function cleanExtractedHttpUrl(raw: string): string {
  let candidate = String(raw ?? "").trim();
  if (!candidate) return "";
  candidate = candidate.replace(/^[\s<("'`「『【《]+/, "");

  // Trim trailing punctuation iteratively while keeping balanced parentheses
  while (candidate.length > 0) {
    if (/[.,;:!?，。；：！？、》】」』"'`>]$/.test(candidate)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (candidate.endsWith(")")) {
      const opens = (candidate.match(/\(/g) ?? []).length;
      const closes = (candidate.match(/\)/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    if (candidate.endsWith("]")) {
      const opens = (candidate.match(/\[/g) ?? []).length;
      const closes = (candidate.match(/\]/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    break;
  }

  if (!/^https?:\/\//i.test(candidate)) return "";
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (!parsed.hostname) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function addUniqueLink(
  out: FeishuMessageLinkRef[],
  byUrl: Map<string, FeishuMessageLinkRef>,
  rawUrl: unknown,
  label: unknown,
  source: FeishuMessageLinkRef["source"],
  maxLinks = 8,
): string {
  if (typeof rawUrl !== "string") return "";
  const url = cleanExtractedHttpUrl(rawUrl);
  if (!url) return "";
  const cleanLabel =
    typeof label === "string"
      ? label.replace(/\s+/g, " ").trim().slice(0, 80)
      : "";
  const existing = byUrl.get(url);
  if (existing) {
    if (!existing.label && cleanLabel && cleanLabel !== url) {
      existing.label = cleanLabel;
    }
    return url;
  }
  if (out.length >= maxLinks) return url;
  const ref: FeishuMessageLinkRef = {
    url,
    ...(cleanLabel && cleanLabel !== url ? { label: cleanLabel } : {}),
    source,
  };
  out.push(ref);
  byUrl.set(url, ref);
  return url;
}

function pickFeishuLinkUrl(obj: unknown): string {
  if (typeof obj === "string") return cleanExtractedHttpUrl(obj);
  if (!obj || typeof obj !== "object") return "";
  const rec = obj as Record<string, unknown>;
  for (const key of ["pc_url", "default_url", "url", "android_url", "ios_url", "href"]) {
    const val = rec[key];
    if (typeof val === "string") {
      const cleaned = cleanExtractedHttpUrl(val);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

function extractFeishuPlainLabel(node: unknown): string {
  if (typeof node === "string") return node.replace(/\s+/g, " ").trim();
  if (!node || typeof node !== "object") return "";
  const rec = node as Record<string, unknown>;
  if (typeof rec.content === "string") return rec.content.replace(/\s+/g, " ").trim();
  if (typeof rec.text === "string") return rec.text.replace(/\s+/g, " ").trim();
  if (typeof rec.title === "string") return rec.title.replace(/\s+/g, " ").trim();
  if (rec.title && typeof rec.title === "object") {
    return extractFeishuPlainLabel(rec.title);
  }
  return "";
}

function extractUrlsIntoList(
  text: string,
  out: FeishuMessageLinkRef[],
  byUrl: Map<string, FeishuMessageLinkRef>,
  source: FeishuMessageLinkRef["source"],
  maxLinks = 8,
): void {
  if (!text) return;
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const label = match[1]?.trim() ?? "";
    const url = match[2] ?? "";
    addUniqueLink(out, byUrl, url, label, source === "text" ? "text" : "card_markdown", maxLinks);
  }
  for (const match of text.matchAll(RAW_HTTP_URL_RE)) {
    addUniqueLink(out, byUrl, match[0], "", source, maxLinks);
  }
}

/**
 * Extract all deduplicated HTTP(S) links from plain or markdown text.
 */
export function extractLinksFromText(text: string, maxLinks = 8): FeishuMessageLinkRef[] {
  const out: FeishuMessageLinkRef[] = [];
  const byUrl = new Map<string, FeishuMessageLinkRef>();
  extractUrlsIntoList(text, out, byUrl, "text", maxLinks);
  return out;
}

function extractButtonOpenUrl(obj: Record<string, unknown>): string {
  const direct = pickFeishuLinkUrl(obj.url) || pickFeishuLinkUrl(obj.multi_url);
  if (direct) return direct;
  if (Array.isArray(obj.behaviors)) {
    for (const b of obj.behaviors) {
      if (!b || typeof b !== "object") continue;
      const rec = b as Record<string, unknown>;
      if (rec.type === "open_url") {
        const u = pickFeishuLinkUrl(rec);
        if (u) return u;
      }
    }
  }
  return "";
}

function formatTableCellValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val.replace(/\s+/g, " ").trim();
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    return val
      .map((item) => formatTableCellValue(item))
      .filter(Boolean)
      .join("/");
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    for (const k of ["text", "content", "name", "display_name", "label", "value"]) {
      if (typeof rec[k] === "string" && String(rec[k]).trim()) {
        return String(rec[k]).replace(/\s+/g, " ").trim();
      }
    }
  }
  return "";
}

interface InteractiveCardParsedDetails {
  bodyText: string;
  links: FeishuMessageLinkRef[];
}

function extractInteractiveCardDetails(
  parsed: Record<string, unknown>,
  title: string,
): InteractiveCardParsedDetails {
  const lines: string[] = [];
  const seen = new Set<string>();
  const links: FeishuMessageLinkRef[] = [];
  const linksByUrl = new Map<string, FeishuMessageLinkRef>();
  if (title) seen.add(title.trim());

  const pushLine = (raw: string) => {
    const clean = raw
      .replace(/<at\s+id=[^>]*>([^<]*)<\/at>/gi, (_, inner: string) =>
        inner.trim() ? `@${inner.trim()}` : "@某人",
      )
      .replace(/<\/?font[^>]*>/gi, "")
      .replace(/<\/?text_tag[^>]*>/gi, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n")
      .trim();
    if (!clean || clean.length < 2) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    lines.push(clean);
  };

  // Extract header subtitle & status tags (e.g. 待审批 / P0 / 已通过)
  const headerObj =
    parsed.header && typeof parsed.header === "object"
      ? (parsed.header as Record<string, unknown>)
      : null;
  if (headerObj) {
    const subtitle = extractFeishuPlainLabel(headerObj.subtitle);
    if (subtitle && subtitle !== title) {
      pushLine(subtitle);
      extractUrlsIntoList(subtitle, links, linksByUrl, "card_body");
    }
    if (Array.isArray(headerObj.text_tag_list)) {
      const tags = headerObj.text_tag_list
        .map((t) =>
          t && typeof t === "object"
            ? extractFeishuPlainLabel((t as Record<string, unknown>).text ?? t)
            : "",
        )
        .filter(Boolean)
        .slice(0, 6);
      if (tags.length > 0) {
        pushLine(`标签：${tags.join(" / ")}`);
      }
    }
  }

  // Whole-card click URL (`card_link`)
  const cardLinkUrl = pickFeishuLinkUrl(parsed.card_link);
  if (cardLinkUrl) {
    addUniqueLink(links, linksByUrl, cardLinkUrl, title || "卡片链接", "card_link");
  }

  const walk = (node: unknown, depth = 0): void => {
    if (depth > 12 || lines.length >= 36 || !node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const tag = typeof obj.tag === "string" ? obj.tag : "";

    // Extract URLs from interactive buttons (Card 1.0 url/multi_url & Card 2.0 behaviors.open_url);
    // skip pure callback buttons so UI noise stays out of card text.
    if (tag === "button") {
      const url = extractButtonOpenUrl(obj);
      if (url) {
        const label = extractFeishuPlainLabel(obj.text);
        addUniqueLink(links, linksByUrl, url, label, "card_button");
        pushLine(label && label !== url ? `[按钮链接] ${label}: ${url}` : `[按钮链接] ${url}`);
      }
      return;
    }

    // Overflow menus may also contain open-url options
    if (tag === "overflow") {
      if (Array.isArray(obj.options)) {
        for (const opt of obj.options) {
          if (!opt || typeof opt !== "object") continue;
          const o = opt as Record<string, unknown>;
          const url = extractButtonOpenUrl(o);
          if (url) {
            const label = extractFeishuPlainLabel(o.text);
            addUniqueLink(links, linksByUrl, url, label, "card_button");
            pushLine(label && label !== url ? `[菜单链接] ${label}: ${url}` : `[菜单链接] ${url}`);
          }
        }
      }
      return;
    }

    // Skip non-link interactive inputs / pickers
    if (
      tag === "input" ||
      tag === "select_static" ||
      tag === "select_person" ||
      tag === "date_picker" ||
      tag === "picker_datetime" ||
      tag === "picker_time"
    ) {
      return;
    }

    // Card 2.0 structured table (`columns` + `rows`)
    if (tag === "table") {
      const colLabels = new Map<string, string>();
      const colOrder: string[] = [];
      if (Array.isArray(obj.columns)) {
        for (const col of obj.columns) {
          if (!col || typeof col !== "object") continue;
          const c = col as Record<string, unknown>;
          const name = typeof c.name === "string" ? c.name.trim() : "";
          if (!name) continue;
          const display =
            typeof c.display_name === "string" && c.display_name.trim()
              ? c.display_name.trim()
              : name;
          colLabels.set(name, display);
          colOrder.push(name);
        }
      }
      if (Array.isArray(obj.rows)) {
        for (const row of obj.rows.slice(0, 10)) {
          if (!row || typeof row !== "object" || Array.isArray(row)) continue;
          const r = row as Record<string, unknown>;
          const keys = colOrder.length > 0 ? colOrder : Object.keys(r);
          const cells: string[] = [];
          for (const key of keys.slice(0, 8)) {
            const val = formatTableCellValue(r[key]);
            if (!val) continue;
            extractUrlsIntoList(val, links, linksByUrl, "card_body");
            const headerLabel = colLabels.get(key) ?? key;
            cells.push(`${headerLabel}: ${val}`);
          }
          if (cells.length > 0) {
            pushLine(cells.join(" | "));
          }
        }
      }
      return;
    }

    if (tag === "img") {
      const alt = extractFeishuPlainLabel(obj.alt) || extractFeishuPlainLabel(obj.title);
      if (alt && !/^(image|img|图片)$/i.test(alt)) {
        pushLine(`[卡片图：${alt}]`);
      }
      return;
    }

    if (tag === "at") {
      const name = String(obj.user_name ?? obj.name ?? obj.user_id ?? "").trim();
      if (name) pushLine(`@${name}`);
      return;
    }

    if (tag === "person") {
      const name = String(obj.user_name ?? obj.name ?? "").trim();
      if (name) pushLine(name);
      return;
    }

    if (tag === "markdown" && typeof obj.content === "string") {
      extractUrlsIntoList(obj.content, links, linksByUrl, "card_markdown");
      pushLine(obj.content);
      return;
    }
    if ((tag === "plain_text" || tag === "lark_md") && typeof obj.content === "string") {
      extractUrlsIntoList(obj.content, links, linksByUrl, "card_markdown");
      pushLine(obj.content);
      return;
    }
    if (tag === "a" && typeof obj.href === "string") {
      const label = typeof obj.text === "string" ? obj.text.trim() : "";
      const href = addUniqueLink(links, linksByUrl, obj.href, label, "card_body") || obj.href.trim();
      if (href) pushLine(label && label !== href ? `${label} (${href})` : href);
      return;
    }
    if (tag === "text" && typeof obj.text === "string") {
      extractUrlsIntoList(obj.text, links, linksByUrl, "card_body");
      pushLine(obj.text);
      return;
    }

    // Walk nested elements / body / fields / columns / content / actions / extra / collapsible header
    const childKeys = [
      "header",
      "title",
      "subtitle",
      "body",
      "elements",
      "fields",
      "columns",
      "actions",
      "extra",
      "text",
      "content",
      "rows",
      "panels",
    ];
    for (const k of childKeys) {
      if (k in obj && obj[k] !== undefined) {
        walk(obj[k], depth + 1);
      }
    }
  };

  if (parsed.body) walk(parsed.body, 0);
  if (parsed.elements) walk(parsed.elements, 0);

  if (cardLinkUrl && !lines.some((line) => line.includes(cardLinkUrl))) {
    pushLine(`[卡片链接] ${cardLinkUrl}`);
  }

  const joined = lines.join("\n").trim();
  const bodyText =
    !joined ? "" : joined.length > 1400 ? `${joined.slice(0, 1397)}…` : joined;
  return { bodyText, links };
}

/**
 * Extract all deduplicated HTTP(S) links from a raw Feishu message payload
 * (plain text, rich-text `post` links, interactive card buttons / card_link / markdown, etc.).
 */
export function extractFeishuMessageLinks(
  msgType: string,
  rawContent: string,
  parsedText?: string,
  maxLinks = 8,
): FeishuMessageLinkRef[] {
  const out: FeishuMessageLinkRef[] = [];
  const byUrl = new Map<string, FeishuMessageLinkRef>();

  if (rawContent) {
    try {
      const parsed = JSON.parse(rawContent) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (msgType === "interactive") {
          const title =
            typeof parsed.title === "string"
              ? parsed.title.trim()
              : extractFeishuPlainLabel((parsed.header as Record<string, unknown> | undefined)?.title);
          const details = extractInteractiveCardDetails(parsed, title);
          for (const link of details.links) {
            addUniqueLink(out, byUrl, link.url, link.label, link.source, maxLinks);
          }
        } else if (msgType === "post") {
          const walkRows = (rows: unknown) => {
            if (!Array.isArray(rows)) return;
            for (const row of rows) {
              if (!Array.isArray(row)) continue;
              for (const node of row) {
                if (!node || typeof node !== "object") continue;
                const n = node as Record<string, unknown>;
                if (n.tag === "a" && typeof n.href === "string") {
                  addUniqueLink(out, byUrl, n.href, n.text, "post_link", maxLinks);
                } else if (typeof n.text === "string") {
                  extractUrlsIntoList(n.text, out, byUrl, "text", maxLinks);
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
              if (typeof locale.title === "string") {
                extractUrlsIntoList(locale.title, out, byUrl, "text", maxLinks);
              }
              walkRows(locale.content);
            }
          }
        } else {
          const directUrl = pickFeishuLinkUrl(parsed);
          if (directUrl) {
            addUniqueLink(
              out,
              byUrl,
              directUrl,
              extractFeishuPlainLabel(parsed),
              "card_body",
              maxLinks,
            );
          }
          if (typeof parsed.text === "string") {
            extractUrlsIntoList(parsed.text, out, byUrl, "text", maxLinks);
          }
        }
      }
    } catch {
      // Fall back to parsedText below
    }
  }

  if (parsedText) {
    extractUrlsIntoList(parsedText, out, byUrl, "text", maxLinks);
  }
  return out;
}

/**
 * Extract downloadable Feishu image keys from raw message content JSON.
 * Supports `image` messages and inline `img` nodes inside `post` rich-text messages.
 * Explicitly excludes `sticker` messages (unsupported by Feishu resource download API).
 */
export function extractFeishuMessageImageKeys(msgType: string, rawContent: string): string[] {
  if (!rawContent) return [];
  if (msgType === "sticker") return [];
  if (msgType !== "image" && msgType !== "post") return [];

  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return [];

    if (msgType === "image") {
      const key = normalizeSafeImageKey(parsed.image_key ?? parsed.img_key);
      return key ? [key] : [];
    }

    // msgType === "post": preserve inline order so each key aligns 1:1 with `[图片]` placeholders
    const keys: string[] = [];
    const walkRows = (rows: unknown) => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        for (const node of row) {
          if (!node || typeof node !== "object") continue;
          const n = node as Record<string, unknown>;
          if (n.tag !== "img") continue;
          const key = normalizeSafeImageKey(n.image_key ?? n.img_key);
          if (key) {
            keys.push(key);
            if (keys.length >= 8) return;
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
    return keys;
  } catch {
    return [];
  }
}

/**
 * Sniff image MIME type from binary magic bytes first (Feishu often responds with
 * `application/octet-stream`), falling back to a safe `image/*` HTTP Content-Type header.
 */
export function detectImageMimeType(
  buf: Buffer,
  headerContentType?: string | null,
): string | null {
  if (!buf || buf.length < 4) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF87a / GIF89a: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  // BMP: 42 4D
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }

  const rawCt = String(headerContentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (
    rawCt === "image/png" ||
    rawCt === "image/jpeg" ||
    rawCt === "image/jpg" ||
    rawCt === "image/webp" ||
    rawCt === "image/gif" ||
    rawCt === "image/bmp"
  ) {
    return rawCt === "image/jpg" ? "image/jpeg" : rawCt;
  }

  return null;
}

/**
 * Replace `[图片]` placeholders in parsed Feishu message text with recognized image captions.
 * Keeps unrecognized placeholders intact and appends any extra captions cleanly if counts differ.
 */
export function injectImageDescriptionsIntoText(
  text: string,
  descriptions: Array<string | null | undefined>,
): string {
  if (!descriptions.length) return text;
  const cleaned = descriptions.map((d) => (d ? d.replace(/\s+/g, " ").trim() : ""));
  if (!cleaned.some(Boolean)) return text;

  const multi = descriptions.length > 1;
  let idx = 0;
  const replaced = text.replace(/\[图片\]/g, (match) => {
    if (idx >= cleaned.length) return match;
    const desc = cleaned[idx];
    const slotNum = idx + 1;
    idx += 1;
    if (!desc) return match;
    return multi ? `[图片${slotNum}识别：${desc}]` : `[图片识别：${desc}]`;
  });

  const extras: string[] = [];
  for (let i = idx; i < cleaned.length; i++) {
    const desc = cleaned[i];
    if (!desc) continue;
    extras.push(multi ? `[图片${i + 1}识别：${desc}]` : `[图片识别：${desc}]`);
  }
  if (extras.length === 0) return replaced;
  return replaced.trim() ? `${replaced.trim()}\n${extras.join("\n")}` : extras.join("\n");
}

async function readResponseBufferBounded(resp: Response, maxBytes: number): Promise<Buffer> {
  const clHeader = resp.headers.get("content-length");
  if (clHeader) {
    const cl = Number.parseInt(clHeader, 10);
    if (Number.isFinite(cl) && cl > maxBytes) {
      try {
        await resp.body?.cancel();
      } catch {
        // Ignore cancel failure
      }
      throw new Error(`图片体积过大（${(cl / (1024 * 1024)).toFixed(1)} MB，上限 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
    }
  }

  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`图片体积超过上限（>${Math.round(maxBytes / (1024 * 1024))} MB）`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock();
    }
  }

  const ab = await resp.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error(`图片体积超过上限（>${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  return Buffer.from(ab);
}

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
              if (n.tag === "text") return String(n.text ?? "");
              if (n.tag === "a") {
                const label = String(n.text ?? "").trim();
                const href = typeof n.href === "string" ? n.href.trim() : "";
                if (href && /^https?:\/\//i.test(href) && !label.includes(href)) {
                  return label ? `${label} (${href})` : href;
                }
                return label || href;
              }
              if (n.tag === "at") return `@${String(n.user_name ?? n.user_id ?? "某人")}`;
              if (n.tag === "img") return "[图片]";
              if (n.tag === "media") return "[视频]";
              if (n.tag === "md") return String(n.text ?? "");
              if (n.tag === "code_block") {
                const lang = typeof n.language === "string" && n.language.trim() ? `(${n.language.trim()})` : "";
                const code = String(n.text ?? "").trim();
                return code ? `\n[代码块${lang}]\n${code}\n` : "";
              }
              if (n.tag === "hr") return "\n";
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
      if (Array.isArray(parsed.files)) {
        for (const f of parsed.files) {
          if (!f || typeof f !== "object") continue;
          const fname = typeof (f as Record<string, unknown>).file_name === "string"
            ? String((f as Record<string, unknown>).file_name).trim()
            : "";
          parts.push(fname ? `[文件] ${fname}` : "[文件]");
        }
      }
      return applyMentionReplacements(parts.join("\n").trim(), mentions) || "[富文本消息]";
    }
    if (msgType === "interactive") {
      const title =
        typeof parsed.title === "string"
          ? parsed.title.trim()
          : extractFeishuPlainLabel((parsed.header as Record<string, unknown> | undefined)?.title);
      const { bodyText } = extractInteractiveCardDetails(parsed, title);
      const header = title ? `[卡片] ${title}` : "[交互卡片]";
      return bodyText ? applyMentionReplacements(`${header}\n${bodyText}`, mentions) : header;
    }
    if (msgType === "image") return "[图片]";
    if (msgType === "file") {
      const name = typeof parsed.file_name === "string" ? parsed.file_name : "";
      return name ? `[文件] ${name}` : "[文件]";
    }
    if (msgType === "audio") return "[语音]";
    if (msgType === "media") return "[视频]";
    if (msgType === "sticker") return "[表情]";
    if (msgType === "location") {
      const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
      return name ? `[位置] ${name}` : "[位置]";
    }
    if (msgType === "folder") {
      const name = String(parsed.file_name ?? parsed.name ?? "").trim();
      const url = pickFeishuLinkUrl(parsed);
      const parts = [name ? `[文件夹] ${name}` : "[文件夹]"];
      if (url) parts.push(url);
      return parts.join(" ");
    }
    if (msgType === "share_chat") {
      const name = String(parsed.chat_name ?? parsed.name ?? "").trim();
      return name ? `[分享群聊] ${name}` : "[分享群聊]";
    }
    if (msgType === "share_user") {
      const name = String(parsed.user_name ?? parsed.name ?? "").trim();
      return name ? `[分享名片] ${name}` : "[分享名片]";
    }
    if (msgType === "todo" || msgType === "calendar" || msgType === "share_calendar_event") {
      const summary = String(parsed.summary ?? parsed.title ?? "").trim();
      const url = pickFeishuLinkUrl(parsed);
      const label = msgType === "todo" ? "[待办]" : "[日程]";
      return [label, summary, url].filter(Boolean).join(" ");
    }
    if (msgType === "merge_forward") return "[合并转发消息]";
    if (typeof parsed.text === "string" && parsed.text.trim()) {
      return parsed.text.trim();
    }
    const fallbackUrl = pickFeishuLinkUrl(parsed);
    const fallbackTitle = extractFeishuPlainLabel(parsed);
    if (fallbackTitle || fallbackUrl) {
      return [`[${msgType || "消息"}]`, fallbackTitle, fallbackUrl].filter(Boolean).join(" ");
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
        canSearchMessagesViaOpenApi: false,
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
        grantedSet.has("im:message:write_only") ||
        grantedSet.has("im:message"),
      canReadReactionsViaOpenApi:
        grantedSet.has("im:message.reactions:read") ||
        grantedSet.has("im:message:readonly") ||
        grantedSet.has("im:message"),
      canReadCalendarViaOpenApi:
        grantedSet.has("calendar:calendar.event:read") ||
        grantedSet.has("calendar:calendar:readonly") ||
        grantedSet.has("calendar:calendar"),
      canSearchMessagesViaOpenApi: grantedSet.has("search:message"),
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
    const dedupe = (list: readonly string[]): string[] => Array.from(new Set(list));
    const requiredList = dedupe(COPILOT_REQUIRED_USER_SCOPES);
    const requiredSet = new Set(requiredList);
    const isScopeError = (a: {
      resp: Response;
      data: { device_code?: string; error?: string; error_description?: string; msg?: string };
    }): boolean =>
      (!a.resp.ok || !a.data.device_code) &&
      String(a.data.error ?? a.data.error_description ?? a.data.msg ?? "")
        .toLowerCase()
        .includes("scope");

    const triedKeys = new Set<string>();
    const tryScopes = async (reqScopes: string[]) => {
      const normalized = dedupe(reqScopes);
      triedKeys.add(normalized.join(" "));
      return requestDevice(normalized);
    };

    // Try requesting core + all optional user scopes first; if the Feishu app hasn't enabled
    // some optional scopes yet, strip mentioned/unsupported optional scopes and gracefully fall back.
    const desiredScopes = explicitScopes
      ? dedupe(explicitScopes)
      : dedupe([
          ...COPILOT_REQUIRED_USER_SCOPES,
          ...COPILOT_OPTIONAL_SEND_SCOPES,
          ...COPILOT_OPTIONAL_REACTION_SCOPES,
          ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
          ...COPILOT_OPTIONAL_SEARCH_SCOPES,
        ]);

    let attempt = await tryScopes(desiredScopes);

    if (!explicitScopes && isScopeError(attempt)) {
      // 1) If Feishu explicitly names rejected optional scopes in the error payload, strip them first.
      let pruned = [...attempt.reqScopes];
      while (isScopeError(attempt)) {
        const errText = String(
          attempt.data.error_description ?? attempt.data.msg ?? attempt.data.error ?? "",
        ).toLowerCase();
        const nextPruned = pruned.filter(
          (s) => requiredSet.has(s) || !errText.includes(s.toLowerCase()),
        );
        if (nextPruned.length === pruned.length) break;
        pruned = nextPruned;
        const key = pruned.join(" ");
        if (triedKeys.has(key)) break;
        attempt = await tryScopes(pruned);
      }

      // 2) Ordered fallbacks when Feishu returns a generic invalid_scope without naming specific scopes.
      if (isScopeError(attempt)) {
        const reactions = COPILOT_OPTIONAL_REACTION_SCOPES;
        const calendar = COPILOT_OPTIONAL_CALENDAR_SCOPES;
        const search = COPILOT_OPTIONAL_SEARCH_SCOPES;
        // Prefer more capabilities. A tenant can enable reactions without calendar access.
        const optionalGroups = [
          [...reactions, ...calendar, ...search],
          [...reactions, ...calendar],
          [...reactions, ...search],
          [...calendar, ...search],
          reactions, calendar, search, [],
        ];
        for (const group of optionalGroups) {
          // Keep the original order and never put an explicitly rejected scope back.
          const allowed = new Set<string>([...requiredList, ...group]);
          const candidate = pruned.filter(scope => allowed.has(scope));
          const key = candidate.join(" ");
          if (triedKeys.has(key)) continue;
          attempt = await tryScopes(candidate);
          if (!isScopeError(attempt)) break;
        }
      }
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
              tenant: [
                "im:message",
                "im:message:send_as_bot",
                "im:message:readonly",
                "contact:user.id:readonly",
                "im:chat:readonly",
              ],
              user: Array.from(
                new Set([
                  ...COPILOT_REQUIRED_USER_SCOPES,
                  ...COPILOT_OPTIONAL_REACTION_SCOPES,
                  ...COPILOT_OPTIONAL_CALENDAR_SCOPES,
                  ...COPILOT_OPTIONAL_SEARCH_SCOPES,
                ]),
              ),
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
    maxItems: number,
    maxPages = 1,
  ): Promise<FeishuUserChatItem[]> {
    const safeMax = Math.max(1, Math.min(maxItems, 200));
    const safePages = Math.max(1, Math.min(maxPages, 4));
    const collected: FeishuUserChatItem[] = [];
    const seen = new Set<string>();
    let pageToken = "";

    for (let page = 0; page < safePages && collected.length < safeMax; page += 1) {
      const remaining = safeMax - collected.length;
      const data = await this.requestAsUser<{
        items?: Array<{
          chat_id?: string;
          name?: string;
          chat_mode?: string;
          p2p_target_id?: string;
          external?: boolean;
        }>;
        has_more?: boolean;
        page_token?: string;
      }>({
        method: "GET",
        path: "/open-apis/im/v1/chats",
        params: {
          sort_type: "ByActiveTimeDesc",
          types: types.join(","),
          user_id_type: "open_id",
          page_size: Math.max(1, Math.min(remaining, 100)),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });

      for (const c of data.items ?? []) {
        if (!c.chat_id || seen.has(c.chat_id)) continue;
        seen.add(c.chat_id);
        collected.push({
          chatId: c.chat_id,
          name: c.name?.trim() || (c.chat_mode === "p2p" ? "单聊" : "(未命名群聊)"),
          chatType: c.chat_mode === "p2p" ? "p2p" : "group",
          p2pTargetId: c.p2p_target_id ?? "",
          external: Boolean(c.external),
        });
        if (collected.length >= safeMax) break;
      }

      if (!data.has_more || !data.page_token) break;
      pageToken = data.page_token;
    }

    return collected;
  }

  async searchUserChats(query: string, pageSize = 20): Promise<FeishuUserChatItem[]> {
    const clean = query.trim();
    if (!clean) return [];
    try {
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
        path: "/open-apis/im/v1/chats/search",
        params: {
          user_id_type: "open_id",
          query: clean,
          page_size: Math.max(1, Math.min(pageSize, 50)),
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
          isMuted: false,
        }));
    } catch {
      return [];
    }
  }

  /**
   * Paginated chat listing with mute annotations and optional search fallback,
   * used for profile cold-start selection and periodic profile discovery.
   */
  async listChatsForProfileDiscovery(opts: {
    types?: CopilotChatType[];
    maxPerType?: number;
    query?: string;
    includeMuted?: boolean;
  } = {}): Promise<FeishuUserChatItem[]> {
    const types = opts.types && opts.types.length > 0 ? opts.types : (["p2p", "group"] as CopilotChatType[]);
    const maxPerType = Math.max(10, Math.min(opts.maxPerType ?? 80, 150));
    const includeMuted = opts.includeMuted !== false;
    const wantsP2P = types.includes("p2p");
    const wantsGroup = types.includes("group");

    const [p2pRaw, groupRaw] = await Promise.all([
      wantsP2P ? this.fetchChatsByTypes(["p2p"], maxPerType, 2) : Promise.resolve([]),
      wantsGroup ? this.fetchChatsByTypes(["group"], maxPerType, 2) : Promise.resolve([]),
    ]);

    const mutedMap = new Map<string, boolean>();
    if (groupRaw.length > 0) {
      for (let i = 0; i < groupRaw.length; i += 10) {
        const chunk = groupRaw.slice(i, i + 10).map((c) => c.chatId);
        try {
          const muteRes = await this.requestAsUser<{
            items?: Array<{ chat_id?: string; is_muted?: boolean }>;
          }>({
            method: "POST",
            path: "/open-apis/im/v1/chat_user_setting/batch_query",
            body: { chat_ids: chunk },
          });
          for (const entry of muteRes.items ?? []) {
            if (entry.chat_id) mutedMap.set(entry.chat_id, Boolean(entry.is_muted));
          }
        } catch (err) {
          if (
            err instanceof FeishuAPIError &&
            (err.code === 0 || err.code === 99991679 || err.code === 99991672 || err.code === 99991668)
          ) {
            break;
          }
        }
      }
    }

    const p2pAnnotated = p2pRaw.map((c) => ({ ...c, isMuted: false }));
    const groupAnnotated = groupRaw
      .map((c) => ({ ...c, isMuted: mutedMap.get(c.chatId) ?? false }))
      .filter((c) => includeMuted || !c.isMuted);

    const byId = new Map<string, FeishuUserChatItem>();
    for (const c of [...groupAnnotated, ...p2pAnnotated]) {
      if (!byId.has(c.chatId)) byId.set(c.chatId, c);
    }

    const query = (opts.query ?? "").trim();
    if (!query) {
      return Array.from(byId.values());
    }

    const needle = query.toLowerCase();
    const matched = Array.from(byId.values()).filter(
      (c) => c.name.toLowerCase().includes(needle) || c.chatId.toLowerCase().includes(needle),
    );
    if (wantsGroup) {
      const searched = await this.searchUserChats(query, 20);
      for (const s of searched) {
        if (!types.includes(s.chatType)) continue;
        if (matched.some((m) => m.chatId === s.chatId)) continue;
        matched.push({ ...s, isMuted: mutedMap.get(s.chatId) ?? false });
      }
    }
    return matched;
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
        const imageKeys = extractFeishuMessageImageKeys(msgType, rawContent);
        const images: FeishuMessageImageRef[] = imageKeys.map((imageKey) => ({
          messageId: m.message_id,
          imageKey,
        }));
        const fileRefs = extractFeishuMessageFiles(msgType, rawContent);
        const files: FeishuMessageFileRef[] = fileRefs.map((f) => ({
          messageId: m.message_id,
          fileKey: f.fileKey,
          fileName: f.fileName,
        }));

        const parsedText = parseFeishuMessageContent(msgType, rawContent, mergedMentions);
        const links = extractFeishuMessageLinks(msgType, rawContent, parsedText);

        return {
          messageId: m.message_id,
          chatId: m.chat_id || fallbackChatId,
          msgType,
          text: parsedText,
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
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...(links.length > 0 ? { links } : {}),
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

  /**
   * Paginated historical message fetch for cold-start and incremental profile distillation.
   * Returns messages sorted chronologically ascending within `[startTimeMs, endTimeMs]`.
   */
  async listChatMessagesHistory(
    chatId: string,
    opts: {
      startTimeMs: number;
      endTimeMs?: number;
      maxMessages?: number;
      maxPages?: number;
      pageDelayMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    messages: FeishuUserMessageItem[];
    latestMessageTs: number;
    truncated: boolean;
    pagesFetched: number;
  }> {
    const cleanChatId = chatId.trim();
    if (!cleanChatId) {
      return { messages: [], latestMessageTs: 0, truncated: false, pagesFetched: 0 };
    }
    const maxMessages = Math.max(10, Math.min(Math.floor(opts.maxMessages ?? 200), 400));
    const maxPages = Math.max(1, Math.min(Math.floor(opts.maxPages ?? Math.ceil(maxMessages / 50)), 8));
    const startTimeMs = Math.max(0, Math.floor(opts.startTimeMs));
    const endTimeMs = opts.endTimeMs && opts.endTimeMs > 0 ? Math.floor(opts.endTimeMs) : 0;
    const pageDelayMs = Math.max(0, Math.min(opts.pageDelayMs ?? 150, 2000));

    const seen = new Set<string>();
    const collected: FeishuUserMessageItem[] = [];
    let latestMessageTs = 0;
    let pageToken = "";
    let pagesFetched = 0;
    let truncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      if (opts.signal?.aborted) break;
      if (page > 0 && pageDelayMs > 0) {
        await new Promise((r) => setTimeout(r, pageDelayMs));
        if (opts.signal?.aborted) break;
      }

      const pageSize = Math.min(50, Math.max(1, maxMessages - collected.length));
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
        has_more?: boolean;
        page_token?: string;
      }>({
        method: "GET",
        path: "/open-apis/im/v1/messages",
        params: {
          container_id_type: "chat",
          container_id: cleanChatId,
          sort_type: "ByCreateTimeDesc",
          page_size: pageSize,
          with_sender_name: "true",
          ...(startTimeMs > 0 ? { start_time: String(Math.floor(startTimeMs / 1000)) } : {}),
          ...(endTimeMs > 0 ? { end_time: String(Math.ceil(endTimeMs / 1000)) } : {}),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      pagesFetched += 1;

      const mapped = this.mapRawMessages(data.items ?? [], cleanChatId);
      if (mapped.length === 0) break;

      let reachedOlderThanStart = false;
      for (const m of mapped) {
        if (m.createdAtMs > latestMessageTs) latestMessageTs = m.createdAtMs;
        if (startTimeMs > 0 && m.createdAtMs < startTimeMs) {
          reachedOlderThanStart = true;
          continue;
        }
        if (endTimeMs > 0 && m.createdAtMs > endTimeMs) continue;
        if (seen.has(m.messageId)) continue;
        seen.add(m.messageId);
        collected.push(m);
        if (collected.length >= maxMessages) {
          truncated = Boolean(data.has_more);
          break;
        }
      }

      if (reachedOlderThanStart || collected.length >= maxMessages) {
        if (collected.length >= maxMessages && data.has_more) truncated = true;
        break;
      }
      if (!data.has_more || !data.page_token) break;
      pageToken = data.page_token;
      if (page === maxPages - 1 && data.has_more) {
        truncated = true;
      }
    }

    collected.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return {
      messages: collected,
      latestMessageTs,
      truncated,
      pagesFetched,
    };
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

  /**
   * Fetch full message detail(s) by message_id.
   * For a normal message, returns 1 item; for a `merge_forward` container, returns the container
   * plus all forwarded child items (whose image resources must be downloaded with the container messageId).
   */
  async getMessageItems(
    messageId: string,
    fallbackChatId = "",
  ): Promise<FeishuUserMessageItem[]> {
    const cleanId = messageId.trim();
    if (!cleanId || !SAFE_FEISHU_RESOURCE_KEY_RE.test(cleanId)) return [];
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
      path: `/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}`,
      params: { user_id_type: "open_id" },
    });
    return this.mapRawMessages(data.items ?? [], fallbackChatId);
  }

  private async downloadMessageResourceRaw(
    messageId: string,
    resourceKey: string,
    resourceType: "image" | "file",
    maxBytes: number,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const cleanMsgId = messageId.trim();
    const cleanKey = normalizeSafeImageKey(resourceKey);
    if (!cleanMsgId || !SAFE_FEISHU_RESOURCE_KEY_RE.test(cleanMsgId) || !cleanKey) {
      throw new FeishuAPIError(0, "无效的消息 ID 或资源 Key");
    }

    const { domain } = this.requireAppCreds();
    const url = new URL(
      `${openApiBaseUrl(domain)}/open-apis/im/v1/messages/${encodeURIComponent(cleanMsgId)}/resources/${encodeURIComponent(cleanKey)}`,
    );
    url.searchParams.set("type", resourceType);

    let retriedAuth = false;
    let attempt = 0;

    while (true) {
      const token = await this.getValidAccessToken({ forceRefresh: retriedAuth && attempt === 0 });
      let resp: Response;
      try {
        resp = await fetchWithTimeout(
          url.toString(),
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
          DEFAULT_FEISHU_RESOURCE_TIMEOUT_MS,
        );
      } catch (err) {
        if (attempt < 2) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw err;
      }

      if ((resp.status === 429 || resp.status >= 500) && attempt < 2) {
        attempt += 1;
        const retryAfterSec = Number.parseFloat(resp.headers.get("retry-after") ?? "");
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 5_000)
            : 500 * attempt;
        try {
          await resp.body?.cancel();
        } catch {
          // Ignore cancel failure
        }
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      const contentType = resp.headers.get("content-type") ?? "";
      const isJsonHeader = contentType.toLowerCase().includes("application/json");
      const buf = await readResponseBufferBounded(resp, maxBytes);

      const looksLikeJsonError =
        (!resp.ok && buf.length < 64 * 1024) ||
        (resourceType === "image" &&
          (isJsonHeader || (buf.length < 16 * 1024 && buf.length > 1 && buf[0] === 0x7b))) ||
        (resourceType === "file" && isJsonHeader && buf.length < 16 * 1024);

      if (looksLikeJsonError) {
        let parsedErr: { code?: number; msg?: string } | null = null;
        try {
          const obj = JSON.parse(buf.toString("utf-8")) as { code?: number; msg?: string };
          if (
            obj &&
            typeof obj === "object" &&
            typeof obj.code === "number" &&
            obj.code !== 0
          ) {
            parsedErr = obj;
          } else if (!resp.ok && obj && typeof obj === "object" && ("code" in obj || "msg" in obj)) {
            parsedErr = obj;
          }
        } catch {
          parsedErr = null;
        }
        if (parsedErr) {
          const errCode = Number(parsedErr.code ?? resp.status);
          const isAuthExpired = resp.status === 401 || REACTIVE_REFRESH_CODES.has(errCode);
          if (isAuthExpired && !retriedAuth) {
            retriedAuth = true;
            attempt = 0;
            continue;
          }
          const msg = String(parsedErr.msg ?? `HTTP ${resp.status}`);
          throw new FeishuAPIError(errCode, msg, scopeHintForCode(errCode, msg));
        }
      }

      if (!resp.ok) {
        if (resp.status === 401 && !retriedAuth) {
          retriedAuth = true;
          attempt = 0;
          continue;
        }
        throw new FeishuAPIError(
          resp.status,
          `下载消息${resourceType === "image" ? "图片" : "附件"}失败 (HTTP ${resp.status})`,
        );
      }

      return { buffer: buf, contentType };
    }
  }

  /**
   * Download an image resource embedded in a chat message as the authorized user.
   * Uses `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image`,
   * which requires only existing message-read user scopes (`im:message:readonly` + p2p/group read).
   */
  async downloadMessageImage(
    messageId: string,
    imageKey: string,
    opts: { maxBytes?: number } = {},
  ): Promise<DownloadedFeishuImage> {
    const cleanMsgId = messageId.trim();
    const cleanKey = normalizeSafeImageKey(imageKey);
    const maxBytes = Math.max(
      64 * 1024,
      Math.min(opts.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES, 20 * 1024 * 1024),
    );
    const { buffer: buf, contentType } = await this.downloadMessageResourceRaw(
      cleanMsgId,
      cleanKey,
      "image",
      maxBytes,
    );
    const mimeType = detectImageMimeType(buf, contentType);
    if (!mimeType) {
      throw new FeishuAPIError(0, "下载的消息附件不是受支持的图片格式");
    }
    return {
      messageId: cleanMsgId,
      imageKey: cleanKey,
      mimeType,
      data: buf,
      sizeBytes: buf.length,
    };
  }

  /**
   * Read-only download of a small plain-text/script/log/config attachment inside a chat message.
   * Rejects sensitive credential files, binary payloads, and oversized files; redacts secrets.
   */
  async downloadMessageTextFile(
    messageId: string,
    fileKey: string,
    fileName: string,
    opts: { maxBytes?: number; maxChars?: number } = {},
  ): Promise<DownloadedFeishuFile> {
    if (!isReadableTextAttachment(fileName)) {
      throw new FeishuAPIError(0, `暂不支持直接读取该类型或敏感附件：${fileName || "(未知文件名)"}`);
    }
    const cleanMsgId = messageId.trim();
    const cleanKey = normalizeSafeImageKey(fileKey);
    const maxBytes = Math.max(
      8 * 1024,
      Math.min(opts.maxBytes ?? DEFAULT_MAX_TEXT_FILE_BYTES, 512 * 1024),
    );
    const maxChars = Math.max(200, Math.min(opts.maxChars ?? 1200, 4000));

    const { buffer: buf } = await this.downloadMessageResourceRaw(
      cleanMsgId,
      cleanKey,
      "file",
      maxBytes,
    );
    if (buf.length === 0) {
      return {
        messageId: cleanMsgId,
        fileKey: cleanKey,
        fileName,
        content: "（空文件）",
        sizeBytes: 0,
        truncated: false,
      };
    }
    if (isLikelyBinaryBuffer(buf)) {
      throw new FeishuAPIError(0, `附件 ${fileName} 为二进制内容，已跳过文本读取`);
    }

    const rawText = buf.toString("utf-8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    const redacted = redactSecrets(rawText);
    const lines = redacted.split("\n");
    let truncated = false;
    let body = lines.slice(0, 36).join("\n");
    if (lines.length > 36) {
      truncated = true;
    }
    if (body.length > maxChars) {
      body = body.slice(0, maxChars).trimEnd();
      truncated = true;
    }
    if (truncated) {
      body = `${body}\n...(共 ${lines.length} 行 / ${buf.length} 字节，已截断)...`;
    }
    return {
      messageId: cleanMsgId,
      fileKey: cleanKey,
      fileName,
      content: body,
      sizeBytes: buf.length,
      truncated,
    };
  }

  /**
   * Read-only search across the user's visible Feishu messages (`POST /open-apis/search/v2/message`,
   * requires `search:message` scope), then hydrate top matching message items.
   */
  async searchMessagesAsUser(
    query: string,
    opts: {
      chatIds?: string[];
      daysBack?: number;
      maxResults?: number;
      excludeMessageIds?: Set<string>;
    } = {},
  ): Promise<FeishuUserMessageItem[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    const maxResults = Math.max(1, Math.min(opts.maxResults ?? 5, 10));
    const daysBack = Math.max(1, Math.min(opts.daysBack ?? 30, 90));
    const nowSec = Math.floor(Date.now() / 1000);
    const startSec = nowSec - daysBack * 86_400;

    const data = await this.requestAsUser<{ items?: string[] }>({
      method: "POST",
      path: "/open-apis/search/v2/message",
      params: {
        user_id_type: "open_id",
        page_size: Math.min(20, maxResults * 2 + 2),
      },
      body: {
        query: cleanQuery,
        start_time: String(startSec),
        end_time: String(nowSec),
        ...(opts.chatIds && opts.chatIds.length > 0 ? { chat_ids: opts.chatIds.slice(0, 10) } : {}),
      },
    });

    const ids = (data.items ?? [])
      .map((id) => String(id ?? "").trim())
      .filter((id) => Boolean(id) && !opts.excludeMessageIds?.has(id))
      .slice(0, maxResults);
    if (ids.length === 0) return [];

    const fetched = await Promise.all(
      ids.map(async (mid) => {
        try {
          const items = await this.getMessageItems(mid);
          return items.find((it) => it.messageId === mid) ?? items[0] ?? null;
        } catch {
          return null;
        }
      }),
    );

    return fetched.filter(
      (m): m is FeishuUserMessageItem =>
        Boolean(m && !m.deleted && m.msgType !== "system" && m.text.trim()),
    );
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
