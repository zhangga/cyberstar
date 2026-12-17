import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { MeegoAgentConfig, MeegoRelation } from "../../shared/schemas.js";
import {
  assertSafeWindowsCmdArgs,
  killProcessTree,
  redactSecrets,
  resolveWindowsExecutable,
  sanitizeChildEnv,
  validateCliBinary,
} from "./security.js";

const ALLOWED_MEEGO_CLI_RE = /^(?:bytedcli)(?:\.(?:cmd|exe|bat|ps1))?$/i;
const MAX_CLI_STDOUT_BYTES = 512 * 1024;
const KEEP_CLI_TAIL_BYTES = 128 * 1024;
const MIN_CALL_INTERVAL_MS = 450;
const DEFAULT_CLI_TIMEOUT_MS = 35_000;

export interface MeegoAuthStatus {
  cliAvailable: boolean;
  authenticated: boolean;
  endpoint: string;
  userKey: string;
  userName: string;
  email: string;
  message: string;
}

export interface MeegoSpaceInfo {
  projectKey: string;
  projectName: string;
  simpleName: string;
}

export interface MeegoWorkItemTypeInfo {
  typeKey: string;
  apiName: string;
  name: string;
  disabled: boolean;
}

export interface MeegoWorkItemCandidate {
  projectKey: string;
  projectName: string;
  workItemId: string;
  workItemType: string;
  workItemTypeName: string;
  workItemName: string;
  workItemStatus: string;
  updatedAt: string;
  relation: MeegoRelation;
  nodeNames: string[];
}

export interface MeegoCommentItem {
  id: string;
  content: string;
  authorName: string;
  authorKey: string;
  createdAt: string;
}

export interface MeegoWorkItemDetail {
  projectKey: string;
  projectName: string;
  projectSimpleName: string;
  workItemId: string;
  workItemType: string;
  workItemTypeName: string;
  workItemName: string;
  workItemStatus: string;
  workItemUrl: string;
  priority: string;
  description: string;
  descriptionRaw: string;
  createBy: string;
  createTime: string;
  updateTime: string;
  updatedBy: string;
  currentOperators: string[];
  roleSummary: string[];
}

export interface MeegoPostCommentResult {
  ok: boolean;
  commentId: string;
  dryRun: boolean;
  error?: string;
}

export interface MeegoProviderClient {
  checkStatus(opts?: { forceRefresh?: boolean }): Promise<MeegoAuthStatus>;
  listMyTodos(opts: {
    scope: "in_progress" | "all" | "not_started";
    action?: "todo" | "done";
    maxPages?: number;
  }): Promise<MeegoWorkItemCandidate[]>;
  searchProject(query: string): Promise<MeegoSpaceInfo | null>;
  listWorkItemTypes(projectKey: string): Promise<MeegoWorkItemTypeInfo[]>;
  listWatchedWorkItems(opts: {
    projectKey: string;
    projectName: string;
    typeKey: string;
    typeName: string;
    userKey: string;
    lookbackDays: number;
    limit?: number;
  }): Promise<MeegoWorkItemCandidate[]>;
  getWorkItemDetail(
    projectKey: string,
    workItemId: string,
    fallback?: Partial<MeegoWorkItemCandidate>,
  ): Promise<MeegoWorkItemDetail>;
  listComments(projectKey: string, workItemId: string, page?: number): Promise<MeegoCommentItem[]>;
  postComment(opts: {
    projectKey: string;
    workItemId: string;
    content: string;
    commentId?: string;
    dryRun?: boolean;
  }): Promise<MeegoPostCommentResult>;
}

function appendBounded(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= MAX_CLI_STDOUT_BYTES) return next;
  return (
    next.slice(0, MAX_CLI_STDOUT_BYTES - KEEP_CLI_TAIL_BYTES) +
    "\n...[truncated]...\n" +
    next.slice(-KEEP_CLI_TAIL_BYTES)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Unwrap the nested JSON payload returned by `bytedcli --json meego ...` MCP commands.
 */
export function parseMeegoMcpPayload(envelope: unknown): Record<string, unknown> | null {
  if (!envelope || typeof envelope !== "object") return null;
  const root = envelope as Record<string, unknown>;
  const data =
    root.data && typeof root.data === "object"
      ? (root.data as Record<string, unknown>)
      : root;
  const result =
    data.result && typeof data.result === "object"
      ? (data.result as Record<string, unknown>)
      : data;

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim().startsWith("{")) {
          const parsed = parseJsonSafe(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        }
      }
    }
  }
  return result;
}

