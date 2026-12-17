import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Shared security, path-sandbox, secret-redaction, and safe subprocess helpers.
 */

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strip CyberStar's own secret env vars (loaded from .env into process.env)
 * before spawning external CLIs or project commands.
 */
export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (/^CYBERSTAR_/i.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

export const SENSITIVE_DIR_SEGMENTS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".aws",
  ".ssh",
  ".kube",
  ".gnupg",
  ".docker",
]);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  ".pgpass",
  "serviceaccountkey.json",
  "credentials.json",
  "secrets.json",
  "secret.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "appsettings.production.json",
  "cyberstar.db",
  "cyberstar.db-wal",
  "cyberstar.db-shm",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".ppk",
  ".ovpn",
  ".gpg",
  ".jks",
  ".keystore",
  ".tfstate",
  ".tfvars",
  ".env",
]);

export function isSensitiveFileName(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_BASENAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (lower.endsWith(".env") || lower.includes(".env.")) return true;
  if (lower.startsWith("id_rsa.") || lower.startsWith("id_ed25519.")) return true;
  if (lower.startsWith("terraform.tfstate") || lower.startsWith("terraform.tfvars")) return true;
  if (lower.startsWith("cyberstar.db")) return true;
  const ext = path.extname(lower);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Checks every path segment (not just basename) so `.git/config`, `.git/hooks/pre-commit`,
 * `.aws/credentials`, `sub/prod.env`, etc. are all blocked.
 */
export function isSensitivePath(targetPath: string, rootPath?: string): boolean {
  const checkTarget = rootPath
    ? path.relative(path.resolve(rootPath), path.resolve(targetPath))
    : targetPath;
  const normalized = checkTarget.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
  }
  const base = segments[segments.length - 1] ?? path.basename(targetPath);
  return isSensitiveFileName(base);
}

function isRelativeContained(rel: string): boolean {
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

function resolveCanonicalPath(targetAbs: string): { ok: boolean; realPath: string; reason?: string } {
  // Check exact path first (including detecting dangling symlinks)
  try {
    const lstat = fs.lstatSync(targetAbs);
    if (lstat.isSymbolicLink()) {
      try {
        return { ok: true, realPath: fs.realpathSync(targetAbs) };
      } catch {
        return { ok: false, realPath: targetAbs, reason: "禁止访问悬空软链接" };
      }
    }
    return { ok: true, realPath: fs.realpathSync(targetAbs) };
  } catch {
    // Path does not exist yet (e.g. write_file creating a new file): walk up to nearest existing ancestor
    const tail: string[] = [];
    let cur = targetAbs;
    for (let depth = 0; depth < 64; depth += 1) {
      const parent = path.dirname(cur);
      tail.unshift(path.basename(cur));
      if (parent === cur) {
        return { ok: true, realPath: targetAbs };
      }
      cur = parent;
      try {
        const lstat = fs.lstatSync(cur);
        if (lstat.isSymbolicLink()) {
          const realAncestor = fs.realpathSync(cur);
          return { ok: true, realPath: path.join(realAncestor, ...tail) };
        }
        const realAncestor = fs.realpathSync(cur);
        return { ok: true, realPath: path.join(realAncestor, ...tail) };
      } catch {
        // Keep walking up
      }
    }
    return { ok: true, realPath: targetAbs };
  }
}

export interface SafePathCheckResult {
  ok: boolean;
  absTarget: string;
  realRoot: string;
  realTarget: string;
  relPath: string;
  reason?: string;
}

/**
 * Verifies targetPath stays strictly inside rootPath even after resolving symlinks / NTFS junctions.
 * Optionally rejects sensitive directories/files (both lexical path and symlink target).
 */
export function resolveSafePathInsideRoot(
  rootPath: string,
  targetPath: string,
  opts?: { allowSensitive?: boolean },
): SafePathCheckResult {
  const absRoot = path.resolve(rootPath);
  const absTarget = path.resolve(targetPath);

  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    realRoot = absRoot;
  }

  // 1. Lexical containment check (fixes `..foo.ts` false positive)
  const lexRel = path.relative(absRoot, absTarget);
  if (!isRelativeContained(lexRel)) {
    return {
      ok: false,
      absTarget,
      realRoot,
      realTarget: absTarget,
      relPath: lexRel.replace(/\\/g, "/"),
      reason: "路径越界：不能访问工程根目录之外的文件",
    };
  }

  // 2. Canonical realpath containment check (blocks symlink / NTFS junction escape)
  const canon = resolveCanonicalPath(absTarget);
  if (!canon.ok) {
    return {
      ok: false,
      absTarget,
      realRoot,
      realTarget: canon.realPath,
      relPath: lexRel.replace(/\\/g, "/"),
      reason: canon.reason ?? "路径解析失败",
    };
  }

  const compareRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const compareTarget = process.platform === "win32" ? canon.realPath.toLowerCase() : canon.realPath;
  const realRel = path.relative(compareRoot, compareTarget);
  if (!isRelativeContained(realRel)) {
    return {
      ok: false,
      absTarget,
      realRoot,
      realTarget: canon.realPath,
      relPath: lexRel.replace(/\\/g, "/"),
      reason: "路径越界：软链接指向工程根目录之外",
    };
  }

  // 3. Sensitive path check on BOTH lexical path and resolved real target
  if (!opts?.allowSensitive) {
    if (isSensitivePath(absTarget, absRoot) || isSensitivePath(canon.realPath, realRoot)) {
      return {
        ok: false,
        absTarget,
        realRoot,
        realTarget: canon.realPath,
        relPath: lexRel.replace(/\\/g, "/"),
        reason: "禁止访问敏感目录或密钥配置文件（如 .env / .git / 证书 / 凭证）",
      };
    }
  }

  return {
    ok: true,
    absTarget,
    realRoot,
    realTarget: canon.realPath,
    relPath: lexRel.replace(/\\/g, "/"),
  };
}