/**
 * Strip HTML tags & decode common entities from Meego rich-text description / comments.
 */
export function stripMeegoHtml(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const CLOSED_STATUS_RE =
  /^(?:closed|done|resolved|finished|completed|aborted|cancelled|canceled|rejected|verified|wontfix|end|已关闭|已完成|已解决|已终止|已取消|已发布|已上线|已验收|已归档|关闭|完成|终止|取消)$/i;

export function isClosedWorkItemStatus(status: string): boolean {
  const clean = status.trim();
  if (!clean) return false;
  return CLOSED_STATUS_RE.test(clean);
}

export function buildMeegoWorkItemUrl(opts: {
  endpoint?: string;
  projectSimpleName?: string;
  projectKey?: string;
  workItemType?: string;
  workItemId: string;
}): string {
  const base = (opts.endpoint || "https://meego.larkoffice.com").replace(/\/+$/, "");
  const spaceSlug = (opts.projectSimpleName || opts.projectKey || "").trim();
  const typeKey = (opts.workItemType || "story").trim();
  if (!spaceSlug || !opts.workItemId) return "";
  return `${base}/${encodeURIComponent(spaceSlug)}/${encodeURIComponent(typeKey)}/detail/${encodeURIComponent(opts.workItemId)}`;
}

function escapeMqlBacktickIdent(ident: string): string {
  return ident.replace(/[`\r\n]/g, "").trim();
}

function escapeMqlSingleQuote(val: string): string {
  return val.replace(/['\\\r\n]/g, "").trim();
}

export function buildWatcherMql(opts: {
  projectName: string;
  typeName: string;
  userKey: string;
  limit?: number;
}): string {
  const safeSpace = escapeMqlBacktickIdent(opts.projectName);
  const safeType = escapeMqlBacktickIdent(opts.typeName);
  const safeUser = escapeMqlSingleQuote(opts.userKey);
  const capped = Math.min(50, Math.max(1, Math.floor(opts.limit ?? 25)));
  return (
    `SELECT \`work_item_id\`, \`name\`, \`work_item_status\`, \`updated_at\` ` +
    `FROM \`${safeSpace}\`.\`${safeType}\` ` +
    `WHERE array_contains(\`watchers\`, '<id:${safeUser}>') ` +
    `ORDER BY \`updated_at\` DESC LIMIT ${capped}`
  );
}

/**
 * Parse `bytedcli --json meego todo list` response into deduplicated candidates.
 * Multi-node ownership on the same work item is merged into a single candidate with `nodeNames`.
 */
export function parseMeegoTodoList(envelope: unknown): MeegoWorkItemCandidate[] {
  const payload = parseMeegoMcpPayload(envelope);
  const rawList = Array.isArray(payload?.list) ? payload.list : [];
  const byKey = new Map<string, MeegoWorkItemCandidate>();

  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const wi =
      rec.work_item_info && typeof rec.work_item_info === "object"
        ? (rec.work_item_info as Record<string, unknown>)
        : {};
    const nodeInfo =
      rec.node_info && typeof rec.node_info === "object"
        ? (rec.node_info as Record<string, unknown>)
        : {};
    const stateInfo =
      rec.state_info && typeof rec.state_info === "object"
        ? (rec.state_info as Record<string, unknown>)
        : {};

    const projectKey = String(rec.project_key ?? "").trim();
    const projectName = String(rec.project_name ?? "").trim();
    const workItemId = String(wi.work_item_id ?? rec.work_item_id ?? "").trim();
    if (!projectKey || !workItemId) continue;

    const workItemName = String(wi.work_item_name ?? rec.work_item_name ?? "").trim();
    const workItemType = String(wi.work_item_type_key ?? rec.work_item_type_key ?? "").trim();
    const nodeName = String(nodeInfo.node_name ?? "").trim();
    const statusName =
      String(stateInfo.start_state_key_name ?? "").trim() ||
      String(stateInfo.end_state_key_name ?? "").trim() ||
      nodeName;

    const mapKey = `${projectKey}:${workItemId}`;
    const existing = byKey.get(mapKey);
    if (existing) {
      if (nodeName && !existing.nodeNames.includes(nodeName)) {
        existing.nodeNames.push(nodeName);
      }
      if (!existing.workItemStatus && statusName) {
        existing.workItemStatus = statusName;
      }
      continue;
    }

    byKey.set(mapKey, {
      projectKey,
      projectName,
      workItemId,
      workItemType,
      workItemTypeName: workItemType === "issue" ? "缺陷" : workItemType === "story" ? "需求" : workItemType,
      workItemName,
      workItemStatus: statusName,
      updatedAt: "",
      relation: "assigned",
      nodeNames: nodeName ? [nodeName] : [],
    });
  }

  return Array.from(byKey.values());
}

function extractMoqlFieldText(field: Record<string, unknown>): string {
  const val = field.value;
  if (!val || typeof val !== "object") return String(val ?? "").trim();
  const v = val as Record<string, unknown>;
  if (typeof v.string_value === "string") return v.string_value.trim();
  if (v.long_value !== undefined && v.long_value !== null) return String(v.long_value).trim();
  if (v.int_value !== undefined && v.int_value !== null) return String(v.int_value).trim();
  if (v.double_value !== undefined && v.double_value !== null) return String(v.double_value).trim();
  if (Array.isArray(v.key_label_value_list) && v.key_label_value_list.length > 0) {
    const first = v.key_label_value_list[0] as Record<string, unknown>;
    return String(first?.label ?? first?.key ?? "").trim();
  }
  if (v.key_label_value && typeof v.key_label_value === "object") {
    const kl = v.key_label_value as Record<string, unknown>;
    return String(kl.label ?? kl.key ?? "").trim();
  }
  return "";
}

/**
 * Parse `bytedcli --json meego workitem list --mql ...` output into watcher candidates.
 */
export function parseMeegoMqlItems(
  envelope: unknown,
  meta: {
    projectKey: string;
    projectName: string;
    typeKey: string;
    typeName: string;
    relation?: MeegoRelation;
  },
): MeegoWorkItemCandidate[] {
  const payload = parseMeegoMcpPayload(envelope);
  const dataGroups =
    payload?.data && typeof payload.data === "object"
      ? (payload.data as Record<string, unknown>)
      : null;
  if (!dataGroups) return [];

  const out: MeegoWorkItemCandidate[] = [];
  const seen = new Set<string>();

  for (const groupItems of Object.values(dataGroups)) {
    if (!Array.isArray(groupItems)) continue;
    for (const item of groupItems) {
      if (!item || typeof item !== "object") continue;
      const fields = (item as Record<string, unknown>).moql_field_list;
      if (!Array.isArray(fields)) continue;

      let workItemId = "";
      let workItemName = "";
      let workItemStatus = "";
      let updatedAt = "";

      for (const f of fields) {
        if (!f || typeof f !== "object") continue;
        const rec = f as Record<string, unknown>;
        const key = String(rec.key ?? "").toLowerCase();
        const text = extractMoqlFieldText(rec);
        if (key === "work_item_id" || key === "id") workItemId = text;
        else if (key === "name" || key === "work_item_name") workItemName = text;
        else if (key === "work_item_status" || key === "status") workItemStatus = text;
        else if (key === "updated_at" || key === "update_time") updatedAt = text;
      }

      if (!workItemId || seen.has(workItemId)) continue;
      seen.add(workItemId);
      out.push({
        projectKey: meta.projectKey,
        projectName: meta.projectName,
        workItemId,
        workItemType: meta.typeKey,
        workItemTypeName: meta.typeName,
        workItemName,
        workItemStatus,
        updatedAt,
        relation: meta.relation ?? "watched",
        nodeNames: [],
      });
    }
  }

  return out;
}

export function parseMeegoWorkItemDetail(
  envelope: unknown,
  opts: { endpoint?: string; fallback?: Partial<MeegoWorkItemCandidate> } = {},
): MeegoWorkItemDetail {
  const payload = parseMeegoMcpPayload(envelope) ?? {};
  const attr =
    payload.work_item_attribute && typeof payload.work_item_attribute === "object"
      ? (payload.work_item_attribute as Record<string, unknown>)
      : {};
  const ownedProject =
    attr.owned_project && typeof attr.owned_project === "object"
      ? (attr.owned_project as Record<string, unknown>)
      : {};
  const wiType =
    attr.work_item_type && typeof attr.work_item_type === "object"
      ? (attr.work_item_type as Record<string, unknown>)
      : {};
  const wiStatus =
    attr.work_item_status && typeof attr.work_item_status === "object"
      ? (attr.work_item_status as Record<string, unknown>)
      : {};
  const createByObj =
    attr.create_by && typeof attr.create_by === "object"
      ? (attr.create_by as Record<string, unknown>)
      : {};
  const updatedByObj =
    attr.updated_by && typeof attr.updated_by === "object"
      ? (attr.updated_by as Record<string, unknown>)
      : {};

  const projectKey =
    String(ownedProject.key ?? "").trim() || opts.fallback?.projectKey || "";
  const projectName =
    String(ownedProject.name ?? "").trim() || opts.fallback?.projectName || "";
  const projectSimpleName = String(ownedProject.simple_name ?? "").trim();
  const workItemId =
    String(attr.work_item_id ?? "").trim() || opts.fallback?.workItemId || "";
  const workItemType =
    String(wiType.key ?? "").trim() || opts.fallback?.workItemType || "";
  const workItemTypeName =
    String(wiType.name ?? "").trim() || opts.fallback?.workItemTypeName || workItemType;
  const workItemName =
    String(attr.work_item_name ?? "").trim() || opts.fallback?.workItemName || "";
  const workItemStatus =
    String(wiStatus.name ?? wiStatus.key ?? "").trim() || opts.fallback?.workItemStatus || "";

  let descriptionRaw = "";
  let priority = "";
  const currentOperators: string[] = [];

  const fields = Array.isArray(payload.work_item_fields) ? payload.work_item_fields : [];
  for (const f of fields) {
    if (!f || typeof f !== "object") continue;
    const rec = f as Record<string, unknown>;
    const key = String(rec.key ?? "").toLowerCase();
    const val = rec.value;
    if (key === "description") {
      descriptionRaw = typeof val === "string" ? val : JSON.stringify(val ?? "");
    } else if (key === "priority") {
      if (val && typeof val === "object") {
        const pv = val as Record<string, unknown>;
        priority = String(pv.label ?? pv.name ?? pv.value ?? "").trim();
      } else if (val !== undefined && val !== null) {
        priority = String(val).trim();
      }
    } else if (key === "current_status_operator" && Array.isArray(val)) {
      for (const u of val) {
        if (u && typeof u === "object") {
          const name = String((u as Record<string, unknown>).name ?? "").trim();
          if (name && !currentOperators.includes(name)) currentOperators.push(name);
        }
      }
    }
  }

  const roleSummary: string[] = [];
  if (Array.isArray(attr.role_members)) {
    for (const r of attr.role_members) {
      if (!r || typeof r !== "object") continue;
      const roleRec = r as Record<string, unknown>;
      const roleName = String(roleRec.name ?? roleRec.key ?? "").trim();
      const members = Array.isArray(roleRec.members)
        ? roleRec.members
            .map((m) => (m && typeof m === "object" ? String((m as Record<string, unknown>).name ?? "").trim() : ""))
            .filter(Boolean)
        : [];
      if (roleName && members.length > 0) {
        roleSummary.push(`${roleName}: ${members.join("、")}`);
      }
    }
  }

  const workItemUrl = buildMeegoWorkItemUrl({
    endpoint: opts.endpoint,
    projectSimpleName,
    projectKey,
    workItemType,
    workItemId,
  });

  return {
    projectKey,
    projectName,
    projectSimpleName,
    workItemId,
    workItemType,
    workItemTypeName,
    workItemName,
    workItemStatus,
    workItemUrl,
    priority,
    description: stripMeegoHtml(descriptionRaw).slice(0, 6000),
    descriptionRaw: descriptionRaw.slice(0, 8000),
    createBy: String(createByObj.name ?? createByObj.email ?? "").trim(),
    createTime: String(attr.create_time ?? "").trim(),
    updateTime: String(attr.update_time ?? opts.fallback?.updatedAt ?? "").trim(),
    updatedBy: String(updatedByObj.name ?? updatedByObj.email ?? "").trim(),
    currentOperators,
    roleSummary,
  };
}

export function parseMeegoComments(envelope: unknown): MeegoCommentItem[] {
  const payload = parseMeegoMcpPayload(envelope) ?? {};
  const rawList = Array.isArray(payload.comments)
    ? payload.comments
    : Array.isArray(payload.list)
      ? payload.list
      : [];

  const out: MeegoCommentItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id ?? rec.comment_id ?? "").trim();
    const rawContent = String(rec.content ?? rec.text ?? rec.rich_text ?? "").trim();
    const content = stripMeegoHtml(rawContent);
    const authorObj =
      rec.creator && typeof rec.creator === "object"
        ? (rec.creator as Record<string, unknown>)
        : rec.operator && typeof rec.operator === "object"
          ? (rec.operator as Record<string, unknown>)
          : null;
    const authorName = String(
      authorObj?.name ??
        authorObj?.name_cn ??
        rec.operator_name ??
        rec.creator_name ??
        rec.user_name ??
        "",
    ).trim();
    const authorKey = String(
      authorObj?.key ?? authorObj?.user_key ?? rec.operator_key ?? rec.creator_key ?? "",
    ).trim();
    const createdAt = String(rec.created_at ?? rec.create_time ?? rec.updated_at ?? "").trim();

    if (!content && !id) continue;
    out.push({ id, content, authorName, authorKey, createdAt });
  }
  return out;
}

/**
 * Compute a stable fingerprint of a work item's current state (update_time + comments tail)
 * so unchanged work items are skipped cleanly across repeated scans.
 */
export function computeMeegoSourceFingerprint(
  detail: Pick<MeegoWorkItemDetail, "workItemStatus" | "updateTime" | "description">,
  comments: MeegoCommentItem[],
): string {
  const lastComment = comments.length > 0 ? comments[comments.length - 1] : null;
  const raw = [
    detail.workItemStatus,
    detail.updateTime,
    detail.description.slice(0, 600),
    String(comments.length),
    lastComment?.id ?? "",
    lastComment?.createdAt ?? "",
    (lastComment?.content ?? "").slice(0, 200),
  ].join("|");
  return crypto.createHash("sha256").update(raw, "utf-8").digest("hex").slice(0, 24);
}

/**
 * Non-blocking best-effort desktop OS idle time query (minutes since last mouse/keyboard input).
 * Returns `null` if unsupported or query fails so scheduling gracefully falls back to time window.
 */
export async function getSystemIdleMinutes(timeoutMs = 3000): Promise<number | null> {
  if (process.env.VITEST) return null;

  if (process.platform === "win32") {
    const psScript = [
      "$code = @'",
      "using System;",
      "using System.Runtime.InteropServices;",
      "public static class CyberStarIdle {",
      "  [StructLayout(LayoutKind.Sequential)]",
      "  struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
      '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
      "  public static uint GetIdleMs() {",
      "    LASTINPUTINFO lii = new LASTINPUTINFO();",
      "    lii.cbSize = (uint)Marshal.SizeOf(lii);",
      "    if (!GetLastInputInfo(ref lii)) return 0;",
      "    return unchecked((uint)Environment.TickCount - lii.dwTime);",
      "  }",
      "}",
      "'@",
      "Add-Type -TypeDefinition $code -Language CSharp | Out-Null",
      "[Console]::WriteLine([CyberStarIdle]::GetIdleMs())",
    ].join("\n");

    const res = await spawnSmallCapture("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      psScript,
    ], timeoutMs);
    if (!res.ok) return null;
    const ms = Number.parseFloat(res.stdout.trim().split(/\r?\n/).pop() ?? "");
    if (!Number.isFinite(ms) || ms < 0) return null;
    return Math.round((ms / 60_000) * 10) / 10;
  }

  if (process.platform === "darwin") {
    const res = await spawnSmallCapture(
      "ioreg",
      ["-c", "IOHIDSystem"],
      timeoutMs,
    );
    if (!res.ok) return null;
    const m = res.stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    if (!m) return null;
    const ns = Number.parseFloat(m[1]);
    if (!Number.isFinite(ns) || ns < 0) return null;
    return Math.round((ns / 1e9 / 60) * 10) / 10;
  }

  return null;
}