/**
 * Redact common credential / private key patterns before sending tool output to external LLMs.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(/\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{24,}\b/gi, "$1[REDACTED_TOKEN]")
    .replace(
      /((?:APP_SECRET|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|SECRET_KEY)\s*[:=]\s*["']?)([^\s"'`]{8,})(["']?)/gi,
      "$1[REDACTED]$3",
    );
}

const SHELL_META_REGEX = /[\r\n&|<>^%!"'`$;]/;

export function validateCliBinary(
  rawBin: string | undefined,
  fallback: string,
  allowedBasePattern: RegExp,
): string {
  const bin = (rawBin ?? "").trim() || fallback;
  if (SHELL_META_REGEX.test(bin)) {
    throw new Error(`CLI 路径包含非法字符：${bin.slice(0, 60)}`);
  }
  const base = path.basename(bin).replace(/\.(exe|cmd|bat|sh)$/i, "");
  if (!allowedBasePattern.test(base)) {
    throw new Error(`不允许的 CLI 可执行文件名：${base}`);
  }
  return bin;
}

export function validateModelName(rawModel: string | undefined): string {
  const model = (rawModel ?? "").trim();
  if (!model) return "";
  if (!/^[A-Za-z0-9._:@/-]{1,128}$/.test(model)) {
    throw new Error(`模型名称包含非法字符：${model.slice(0, 60)}`);
  }
  return model;
}

export function validateHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`无效 URL：${rawUrl.slice(0, 80)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http/https 协议 URL：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URL 不允许内嵌账号密码");
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "169.254.169.254" || host === "metadata.google.internal") {
    throw new Error("禁止访问云元数据地址");
  }
  return parsed;
}

export function originsMatch(urlA: string, urlB: string): boolean {
  try {
    return new URL(urlA.trim()).origin === new URL(urlB.trim()).origin;
  } catch {
    return false;
  }
}

/**
 * Locate a genuine standalone `node.exe` on Windows when unwrapping npm `.cmd` shims.
 * Critically, inside packaged Electron (`CyberStar.exe`), `process.execPath` is the Electron GUI app
 * (which enforces single-instance lock and immediately quits with empty stdout if spawned as Node).
 */
export function resolveWindowsNodeBinary(
  cmdDir: string,
  opts: {
    pathEnv?: string;
    execPath?: string;
    isElectron?: boolean;
    existsSync?: (p: string) => boolean;
    isFileSync?: (p: string) => boolean;
  } = {},
): string | null {
  // The shim and PATH always use Windows syntax, including when inspected on other hosts.
  const { join, basename, delimiter } = path.win32;
  const checkFile = (candidate: string): boolean => {
    if (!candidate) return false;
    try {
      if (opts.isFileSync) return opts.isFileSync(candidate);
      if (opts.existsSync) return opts.existsSync(candidate);
      return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };

  // 1) Sibling node.exe next to the `.cmd` shim (mirrors npm's own shim logic)
  if (cmdDir) {
    const sibling = join(cmdDir, "node.exe");
    if (checkFile(sibling)) return sibling;
  }

  // 2) Search PATH for node.exe
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
  const pathDirs = pathEnv
    .split(delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, "node.exe");
    if (checkFile(candidate)) return candidate;
  }

  // 3) Common Windows Node.js installation paths (in case Electron GUI PATH is minimal)
  const commonCandidates = [
    process.env.ProgramFiles ? join(process.env.ProgramFiles, "nodejs", "node.exe") : "",
    process.env["ProgramFiles(x86)"]
      ? join(process.env["ProgramFiles(x86)"], "nodejs", "node.exe")
      : "",
    process.env.NVM_SYMLINK ? join(process.env.NVM_SYMLINK, "node.exe") : "",
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Volta", "bin", "node.exe")
      : "",
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Programs", "nodejs", "node.exe")
      : "",
  ];
  for (const candidate of commonCandidates) {
    if (candidate && checkFile(candidate)) return candidate;
  }

  // 4) Use process.execPath ONLY when running under genuine Node.js (never Electron GUI binary)
  const isElectron = opts.isElectron ?? Boolean("electron" in process.versions);
  const execPath = opts.execPath ?? process.execPath;
  if (!isElectron && basename(execPath).toLowerCase() === "node.exe" && checkFile(execPath)) {
    return execPath;
  }

  return null;
}