function spawnSmallCapture(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        env: sanitizeChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve({ ok: false, stdout: "", stderr: "" });
      return;
    }

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      resolve({ ok: false, stdout, stderr: "timeout" });
    }, timeoutMs);

    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < 32_768) stdout += d;
    });
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < 16_384) stderr += d;
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

export class BytedcliMeegoClient implements MeegoProviderClient {
  private lastCallAtMs = 0;
  private cachedAuth: { fetchedAtMs: number; value: MeegoAuthStatus } | null = null;
  private cachedTypes = new Map<string, { fetchedAtMs: number; types: MeegoWorkItemTypeInfo[] }>();
  private cachedSpaces = new Map<string, MeegoSpaceInfo>();

  constructor(private readonly getConfig: () => MeegoAgentConfig) {}

  private resolveCliBin(): string {
    return validateCliBinary(this.getConfig().cliBin, "bytedcli", ALLOWED_MEEGO_CLI_RE);
  }

  private async pace(): Promise<void> {
    const now = Date.now();
    const waitMs = MIN_CALL_INTERVAL_MS - (now - this.lastCallAtMs);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    this.lastCallAtMs = Date.now();
  }

  private async execOnce(
    args: string[],
    timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const cliBin = this.resolveCliBin();
    const fullArgs = ["--no-auto-upgrade", "--json", ...args];

    return new Promise((resolve, reject) => {
      const isWin = process.platform === "win32";
      const env = {
        ...sanitizeChildEnv(),
        BYTEDCLI_NO_AUTO_UPGRADE: "1",
      };

      let child: ReturnType<typeof spawn>;
      try {
        if (isWin) {
          const resolved = resolveWindowsExecutable(cliBin);
          const winArgs = [...resolved.prefixArgs, ...fullArgs];
          if (resolved.needsCmdShell) {
            assertSafeWindowsCmdArgs([resolved.command, ...winArgs]);
            child = spawn("cmd.exe", ["/d", "/s", "/c", resolved.command, ...winArgs], {
              windowsHide: true,
              env,
              stdio: ["ignore", "pipe", "pipe"],
            });
          } else {
            child = spawn(resolved.command, winArgs, {
              windowsHide: true,
              env,
              stdio: ["ignore", "pipe", "pipe"],
            });
          }
        } else {
          child = spawn(cliBin, fullArgs, {
            detached: true,
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });
        }
      } catch (err) {
        reject(err);
        return;
      }

      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProcessTree(child);
        reject(new Error(`bytedcli meego 执行超时（>${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);

      child.stdout?.setEncoding("utf-8");
      child.stderr?.setEncoding("utf-8");
      child.stdout?.on("data", (d: string) => {
        stdout = appendBounded(stdout, d);
      });
      child.stderr?.on("data", (d: string) => {
        stderr = appendBounded(stderr, d);
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }

  private async runJson(
    args: string[],
    opts: { timeoutMs?: number; maxRetries?: number } = {},
  ): Promise<Record<string, unknown>> {
    const maxRetries = opts.maxRetries ?? 2;
    let lastErr: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.pace();
      try {
        const res = await this.execOnce(args, opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS);
        const parsed = parseJsonSafe(res.stdout);
        const obj =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;

        if (obj && obj.status === "success") {
          return obj;
        }

        const errObj =
          obj?.error && typeof obj.error === "object"
            ? (obj.error as Record<string, unknown>)
            : null;
        const errCode = String(errObj?.code ?? "");
        const errMsg = redactSecrets(
          String(errObj?.message ?? res.stderr ?? res.stdout ?? `exit=${res.code}`),
        ).slice(0, 320);

        const isRateLimit =
          errCode === "MEEGLE_AUTH_STATUS_UNAVAILABLE" ||
          /429|rate.?limit|too many requests|temporarily unavailable/i.test(
            `${errMsg} ${String(errObj?.details ?? "")}`,
          );

        if (isRateLimit && attempt < maxRetries) {
          await sleep(1400 * (attempt + 1));
          continue;
        }

        throw new Error(errMsg || `bytedcli meego 调用失败（code=${res.code}）`);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        lastErr = error;
        if (
          attempt < maxRetries &&
          /429|rate.?limit|MEEGLE_AUTH_STATUS_UNAVAILABLE/i.test(error.message)
        ) {
          await sleep(1400 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }

    throw lastErr ?? new Error("bytedcli meego 调用失败");
  }

  private async withParamsFile<T>(
    params: Record<string, unknown>,
    fn: (filePath: string) => Promise<T>,
  ): Promise<T> {
    const dir = path.join(os.tmpdir(), "cyberstar-meego-params");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(
      dir,
      `meego-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.json`,
    );
    // Write UTF-8 without BOM so bytedcli JSON parser never trips on U+FEFF
    fs.writeFileSync(filePath, JSON.stringify(params), { encoding: "utf-8", mode: 0o600 });
    try {
      return await fn(filePath);
    } finally {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  async checkStatus(opts: { forceRefresh?: boolean } = {}): Promise<MeegoAuthStatus> {
    if (
      !opts.forceRefresh &&
      this.cachedAuth &&
      Date.now() - this.cachedAuth.fetchedAtMs < 5 * 60_000
    ) {
      return this.cachedAuth.value;
    }

    let statusEnv: Record<string, unknown>;
    try {
      statusEnv = await this.runJson(["meego", "status"], { maxRetries: 1, timeoutMs: 15_000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isMissing = /ENOENT|not recognized|无法找到|not found/i.test(msg);
      return {
        cliAvailable: !isMissing,
        authenticated: false,
        endpoint: "https://meego.larkoffice.com",
        userKey: "",
        userName: "",
        email: "",
        message: isMissing
          ? `未检测到 bytedcli（请先安装或检查 CLI 路径）：${msg}`
          : `Meego 状态检测失败：${msg}`,
      };
    }

    const data =
      statusEnv.data && typeof statusEnv.data === "object"
        ? (statusEnv.data as Record<string, unknown>)
        : {};
    const authenticated = Boolean(data.authenticated || data.official_meegle_cli_authenticated);
    const endpoint = String(data.endpoint ?? "https://meego.larkoffice.com").trim();

    if (!authenticated) {
      const val: MeegoAuthStatus = {
        cliAvailable: true,
        authenticated: false,
        endpoint,
        userKey: "",
        userName: "",
        email: "",
        message: "Meego 尚未登录，请在本机终端运行 `bytedcli meego login` 完成授权",
      };
      this.cachedAuth = { fetchedAtMs: Date.now(), value: val };
      return val;
    }

    let userKey = "";
    let userName = "";
    let email = "";
    try {
      const meEnv = await this.runJson(["meego", "user", "me"], { maxRetries: 1, timeoutMs: 15_000 });
      const meData =
        meEnv.data && typeof meEnv.data === "object"
          ? (meEnv.data as Record<string, unknown>)
          : {};
      userKey = String(meData.user_key ?? "").trim();
      userName = String(meData.name_cn ?? meData.name_en ?? meData.name ?? "").trim();
      email = String(meData.email ?? "").trim();
    } catch {
      // Keep status authenticated even if user me temporarily fails
    }

    const val: MeegoAuthStatus = {
      cliAvailable: true,
      authenticated: true,
      endpoint,
      userKey,
      userName,
      email,
      message: userName
        ? `已认证（${userName} · ${endpoint}）`
        : `已认证（${endpoint}）`,
    };
    this.cachedAuth = { fetchedAtMs: Date.now(), value: val };
    return val;
  }

  async listMyTodos(opts: {
    scope: "in_progress" | "all" | "not_started";
    action?: "todo" | "done";
    maxPages?: number;
  }): Promise<MeegoWorkItemCandidate[]> {
    const action = opts.action ?? "todo";
    const maxPages = Math.min(5, Math.max(1, Math.floor(opts.maxPages ?? 2)));
    const merged = new Map<string, MeegoWorkItemCandidate>();

    for (let page = 1; page <= maxPages; page++) {
      const args = ["meego", "todo", "list", "--action", action, "--page", String(page)];
      if (action === "todo") {
        args.push("--todo-scope", opts.scope);
      }
      const env = await this.runJson(args);
      const items = parseMeegoTodoList(env);
      for (const item of items) {
        const key = `${item.projectKey}:${item.workItemId}`;
        const prev = merged.get(key);
        if (prev) {
          for (const n of item.nodeNames) {
            if (!prev.nodeNames.includes(n)) prev.nodeNames.push(n);
          }
        } else {
          merged.set(key, item);
        }
      }
      const payload = parseMeegoMcpPayload(env);
      const rawCount = Array.isArray(payload?.list) ? payload.list.length : 0;
      if (rawCount < 50) break;
    }

    return Array.from(merged.values());
  }

  async searchProject(query: string): Promise<MeegoSpaceInfo | null> {
    const clean = query.trim();
    if (!clean) return null;
    const cached = this.cachedSpaces.get(clean.toLowerCase());
    if (cached) return cached;

    try {
      const env = await this.withParamsFile({ project_name: clean }, (file) =>
        this.runJson(["meego", "project", "search", "-P", `@${file}`]),
      );
      const payload = parseMeegoMcpPayload(env) ?? {};
      const list = Array.isArray(payload.list)
        ? payload.list
        : Array.isArray(payload.projects)
          ? payload.projects
          : [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const projectKey = String(rec.project_key ?? rec.key ?? "").trim();
        const projectName = String(rec.name ?? rec.project_name ?? clean).trim();
        const simpleName = String(rec.simple_name ?? "").trim();
        if (projectKey) {
          const info: MeegoSpaceInfo = { projectKey, projectName, simpleName };
          this.cachedSpaces.set(clean.toLowerCase(), info);
          this.cachedSpaces.set(projectKey.toLowerCase(), info);
          return info;
        }
      }
    } catch {
      // Fallback: if query looks like a 24-hex project_key, return as-is
      if (/^[a-f0-9]{16,32}$/i.test(clean)) {
        return { projectKey: clean, projectName: clean, simpleName: "" };
      }
    }
    return null;
  }

  async listWorkItemTypes(projectKey: string): Promise<MeegoWorkItemTypeInfo[]> {
    const cached = this.cachedTypes.get(projectKey);
    if (cached && Date.now() - cached.fetchedAtMs < 30 * 60_000) {
      return cached.types;
    }

    const env = await this.runJson([
      "meego",
      "workitem",
      "config",
      "type",
      "list",
      "--project-key",
      projectKey,
    ]);
    const payload = parseMeegoMcpPayload(env) ?? {};
    const list = Array.isArray(payload.list) ? payload.list : [];
    const types: MeegoWorkItemTypeInfo[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const typeKey = String(rec.type_key ?? rec.api_name ?? "").trim();
      const apiName = String(rec.api_name ?? typeKey).trim();
      const name = String(rec.name ?? typeKey).trim();
      const disabled = Number(rec.is_disable ?? 2) === 1;
      if (typeKey && name) {
        types.push({ typeKey, apiName, name, disabled });
      }
    }
    this.cachedTypes.set(projectKey, { fetchedAtMs: Date.now(), types });
    return types;
  }

  async listWatchedWorkItems(opts: {
    projectKey: string;
    projectName: string;
    typeKey: string;
    typeName: string;
    userKey: string;
    lookbackDays: number;
    limit?: number;
  }): Promise<MeegoWorkItemCandidate[]> {
    if (!opts.projectKey || !opts.projectName || !opts.typeName || !opts.userKey) {
      return [];
    }
    const mql = buildWatcherMql({
      projectName: opts.projectName,
      typeName: opts.typeName,
      userKey: opts.userKey,
      limit: opts.limit ?? 25,
    });
    const env = await this.withParamsFile(
      { project_key: opts.projectKey, mql },
      (file) => this.runJson(["meego", "workitem", "list", "-P", `@${file}`]),
    );
    const items = parseMeegoMqlItems(env, {
      projectKey: opts.projectKey,
      projectName: opts.projectName,
      typeKey: opts.typeKey,
      typeName: opts.typeName,
      relation: "watched",
    });

    const cutoffMs = Date.now() - Math.max(1, opts.lookbackDays) * 86_400_000;
    return items.filter((item) => {
      if (isClosedWorkItemStatus(item.workItemStatus)) return false;
      if (item.updatedAt) {
        const parsedMs = Date.parse(item.updatedAt.replace(" ", "T"));
        if (Number.isFinite(parsedMs) && parsedMs < cutoffMs) {
          return false;
        }
      }
      return true;
    });
  }

  async getWorkItemDetail(
    projectKey: string,
    workItemId: string,
    fallback?: Partial<MeegoWorkItemCandidate>,
  ): Promise<MeegoWorkItemDetail> {
    const auth = await this.checkStatus();
    const env = await this.runJson([
      "meego",
      "workitem",
      "get",
      "--project-key",
      projectKey,
      "--work-item-id",
      workItemId,
    ]);
    return parseMeegoWorkItemDetail(env, {
      endpoint: auth.endpoint,
      fallback,
    });
  }

  async listComments(
    projectKey: string,
    workItemId: string,
    page = 1,
  ): Promise<MeegoCommentItem[]> {
    const env = await this.runJson([
      "meego",
      "comment",
      "list",
      "--project-key",
      projectKey,
      "--work-item-id",
      workItemId,
      "--page",
      String(Math.max(1, Math.floor(page))),
    ]);
    return parseMeegoComments(env);
  }

  async postComment(opts: {
    projectKey: string;
    workItemId: string;
    content: string;
    commentId?: string;
    dryRun?: boolean;
  }): Promise<MeegoPostCommentResult> {
    const cleanContent = opts.content.trim();
    if (!cleanContent) {
      return { ok: false, commentId: "", dryRun: Boolean(opts.dryRun), error: "评论内容不能为空" };
    }
    const payload: Record<string, unknown> = {
      project_key: opts.projectKey,
      work_item_id: opts.workItemId,
      content: cleanContent,
      ...(opts.commentId ? { action: "update", comment_id: opts.commentId } : {}),
    };

    try {
      const env = await this.withParamsFile(payload, (file) => {
        const args = ["meego", "comment", "create", "-P", `@${file}`];
        if (opts.dryRun) args.push("--dry-run");
        return this.runJson(args, { maxRetries: 1 });
      });
      const parsed = parseMeegoMcpPayload(env) ?? {};
      const commentId = String(
        parsed.comment_id ??
          parsed.id ??
          (parsed.comment && typeof parsed.comment === "object"
            ? (parsed.comment as Record<string, unknown>).id
            : "") ??
          opts.commentId ??
          "",
      ).trim();
      return {
        ok: true,
        commentId,
        dryRun: Boolean(opts.dryRun),
      };
    } catch (err) {
      return {
        ok: false,
        commentId: "",
        dryRun: Boolean(opts.dryRun),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