/**
 * On Windows, resolve a command name or `.cmd` shim directly to an `.exe` or
 * `node.exe <entry.js>` when possible so we never invoke `cmd.exe /c` on untrusted args.
 */
export function resolveWindowsExecutable(command: string): {
  command: string;
  prefixArgs: string[];
  needsCmdShell: boolean;
} {
  if (process.platform !== "win32") {
    return { command, prefixArgs: [], needsCmdShell: false };
  }

  const findInPath = (cmd: string): string | null => {
    if (cmd.includes("\\") || cmd.includes("/") || cmd.includes(":")) {
      return fs.existsSync(cmd) ? cmd : null;
    }
    const pathDirs = (process.env.PATH ?? "")
      .split(";")
      .map((d) => d.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
    const exts = path.extname(cmd) ? [""] : [".exe", ".cmd", ".bat"];
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${cmd}${ext}`);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Ignore inaccessible dir
        }
      }
    }
    return null;
  };

  const resolved = findInPath(command);
  if (!resolved) {
    // Unknown location; avoid cmd.exe unless explicitly a .cmd/.bat
    const ext = path.extname(command).toLowerCase();
    return {
      command,
      prefixArgs: [],
      needsCmdShell: ext === ".cmd" || ext === ".bat",
    };
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".exe") {
    return { command: resolved, prefixArgs: [], needsCmdShell: false };
  }

  if (ext === ".cmd" || ext === ".bat") {
    // Unwrap standard npm `.cmd` shims (`"%dp0%\node_modules\...\bin.js" %*`)
    try {
      const content = fs.readFileSync(resolved, "utf-8");
      const dir = path.dirname(resolved);
      const jsMatch = content.match(/"%dp0%\\([^"\r\n]+\.(?:m?js|cjs))"/i);
      if (jsMatch?.[1]) {
        const entryJs = path.resolve(dir, jsMatch[1]);
        if (fs.existsSync(entryJs)) {
          const nodeBin = resolveWindowsNodeBinary(dir);
          if (nodeBin) {
            return {
              command: nodeBin,
              prefixArgs: [entryJs],
              needsCmdShell: false,
            };
          }
        }
      }
      const exeMatch = content.match(/"%dp0%\\([^"\r\n]+\.exe)"/i);
      if (exeMatch?.[1]) {
        const entryExe = path.resolve(dir, exeMatch[1]);
        if (fs.existsSync(entryExe)) {
          return {
            command: entryExe,
            prefixArgs: [],
            needsCmdShell: false,
          };
        }
      }
    } catch {
      // Fall back to safe cmd.exe check below
    }
    return { command: resolved, prefixArgs: [], needsCmdShell: true };
  }

  return { command: resolved, prefixArgs: [], needsCmdShell: false };
}

export function assertSafeWindowsCmdArgs(args: string[]): void {
  for (const arg of args) {
    if (/[\r\n&|<>^%!]/.test(arg)) {
      throw new Error("Windows CMD 参数包含不安全的 Shell 元字符，已拦截执行");
    }
  }
}

/**
 * Kills a spawned process and its descendants cleanly on both Windows and POSIX.
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore
    }
  }
}

/**
 * Extract the largest valid top-level JSON object from model text, tolerating
 * surrounding prose and inner Markdown code fences.
 */
export function extractBalancedJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("空响应，无法解析 JSON");
  }

  // Fast path: raw string is directly JSON
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to balanced scan
    }
  }

  // Strip outer markdown fence if the entire payload is wrapped
  const outerFence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const source = outerFence ? outerFence[1].trim() : trimmed;

  // Scan for balanced `{ ... }` objects honoring JSON string escapes
  const candidates: string[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < source.length; j += 1) {
      const ch = source[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(source.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }

  // Try candidates from last to first (models often emit final JSON at the end)
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(candidates[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate
    }
  }

  return JSON.parse(source) as Record<string, unknown>;
}
