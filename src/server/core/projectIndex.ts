import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  LocalProjectRecord,
  PreferredEditor,
  ProjectCodeSearchHit,
  ProjectMatchHit,
} from "../../shared/schemas.js";
import type { Storage } from "../storage.js";
import type { EventBus } from "./bus.js";
import { lookupHint, matchProjectRules } from "./projectRules.js";
import {
  assertSafeWindowsCmdArgs,
  isSensitiveFileName,
  isSensitivePath,
  killProcessTree,
  redactSecrets,
  resolveSafePathInsideRoot,
  resolveWindowsExecutable,
  sanitizeChildEnv,
} from "./security.js";

const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".vs",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "Intermediate",
  "Binaries",
  "Saved",
  "DerivedDataCache",
  ".next",
  ".nuxt",
  ".output",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".idea",
  ".vscode",
  ".turbo",
  ".cache",
  "coverage",
  "data",
  "logs",
  "tmp",
  ".gradle",
  "bin",
  "obj",
]);

const DOMAIN_ZH_TERMS = [
  "客户端",
  "服务器",
  "服务端",
  "后端",
  "前端",
  "引擎",
  "管理",
  "代理",
  "网关",
  "支付",
  "订单",
  "战斗",
  "登录",
  "匹配",
  "大厅",
  "房间",
  "副本",
  "热更",
  "打包",
  "构建",
  "脚本",
  "工具",
  "部署",
  "运维",
  "监控",
  "日志",
  "告警",
  "数据库",
  "缓存",
  "配置",
  "副驾",
  "飞书",
  "微信",
  "记忆",
  "插件",
  "协议",
  "网络",
  "同步",
  "渲染",
  "蓝图",
  "资源",
];

const GENERIC_ALIAS_SUFFIXES = /(工程本身|项目本身|代码仓库|代码库|工程|项目|仓库|本身)$/g;
const GENERIC_STOP_TERMS = new Set(["工程", "项目", "仓库", "本身", "代码", "系统", "服务"]);

/**
 * Automatically decompose descriptive Chinese/English project phrases into crisp short keywords.
 * Example: "示例DS服务器管理工程" -> ["示例", "DS", "DS服务器", "服务器", "管理"]
 */
export function splitDescriptiveAliases(rawAliases: string[]): string[] {
  const out = new Set<string>();

  for (const raw of rawAliases) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Split on common delimiters first
    const pieces = trimmed
      .split(/[,，、;；/|\\\s]+/)
      .map((p) => p.trim())
      .filter(Boolean);

    for (const piece of pieces) {
      const cleaned = piece.replace(GENERIC_ALIAS_SUFFIXES, "").trim();
      if (!cleaned) continue;

      // If already a short 2-3 char single token, keep directly
      if (cleaned.length <= 3 && (/^[A-Za-z0-9_.-]+$/.test(cleaned) || /^[\u4e00-\u9fff]+$/.test(cleaned))) {
        if (!GENERIC_STOP_TERMS.has(cleaned)) out.add(cleaned);
        continue;
      }

      // Split at transitions between ASCII (letters/digits) and CJK
      const segments = cleaned.match(/[A-Za-z0-9][A-Za-z0-9_.-]*|[\u4e00-\u9fff]+/g) ?? [];
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (/^[A-Za-z0-9]/.test(seg)) {
          if (seg.length >= 2) {
            out.add(seg);
            // Also combine ASCII tag with immediately following Chinese domain word (e.g. "DS" + "服务器" -> "DS服务器")
            const nextSeg = segments[i + 1];
            if (nextSeg && /^[\u4e00-\u9fff]+$/.test(nextSeg)) {
              const matchedDomain = DOMAIN_ZH_TERMS.find((d) => nextSeg.startsWith(d));
              if (matchedDomain) {
                out.add(`${seg}${matchedDomain}`);
              }
            }
          }
        } else {
          // Chinese segment: peel out known domain terms while keeping the prefix (e.g. product name)
          let remainder = seg;
          const foundDomains: string[] = [];
          for (const d of DOMAIN_ZH_TERMS) {
            if (remainder.includes(d)) {
              foundDomains.push(d);
              remainder = remainder.split(d).join(" ").trim();
            }
          }
          for (const d of foundDomains) {
            out.add(d);
          }
          for (const left of remainder.split(/\s+/).filter(Boolean)) {
            const stripped = left.replace(GENERIC_ALIAS_SUFFIXES, "").trim();
            if (stripped.length >= 2 && !GENERIC_STOP_TERMS.has(stripped)) {
              out.add(stripped);
            }
          }
          if (foundDomains.length === 0 && seg.length >= 2 && !GENERIC_STOP_TERMS.has(seg)) {
            out.add(seg);
          }
        }
      }
    }
  }

  return Array.from(out).slice(0, 12);
}

let cachedRgBin: string | null | undefined;

export function resolveRipgrepBin(): string | null {
  if (cachedRgBin !== undefined) return cachedRgBin;

  // 1) Check bundled VS Code ripgrep on Windows / macOS
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const vscodeRoot = path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code");
    if (fs.existsSync(vscodeRoot)) {
      const candidates: string[] = [
        path.join(
          vscodeRoot,
          "resources",
          "app",
          "node_modules.asar.unpacked",
          "@vscode",
          "ripgrep",
          "bin",
          "rg.exe",
        ),
        path.join(
          vscodeRoot,
          "resources",
          "app",
          "node_modules.asar.unpacked",
          "@vscode",
          "ripgrep-universal",
          "bin",
          "win32-x64",
          "rg.exe",
        ),
      ];
      // VS Code versioned subdirs (e.g. b0a88f1ae0/resources/app/...)
      try {
        for (const ent of fs.readdirSync(vscodeRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          candidates.push(
            path.join(
              vscodeRoot,
              ent.name,
              "resources",
              "app",
              "node_modules.asar.unpacked",
              "@vscode",
              "ripgrep-universal",
              "bin",
              "win32-x64",
              "rg.exe",
            ),
            path.join(
              vscodeRoot,
              ent.name,
              "resources",
              "app",
              "node_modules.asar.unpacked",
              "@vscode",
              "ripgrep",
              "bin",
              "rg.exe",
            ),
          );
        }
      } catch {
        // Ignore
      }
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          cachedRgBin = c;
          return c;
        }
      }
    }
  }

  // 2) Check PATH
  const pathEnv = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const binName = process.platform === "win32" ? "rg.exe" : "rg";
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    const full = path.join(dir, binName);
    if (fs.existsSync(full)) {
      cachedRgBin = full;
      return full;
    }
  }

  cachedRgBin = null;
  return null;
}

function runSubprocessCapture(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 12_000,
  maxStdoutBytes = 256 * 1024,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: sanitizeChildEnv(),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      resolve({ code: -1, stdout, stderr: "timeout" });
    }, timeoutMs);

    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < maxStdoutBytes) stdout += d;
    });
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < 32 * 1024) stderr += d;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function streamMatchedFilesWithRg(
  rgBin: string,
  args: string[],
  cwd: string,
  matcher: (relPath: string) => boolean,
  limit: number,
  timeoutMs = 10_000,
): Promise<string[]> {
  return new Promise((resolve) => {
    const child = spawn(rgBin, args, {
      cwd,
      env: sanitizeChildEnv(),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const matched: string[] = [];
    let remainder = "";
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(matched);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish();
    }, timeoutMs);

    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      const combined = remainder + chunk;
      const lines = combined.split(/\r?\n/);
      remainder = lines.pop() ?? "";
      for (const raw of lines) {
        const clean = raw.trim().replace(/\\/g, "/");
        if (!clean) continue;
        if (matcher(clean)) {
          matched.push(clean);
          if (matched.length >= limit) {
            killProcessTree(child);
            finish();
            return;
          }
        }
      }
    });

    child.on("error", () => finish());
    child.on("close", () => {
      if (!settled && remainder.trim()) {
        const clean = remainder.trim().replace(/\\/g, "/");
        if (clean && matched.length < limit && matcher(clean)) {
          matched.push(clean);
        }
      }
      finish();
    });
  });
}

const RG_EXCLUDE_GLOBS = [
  "!.git/**",
  "!.svn/**",
  "!.hg/**",
  "!.aws/**",
  "!.ssh/**",
  "!.kube/**",
  "!.gnupg/**",
  "!.vscode/**",
  "!.idea/**",
  "!node_modules/**",
  "!dist/**",
  "!build/**",
  "!out/**",
  "!target/**",
  "!vendor/**",
  "!Intermediate/**",
  "!Binaries/**",
  "!Saved/**",
  "!DerivedDataCache/**",
  "!.vs/**",
  "!.venv/**",
  "!venv/**",
  "!__pycache__/**",
  "!data/**",
  "!.env",
  "!.env.*",
  "!*.env",
  "!.npmrc",
  "!.pypirc",
  "!.netrc",
  "!.htpasswd",
  "!.pgpass",
  "!*.pem",
  "!*.key",
  "!*.p12",
  "!*.pfx",
  "!*.ppk",
  "!*.ovpn",
  "!*.gpg",
  "!*.tfstate*",
  "!*.tfvars*",
  "!*.db",
  "!*.sqlite*",
  "!*secret*.json",
  "!*credential*.json",
  "!package-lock.json",
  "!pnpm-lock.yaml",
  "!yarn.lock",
];

function sanitizeUserFileGlob(rawGlob?: string): string | null {
  const g = (rawGlob ?? "").trim();
  if (!g) return null;
  if (g.startsWith("!") || g.includes("..") || /[\r\n\0]/.test(g)) return null;
  if (!/^[A-Za-z0-9_*?./{}\[\]-]{1,80}$/.test(g)) return null;
  return g;
}

const INDEXABLE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".java",
  ".kt",
  ".rs",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".sql",
  ".sh",
  ".ps1",
  ".bat",
  ".cmd",
  ".md",
  ".mdx",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".html",
  ".css",
  ".scss",
  ".vue",
  ".svelte",
  ".proto",
  ".graphql",
]);

const INDEXABLE_BASENAMES = new Set(["dockerfile", "makefile", "justfile", "rakefile"]);
const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
]);

const MAX_FILE_SIZE_BYTES = 256 * 1024;
const MAX_FILES_PER_PROJECT = 2500;

const HEADING_EXTRACTION_EXTS = new Set([
  ".md",
  ".mdx",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".go",
  ".py",
  ".java",
  ".kt",
  ".cs",
  ".rs",
]);

export function isSensitiveOrIgnoredFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (LOCKFILES.has(lower)) return true;
  if (isSensitiveFileName(lower)) return true;
  if (/\.(crt|cer|der|db|sqlite|sqlite3|db-wal|db-shm)$/.test(lower)) {
    return true;
  }
  if (/(^|[._-])(secret|secrets|credential|credentials|password|token)s?([._-]|$)/.test(lower)) {
    // Allow source code modules like auth.ts / schemas.ts, block obvious secret data files
    if (/\.(json|ya?ml|toml|txt|ini|cfg|conf|properties|env)$/.test(lower)) return true;
  }
  return false;
}

function isIndexableFile(fileName: string): boolean {
  if (isSensitiveOrIgnoredFile(fileName)) return false;
  const lower = fileName.toLowerCase();
  if (INDEXABLE_BASENAMES.has(lower)) return true;
  const ext = path.extname(lower);
  return INDEXABLE_EXTS.has(ext);
}

/**
 * Extract only lightweight symbol / heading names (NEVER raw code snippets).
 */
export function extractFileHeadings(content: string, ext: string): string[] {
  const found = new Set<string>();
  const lowerExt = ext.toLowerCase();
  const lines = content.split(/\r?\n/, 400);

  if (lowerExt === ".md" || lowerExt === ".mdx") {
    for (const line of lines) {
      const m = line.match(/^#{1,3}\s+(.+)$/);
      if (m?.[1]) {
        const clean = m[1].replace(/[`*_[\]()]/g, "").trim();
        if (clean.length >= 2 && clean.length <= 60) found.add(clean);
      }
      if (found.size >= 12) break;
    }
    return Array.from(found);
  }

  for (const line of lines) {
    if (found.size >= 16) break;
    if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(lowerExt)) {
      const m = line.match(
        /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|const)\s+([A-Za-z_][A-Za-z0-9_]{2,})/,
      );
      if (m?.[1]) found.add(m[1]);
    } else if (lowerExt === ".go") {
      const m =
        line.match(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/) ??
        line.match(/^\s*type\s+([A-Za-z_][A-Za-z0-9_]{2,})\s+(?:struct|interface)\b/);
      if (m?.[1]) found.add(m[1]);
    } else if (lowerExt === ".py") {
      const m = line.match(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]{2,})/);
      if (m?.[1] && !m[1].startsWith("__")) found.add(m[1]);
    } else if ([".java", ".kt", ".cs"].includes(lowerExt)) {
      const m = line.match(
        /^\s*(?:public|internal|protected|private)?\s*(?:abstract|final|static|data|sealed)?\s*(?:class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]{2,})/,
      );
      if (m?.[1]) found.add(m[1]);
    } else if (lowerExt === ".rs") {
      const m = line.match(
        /^\s*(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]{2,})/,
      );
      if (m?.[1]) found.add(m[1]);
    }
  }

  return Array.from(found);
}

export interface ProjectAgentsGuide {
  fileName: string;
  content: string;
  truncated: boolean;
}

const AGENTS_GUIDE_CANDIDATES = ["AGENTS.md", "agents.md"] as const;

/**
 * Safely read a configured project's root `AGENTS.md` (preventing symlink escapes and redacting secrets).
 */
export function readProjectAgentsGuide(
  rootPath: string,
  maxChars = 3000,
): ProjectAgentsGuide | null {
  const cleanRoot = rootPath.trim();
  if (!cleanRoot) return null;
  const boundedMax = Math.max(400, Math.min(Math.floor(maxChars) || 3000, 16_000));

  for (const fileName of AGENTS_GUIDE_CANDIDATES) {
    const candidate = path.join(cleanRoot, fileName);
    if (!fs.existsSync(candidate)) continue;

    const check = resolveSafePathInsideRoot(cleanRoot, candidate);
    if (!check.ok) continue;

    try {
      const stat = fs.statSync(check.realTarget);
      if (!stat.isFile() || stat.size <= 0 || stat.size > 512 * 1024) continue;
      const rawBuf = fs.readFileSync(check.realTarget);
      if (rawBuf.subarray(0, 8192).includes(0)) continue;

      const text = redactSecrets(rawBuf.toString("utf-8")).trim();
      if (!text) continue;

      const truncated = text.length > boundedMax;
      const content = truncated
        ? `${text.slice(0, boundedMax).trimEnd()}\n...(AGENTS.md 过长已截断)...`
        : text;
      return { fileName, content, truncated };
    } catch {
      continue;
    }
  }
  return null;
}

function readGitBranch(rootPath: string): string {
  try {
    const headPath = path.join(rootPath, ".git", "HEAD");
    if (fs.existsSync(headPath) && fs.statSync(headPath).isFile()) {
      const content = fs.readFileSync(headPath, "utf-8").trim();
      const refMatch = content.match(/^ref:\s+refs\/heads\/(.+)$/);
      return refMatch ? refMatch[1].trim() : content.slice(0, 12);
    }
  } catch {
    // Fall through to SVN detection
  }
  try {
    if (fs.existsSync(path.join(rootPath, ".svn"))) {
      return "svn";
    }
  } catch {
    // Ignore
  }
  return "";
}

function readReadmeSummary(rootPath: string): string {
  const candidates = ["README.md", "readme.md", "README.zh-CN.md", "README.txt"];
  for (const name of candidates) {
    const full = path.join(rootPath, name);
    if (!fs.existsSync(full)) continue;
    try {
      const text = fs.readFileSync(full, "utf-8").slice(0, 4000);
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (l) =>
            l &&
            !l.startsWith("<") &&
            !l.startsWith("![") &&
            !l.startsWith("[![") &&
            !l.startsWith("---") &&
            !l.startsWith("```"),
        );
      const useful = lines
        .map((l) => l.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim())
        .filter((l) => l.length >= 6)
        .slice(0, 2)
        .join(" · ");
      if (useful) return useful.slice(0, 180);
    } catch {
      // Ignore read errors
    }
  }
  return "";
}

export function inspectProjectRoot(rootPath: string): {
  rootPath: string;
  name: string;
  description: string;
  techStack: string[];
  gitBranch: string;
} {
  const resolved = path.resolve(rootPath.trim());
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`本地目录不存在或不是文件夹：${resolved}`);
  }

  let name = path.basename(resolved);
  let description = "";
  const stack = new Set<string>();

  const pkgPath = path.join(resolved, "package.json");
  if (fs.existsSync(pkgPath)) {
    stack.add("Node.js");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
        name?: string;
        description?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (pkg.name?.trim()) name = pkg.name.trim();
      if (pkg.description?.trim()) description = pkg.description.trim();
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if ("typescript" in allDeps) stack.add("TypeScript");
      if ("react" in allDeps) stack.add("React");
      if ("vue" in allDeps) stack.add("Vue");
      if ("next" in allDeps) stack.add("Next.js");
      if ("hono" in allDeps) stack.add("Hono");
      if ("express" in allDeps) stack.add("Express");
    } catch {
      // Ignore malformed package.json
    }
  }
  if (fs.existsSync(path.join(resolved, "go.mod"))) {
    stack.add("Go");
  }
  if (fs.existsSync(path.join(resolved, "pom.xml")) || fs.existsSync(path.join(resolved, "build.gradle"))) {
    stack.add("Java");
  }
  if (
    fs.existsSync(path.join(resolved, "pyproject.toml")) ||
    fs.existsSync(path.join(resolved, "requirements.txt"))
  ) {
    stack.add("Python");
  }
  if (fs.existsSync(path.join(resolved, "Cargo.toml"))) {
    stack.add("Rust");
  }
  if (fs.existsSync(path.join(resolved, "Dockerfile"))) {
    stack.add("Docker");
  }

  if (!description) {
    description = readReadmeSummary(resolved);
  }

  return {
    rootPath: resolved,
    name,
    description,
    techStack: Array.from(stack),
    gitBranch: readGitBranch(resolved),
  };
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readGitBranchAsync(rootPath: string): Promise<string> {
  try {
    const headPath = path.join(rootPath, ".git", "HEAD");
    const st = await fs.promises.stat(headPath);
    if (st.isFile()) {
      const content = (await fs.promises.readFile(headPath, "utf-8")).trim();
      const refMatch = content.match(/^ref:\s+refs\/heads\/(.+)$/);
      return refMatch ? refMatch[1].trim() : content.slice(0, 12);
    }
  } catch {
    // Fall through to SVN detection
  }
  if (await pathExistsAsync(path.join(rootPath, ".svn"))) {
    return "svn";
  }
  return "";
}

async function readReadmeSummaryAsync(rootPath: string): Promise<string> {
  const candidates = ["README.md", "readme.md", "README.zh-CN.md", "README.txt"];
  for (const name of candidates) {
    const full = path.join(rootPath, name);
    try {
      const text = (await fs.promises.readFile(full, "utf-8")).slice(0, 4000);
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (l) =>
            l &&
            !l.startsWith("<") &&
            !l.startsWith("![") &&
            !l.startsWith("[![") &&
            !l.startsWith("---") &&
            !l.startsWith("```"),
        );
      const useful = lines
        .map((l) => l.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim())
        .filter((l) => l.length >= 6)
        .slice(0, 2)
        .join(" · ");
      if (useful) return useful.slice(0, 180);
    } catch {
      // Missing or unreadable README candidate
    }
  }
  return "";
}

export async function inspectProjectRootAsync(rootPath: string): Promise<{
  rootPath: string;
  name: string;
  description: string;
  techStack: string[];
  gitBranch: string;
}> {
  const resolved = path.resolve(rootPath.trim());
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.stat(resolved);
  } catch {
    throw new Error(`本地目录不存在或不是文件夹：${resolved}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`本地目录不存在或不是文件夹：${resolved}`);
  }

  let name = path.basename(resolved);
  let description = "";
  const stack = new Set<string>();

  const pkgPath = path.join(resolved, "package.json");
  if (await pathExistsAsync(pkgPath)) {
    stack.add("Node.js");
    try {
      const pkg = JSON.parse(await fs.promises.readFile(pkgPath, "utf-8")) as {
        name?: string;
        description?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (pkg.name?.trim()) name = pkg.name.trim();
      if (pkg.description?.trim()) description = pkg.description.trim();
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if ("typescript" in allDeps) stack.add("TypeScript");
      if ("react" in allDeps) stack.add("React");
      if ("vue" in allDeps) stack.add("Vue");
      if ("next" in allDeps) stack.add("Next.js");
      if ("hono" in allDeps) stack.add("Hono");
      if ("express" in allDeps) stack.add("Express");
    } catch {
      // Ignore malformed package.json
    }
  }

  const [hasGo, hasPom, hasGradle, hasPyProject, hasReq, hasCargo, hasDocker] = await Promise.all([
    pathExistsAsync(path.join(resolved, "go.mod")),
    pathExistsAsync(path.join(resolved, "pom.xml")),
    pathExistsAsync(path.join(resolved, "build.gradle")),
    pathExistsAsync(path.join(resolved, "pyproject.toml")),
    pathExistsAsync(path.join(resolved, "requirements.txt")),
    pathExistsAsync(path.join(resolved, "Cargo.toml")),
    pathExistsAsync(path.join(resolved, "Dockerfile")),
  ]);
  if (hasGo) stack.add("Go");
  if (hasPom || hasGradle) stack.add("Java");
  if (hasPyProject || hasReq) stack.add("Python");
  if (hasCargo) stack.add("Rust");
  if (hasDocker) stack.add("Docker");

  const [readmeDesc, gitBranch] = await Promise.all([
    description ? Promise.resolve(description) : readReadmeSummaryAsync(resolved),
    readGitBranchAsync(resolved),
  ]);

  return {
    rootPath: resolved,
    name,
    description: readmeDesc,
    techStack: Array.from(stack),
    gitBranch,
  };
}

/**
 * Non-blocking asynchronous repository walker that processes files in small
 * concurrent batches and yields to the Node event loop between batches so
 * SSE heartbeats and 3s Feishu card callbacks are never stalled by large repos.
 */
async function walkProjectFilesAsync(
  rootPath: string,
  existingByRel?: Map<string, { sizeBytes: number; mtimeMs: number; headings: string[] }>,
): Promise<
  Array<{
    relPath: string;
    ext: string;
    headings: string[];
    sizeBytes: number;
    mtimeMs: number;
  }>
> {
  const results: Array<{
    relPath: string;
    ext: string;
    headings: string[];
    sizeBytes: number;
    mtimeMs: number;
  }> = [];

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootPath, depth: 0 }];
  const BATCH_SIZE = 16;
  let dirsProcessed = 0;

  while (stack.length > 0 && results.length < MAX_FILES_PER_PROJECT) {
    const current = stack.pop()!;
    if (current.depth > 8) continue;

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const fileEntries: Array<{ full: string; name: string }> = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(current.dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        stack.push({ dir: full, depth: current.depth + 1 });
        continue;
      }
      if (ent.isFile() && isIndexableFile(ent.name)) {
        fileEntries.push({ full, name: ent.name });
      }
    }

    for (let i = 0; i < fileEntries.length && results.length < MAX_FILES_PER_PROJECT; i += BATCH_SIZE) {
      const remaining = MAX_FILES_PER_PROJECT - results.length;
      const slice = fileEntries.slice(i, i + Math.min(BATCH_SIZE, remaining));
      const batch = await Promise.all(
        slice.map(async ({ full, name }) => {
          let stat: fs.Stats;
          try {
            stat = await fs.promises.stat(full);
          } catch {
            return null;
          }
          if (stat.size > MAX_FILE_SIZE_BYTES) return null;

          const relPath = path.relative(rootPath, full).replace(/\\/g, "/");
          const ext = path.extname(name).toLowerCase();
          const mtimeMs = Math.floor(stat.mtimeMs);
          const cached = existingByRel?.get(relPath);
          let headings: string[] = [];
          if (cached && cached.sizeBytes === stat.size && cached.mtimeMs === mtimeMs) {
            headings = cached.headings;
          } else if (HEADING_EXTRACTION_EXTS.has(ext) && stat.size > 0 && stat.size <= 128 * 1024) {
            try {
              const content = await fs.promises.readFile(full, "utf-8");
              headings = extractFileHeadings(content, ext);
            } catch {
              headings = [];
            }
          }

          return {
            relPath,
            ext,
            headings,
            sizeBytes: stat.size,
            mtimeMs,
          };
        }),
      );

      for (const item of batch) {
        if (item && results.length < MAX_FILES_PER_PROJECT) {
          results.push(item);
        }
      }

      await yieldToEventLoop();
    }

    dirsProcessed += 1;
    if (dirsProcessed % 8 === 0) {
      await yieldToEventLoop();
    }
  }

  return results;
}

function walkProjectFiles(
  rootPath: string,
  existingByRel?: Map<string, { sizeBytes: number; mtimeMs: number; headings: string[] }>,
): Array<{
  relPath: string;
  ext: string;
  headings: string[];
  sizeBytes: number;
  mtimeMs: number;
}> {
  const results: Array<{
    relPath: string;
    ext: string;
    headings: string[];
    sizeBytes: number;
    mtimeMs: number;
  }> = [];

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootPath, depth: 0 }];
  while (stack.length > 0 && results.length < MAX_FILES_PER_PROJECT) {
    const current = stack.pop()!;
    if (current.depth > 8) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (results.length >= MAX_FILES_PER_PROJECT) break;
      if (ent.isSymbolicLink()) continue;

      const full = path.join(current.dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        stack.push({ dir: full, depth: current.depth + 1 });
        continue;
      }

      if (!ent.isFile() || !isIndexableFile(ent.name)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_SIZE_BYTES) continue;

      const relPath = path.relative(rootPath, full).replace(/\\/g, "/");
      const ext = path.extname(ent.name).toLowerCase();
      const mtimeMs = Math.floor(stat.mtimeMs);
      const cached = existingByRel?.get(relPath);
      let headings: string[] = [];
      if (cached && cached.sizeBytes === stat.size && cached.mtimeMs === mtimeMs) {
        headings = cached.headings;
      } else if (HEADING_EXTRACTION_EXTS.has(ext) && stat.size > 0 && stat.size <= 128 * 1024) {
        try {
          const content = fs.readFileSync(full, "utf-8");
          headings = extractFileHeadings(content, ext);
        } catch {
          headings = [];
        }
      }

      results.push({
        relPath,
        ext,
        headings,
        sizeBytes: stat.size,
        mtimeMs,
      });
    }
  }

  return results;
}

function extractMessageTokens(text: string): { codeTokens: string[]; generalTokens: string[] } {
  const codeTokens = new Set<string>();
  const generalTokens = new Set<string>();

  // Filenames with extensions (e.g. feishuCopilot.ts, deploy.ps1)
  for (const m of text.match(/[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|go|py|java|kt|rs|md|json|yaml|yml|ps1|sh|sql|vue|css|html)/gi) ?? []) {
    codeTokens.add(m.toLowerCase());
    codeTokens.add(path.basename(m, path.extname(m)).toLowerCase());
  }

  // Identifiers / API paths / camelCase / snake_case (3+ chars)
  const GENERIC_EN_STOP = new Set([
    "the",
    "and",
    "for",
    "with",
    "http",
    "https",
    "true",
    "false",
    "null",
    "api",
    "app",
    "web",
    "url",
    "doc",
    "docs",
    "log",
    "key",
    "err",
    "msg",
    "run",
    "get",
    "set",
    "new",
    "add",
    "use",
    "try",
    "test",
    "code",
    "data",
    "type",
    "info",
    "list",
    "item",
    "user",
    "chat",
    "file",
    "path",
    "time",
    "name",
    "main",
    "index",
    "util",
    "utils",
  ]);
  for (const m of text.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? []) {
    const lower = m.toLowerCase();
    if (GENERIC_EN_STOP.has(lower)) {
      continue;
    }
    codeTokens.add(lower);
    generalTokens.add(lower);
  }

  // Chinese 2-6 char phrases
  const cleanZh = text.replace(/[^\u4e00-\u9fff]+/g, " ").trim();
  for (const seg of cleanZh.split(/\s+/).filter(Boolean)) {
    if (seg.length >= 2 && seg.length <= 6) {
      generalTokens.add(seg);
    } else if (seg.length > 6) {
      for (let i = 0; i <= seg.length - 2 && generalTokens.size < 16; i += 2) {
        generalTokens.add(seg.slice(i, i + 2));
      }
    }
  }

  return {
    codeTokens: Array.from(codeTokens).slice(0, 14),
    generalTokens: Array.from(generalTokens).slice(0, 16),
  };
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  return resolveSafePathInsideRoot(rootPath, candidatePath, { allowSensitive: true }).ok;
}

export class LocalProjectIndex {
  constructor(
    private readonly storage: Storage,
    private readonly bus: EventBus,
    private readonly rulesEnabled: () => boolean = () => true,
  ) {}

  // Each lookup gets its own candidates. A directory preference must never change the
  // registered root, leak to another question or extend the project's access boundary.
  candidatesForMessage(message: string, useRules = true): LocalProjectRecord[] {
    const projects = this.storage.listLocalProjects();
    const matches = useRules && this.rulesEnabled()
      ? matchProjectRules(projects, this.storage.activeProjectRules(), message)
      : undefined;
    return projects.filter(p => p.enabled).map(p => {
      const lookupRule = matches?.get(p.id);
      return lookupRule ? { ...p, lookupRule } : p;
    });
  }

  addAndIndexProject(input: {
    rootPath: string;
    name?: string;
    description?: string;
    aliases?: string[];
    boundChats?: string[];
  }): LocalProjectRecord {
    const meta = inspectProjectRoot(input.rootPath);
    const splitAliases = input.aliases ? splitDescriptiveAliases(input.aliases) : undefined;
    const record = this.storage.upsertLocalProject({
      name: input.name?.trim() || meta.name,
      rootPath: meta.rootPath,
      description: input.description !== undefined ? input.description : meta.description,
      techStack: meta.techStack,
      gitBranch: meta.gitBranch,
      aliases: splitAliases,
      boundChats: input.boundChats,
    });
    return this.reindexProject(record.id);
  }

  async addAndIndexProjectAsync(input: {
    rootPath: string;
    name?: string;
    description?: string;
    aliases?: string[];
    boundChats?: string[];
  }): Promise<LocalProjectRecord> {
    const meta = await inspectProjectRootAsync(input.rootPath);
    const splitAliases = input.aliases ? splitDescriptiveAliases(input.aliases) : undefined;
    const record = this.storage.upsertLocalProject({
      name: input.name?.trim() || meta.name,
      rootPath: meta.rootPath,
      description: input.description !== undefined ? input.description : meta.description,
      techStack: meta.techStack,
      gitBranch: meta.gitBranch,
      aliases: splitAliases,
      boundChats: input.boundChats,
    });
    return this.reindexProjectAsync(record.id);
  }

  normalizeAllProjectAliases(): Array<{ id: number; name: string; before: string[]; after: string[] }> {
    const projects = this.storage.listLocalProjects();
    const changes: Array<{ id: number; name: string; before: string[]; after: string[] }> = [];
    for (const p of projects) {
      if (p.aliases.length === 0) continue;
      const next = splitDescriptiveAliases(p.aliases);
      const same =
        next.length === p.aliases.length && next.every((v, i) => v === p.aliases[i]);
      if (!same && next.length > 0) {
        this.storage.updateLocalProject(p.id, { aliases: next });
        changes.push({ id: p.id, name: p.name, before: p.aliases, after: next });
      }
    }
    return changes;
  }

  reindexProject(projectId: number): LocalProjectRecord {
    const project = this.storage.getLocalProject(projectId);
    if (!project) {
      throw new Error(`本地工程 #${projectId} 不存在`);
    }
    const meta = inspectProjectRoot(project.rootPath);
    const existingRows = this.storage.listProjectFiles(project.id);
    const existingByRel = new Map(
      existingRows.map((row) => [
        row.relPath,
        { sizeBytes: row.sizeBytes, mtimeMs: row.mtimeMs, headings: row.headings },
      ]),
    );
    const files = walkProjectFiles(project.rootPath, existingByRel);
    this.storage.replaceProjectFiles(project.id, files);
    const updated = this.storage.updateLocalProject(project.id, {
      techStack: meta.techStack,
      gitBranch: meta.gitBranch,
      description: project.description || meta.description,
      fileCount: files.length,
      lastIndexedAt: new Date().toISOString(),
    })!;
    this.bus.emit({
      type: "memory",
      data: { event: "project_indexed", projectId: updated.id, fileCount: files.length },
    });
    return updated;
  }

  async reindexProjectAsync(projectId: number): Promise<LocalProjectRecord> {
    const project = this.storage.getLocalProject(projectId);
    if (!project) {
      throw new Error(`本地工程 #${projectId} 不存在`);
    }
    const meta = await inspectProjectRootAsync(project.rootPath);
    const existingRows = this.storage.listProjectFiles(project.id);
    const existingByRel = new Map(
      existingRows.map((row) => [
        row.relPath,
        { sizeBytes: row.sizeBytes, mtimeMs: row.mtimeMs, headings: row.headings },
      ]),
    );
    const files = await walkProjectFilesAsync(project.rootPath, existingByRel);
    this.storage.replaceProjectFiles(project.id, files);
    const updated = this.storage.updateLocalProject(project.id, {
      techStack: meta.techStack,
      gitBranch: meta.gitBranch,
      description: project.description || meta.description,
      fileCount: files.length,
      lastIndexedAt: new Date().toISOString(),
    })!;
    this.bus.emit({
      type: "memory",
      data: { event: "project_indexed", projectId: updated.id, fileCount: files.length },
    });
    return updated;
  }

  discoverProjectsInParentDir(parentDir: string): Array<{
    name: string;
    rootPath: string;
    techStack: string[];
    gitBranch: string;
    alreadyRegistered: boolean;
  }> {
    const resolved = path.resolve(parentDir.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`扫描目录不存在：${resolved}`);
    }

    const existingRoots = new Set(
      this.storage.listLocalProjects().map((p) => path.resolve(p.rootPath).toLowerCase()),
    );
    const markers = [".git", "package.json", "go.mod", "pom.xml", "pyproject.toml", "Cargo.toml"];
    const found: Array<{
      name: string;
      rootPath: string;
      techStack: string[];
      gitBranch: string;
      alreadyRegistered: boolean;
    }> = [];

    const checkDir = (dir: string, depth: number) => {
      if (found.length >= 40) return;
      const hasMarker = markers.some((m) => fs.existsSync(path.join(dir, m)));
      if (hasMarker && dir !== resolved) {
        try {
          const meta = inspectProjectRoot(dir);
          found.push({
            name: meta.name,
            rootPath: meta.rootPath,
            techStack: meta.techStack,
            gitBranch: meta.gitBranch,
            alreadyRegistered: existingRoots.has(meta.rootPath.toLowerCase()),
          });
        } catch {
          // Ignore unreadable dirs
        }
        return;
      }
      if (depth >= 2) return;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        checkDir(path.join(dir, ent.name), depth + 1);
      }
    };

    checkDir(resolved, 0);
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }

  async discoverProjectsInParentDirAsync(parentDir: string): Promise<
    Array<{
      name: string;
      rootPath: string;
      techStack: string[];
      gitBranch: string;
      alreadyRegistered: boolean;
    }>
  > {
    const resolved = path.resolve(parentDir.trim());
    let rootStat: fs.Stats;
    try {
      rootStat = await fs.promises.stat(resolved);
    } catch {
      throw new Error(`扫描目录不存在：${resolved}`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`扫描目录不存在：${resolved}`);
    }

    const existingRoots = new Set(
      this.storage.listLocalProjects().map((p) => path.resolve(p.rootPath).toLowerCase()),
    );
    const markers = [".git", "package.json", "go.mod", "pom.xml", "pyproject.toml", "Cargo.toml"];
    const found: Array<{
      name: string;
      rootPath: string;
      techStack: string[];
      gitBranch: string;
      alreadyRegistered: boolean;
    }> = [];

    const checkDir = async (dir: string, depth: number): Promise<void> => {
      if (found.length >= 40) return;
      const markerHits = await Promise.all(
        markers.map((m) => pathExistsAsync(path.join(dir, m))),
      );
      if (markerHits.some(Boolean) && dir !== resolved) {
        try {
          const meta = await inspectProjectRootAsync(dir);
          found.push({
            name: meta.name,
            rootPath: meta.rootPath,
            techStack: meta.techStack,
            gitBranch: meta.gitBranch,
            alreadyRegistered: existingRoots.has(meta.rootPath.toLowerCase()),
          });
        } catch {
          // Ignore unreadable dirs
        }
        return;
      }
      if (depth >= 2) return;

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (found.length >= 40) break;
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        await checkDir(path.join(dir, ent.name), depth + 1);
      }
      await yieldToEventLoop();
    };

    await checkDir(resolved, 0);
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Match registered local projects and likely relevant files for an incoming Feishu message.
   * Uses IDF-weighted alias/name sub-term scoring so shared product prefixes (e.g. a shared game name)
   * never drown out discriminative module terms (e.g. "DS", "UE", "客户端", "服务器").
   */
  matchProjectsForMessage(input: {
    chatName?: string;
    senderName?: string;
    messageText: string;
    excludeFileNames?: string[];
    profileSuggestedProjects?: string[];
    profileTopics?: string[];
    useRules?: boolean;
    ruleText?: string;
    limit?: number;
  }): ProjectMatchHit[] {
    const chatL = (input.chatName ?? "").trim().toLowerCase();
    const senderL = (input.senderName ?? "").trim().toLowerCase();
    let msgText = input.messageText ?? "";
    if (input.excludeFileNames && input.excludeFileNames.length > 0) {
      for (const fname of input.excludeFileNames) {
        const clean = fname.trim();
        if (!clean) continue;
        msgText = msgText.split(clean).join(" ");
        const stem = path.basename(clean, path.extname(clean));
        if (stem && stem.length >= 3) {
          msgText = msgText.split(stem).join(" ");
        }
      }
    }
    const projects = this.candidatesForMessage(input.ruleText ?? msgText, input.useRules);
    if (!projects.length) return [];
    const combinedL = `${chatL} ${senderL} ${msgText}`.toLowerCase();
    const msgLower = msgText.toLowerCase();
    const { codeTokens, generalTokens } = extractMessageTokens(msgText);

    const suggestedProjectSet = new Set(
      (input.profileSuggestedProjects ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
    );
    // Check whether the message actually relates to the profile's known domain topics/jargon
    // so casual chatter ("中午吃啥？") with a coworker doesn't trigger false repo lookups
    const profileTopicTerms = (input.profileTopics ?? [])
      .flatMap((t) =>
        t
          .split(/[=：:,，、/\s()（）]+/)
          .map((seg) => seg.trim().toLowerCase())
          .filter((seg) => seg.length >= 2),
      );
    const hitsProfileDomain = profileTopicTerms.some((term) => {
      if (/^[a-z0-9]{2,4}$/i.test(term)) {
        return new RegExp(`(?:^|[^a-z0-9_])${term}(?:$|[^a-z0-9_])`, "i").test(msgText);
      }
      return msgLower.includes(term);
    });

    const matchesShortSafeToken = (haystack: string, rawHaystack: string, tok: string): boolean => {
      if (tok.length <= 4 && /^[a-z0-9]+$/i.test(tok)) {
        // Split path/CamelCase identifier into word segments so "sso" never matches "processor" or "SSocial"
        const segments = rawHaystack
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(Boolean);
        return segments.includes(tok);
      }
      return haystack.includes(tok);
    };

    // Precompute expanded terms & document frequency (IDF weighting across projects)
    const projectTermMap = new Map<number, string[]>();
    const docFreq = new Map<string, number>();

    for (const p of projects) {
      const terms = new Set<string>();
      const nameL = p.name.toLowerCase();
      if (nameL.length >= 2) terms.add(nameL);
      for (const part of nameL.split(/[-_.\s/]+/)) {
        if (part.length >= 2 && !["st", "app", "src", "dev", "my"].includes(part)) {
          terms.add(part);
        }
      }
      for (const a of [...p.aliases, ...splitDescriptiveAliases(p.aliases)]) {
        const aL = a.trim().toLowerCase();
        if (aL.length >= 2) terms.add(aL);
      }
      const list = Array.from(terms);
      projectTermMap.set(p.id, list);
      for (const t of list) {
        docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
      }
    }

    const hits: ProjectMatchHit[] = [];

    for (const project of projects) {
      let score = 0;
      const reasons: string[] = [];

      // 1) Explicit Feishu chat/contact binding
      for (const bc of project.boundChats) {
        const bcL = bc.toLowerCase();
        if (!bcL) continue;
        if ((chatL && chatL.includes(bcL)) || (senderL && senderL.includes(bcL))) {
          score += 25;
          reasons.push(`绑定会话「${bc}」`);
          break;
        }
      }

      // 2) IDF-weighted project name & expanded alias matches
      const terms = projectTermMap.get(project.id) ?? [];
      const matchedTerms: string[] = [];
      for (const term of terms) {
        // Avoid matching short 2-char ASCII terms inside unrelated English words (e.g. "ds" inside "adds")
        const isShortAscii = /^[a-z0-9]{2,3}$/.test(term);
        const matched = isShortAscii
          ? new RegExp(`(?:^|[^a-z0-9])${term}(?:$|[^a-z0-9])`, "i").test(combinedL)
          : combinedL.includes(term);
        if (!matched) continue;

        const df = docFreq.get(term) ?? 1;
        const baseWeight = term === project.name.toLowerCase() ? 16 : 14;
        const idfWeight = Math.max(2, Math.round(baseWeight / df));
        score += idfWeight;
        if (df === 1 || matchedTerms.length < 2) {
          matchedTerms.push(term);
        }
      }
      if (matchedTerms.length > 0) {
        reasons.push(`关键词「${matchedTerms.slice(0, 2).join("/")}」`);
      }

      // 3) Indexed file path & exported symbol/heading match
      const files = this.storage.listProjectFiles(project.id);
      const fileHits: Array<{
        relPath: string;
        absPath: string;
        matchedSymbols: string[];
        fScore: number;
      }> = [];

      for (const f of files) {
        const relL = f.relPath.toLowerCase();
        const baseL = path.basename(relL);
        const stemL = path.basename(relL, f.ext.toLowerCase());
        let fScore = 0;
        const matchedSymbols: string[] = [];

        for (const tok of codeTokens) {
          if (tok.length < 3) continue;
          if (baseL === tok || stemL === tok) {
            fScore += 12;
          } else if (matchesShortSafeToken(relL, f.relPath, tok)) {
            fScore += 5;
          }
          for (const h of f.headings) {
            const hL = h.toLowerCase();
            if (hL === tok) {
              fScore += 12;
              matchedSymbols.push(h);
            } else if (matchesShortSafeToken(hL, h, tok)) {
              fScore += 6;
              matchedSymbols.push(h);
            }
          }
        }

        if (f.ext === ".md" || f.ext === ".mdx") {
          for (const zh of generalTokens) {
            if (!/[\u4e00-\u9fff]/.test(zh) || zh.length < 2) continue;
            for (const h of f.headings) {
              if (h.includes(zh)) {
                fScore += 5;
                matchedSymbols.push(h);
              }
            }
          }
        }

        if (fScore >= 6) {
          fileHits.push({
            relPath: f.relPath,
            absPath: path.join(project.rootPath, f.relPath),
            matchedSymbols: Array.from(new Set(matchedSymbols)).slice(0, 3),
            fScore,
          });
        }
      }

      const directory = project.lookupRule?.directory.toLowerCase();
      const inDirectory = (rel: string) => Number(!!directory && rel.replace(/\\/g, "/").toLowerCase().startsWith(directory + "/"));
      fileHits.sort((a, b) => inDirectory(b.relPath) - inDirectory(a.relPath) ||
        b.fScore - a.fScore || a.relPath.length - b.relPath.length);
      const topFiles = fileHits.slice(0, 3);
      if (topFiles.length > 0) {
        score += Math.min(20, topFiles.reduce((acc, f) => acc + Math.min(10, f.fScore), 0));
        if (reasons.length === 0) {
          reasons.push("命中文件/符号");
        }
      }

      // 4) Project root AGENTS.md content match (architecture, terminology, FAQ, ownership, commands)
      const agentsGuide = readProjectAgentsGuide(project.rootPath, 12_000);
      if (agentsGuide) {
        const agentsRaw = agentsGuide.content;
        const agentsLower = agentsRaw.toLowerCase();
        let agentsScore = 0;
        let codeHits = 0;
        for (const tok of codeTokens) {
          if (tok.length < 3) continue;
          const hit =
            tok.length <= 3 && /^[a-z0-9]+$/i.test(tok)
              ? new RegExp(`(?:^|[^a-z0-9_])${tok}(?:$|[^a-z0-9_])`, "i").test(agentsLower)
              : agentsLower.includes(tok);
          if (hit) {
            codeHits += 1;
            agentsScore += 6;
            if (codeHits >= 2) break;
          }
        }
        const matchedZh: string[] = [];
        for (const zh of generalTokens) {
          if (!/[\u4e00-\u9fff]/.test(zh) || zh.length < 2) continue;
          if (agentsRaw.includes(zh)) {
            matchedZh.push(zh);
            if (matchedZh.length >= 3) break;
          }
        }
        if (matchedZh.length >= 2 || matchedZh.some((z) => z.length >= 4)) {
          agentsScore += Math.min(12, matchedZh.length * 4 + (matchedZh.some((z) => z.length >= 4) ? 4 : 0));
        }
        const cappedAgentsScore = Math.min(14, agentsScore);
        if (cappedAgentsScore >= 8 || (cappedAgentsScore >= 4 && score > 0)) {
          score += cappedAgentsScore;
          if (!reasons.includes("命中 AGENTS.md")) {
            reasons.push("命中 AGENTS.md");
          }
        }
      }

      // 5) Profile-distilled project association boost (when message touches this chat's work domain or repo cues)
      if (
        suggestedProjectSet.has(project.name.toLowerCase()) &&
        (score > 0 || hitsProfileDomain || codeTokens.length > 0)
      ) {
        score += 18;
        reasons.unshift(`画像关联工程「${project.name}」`);
      }

      if (project.lookupRule) {
        score += 25;
        reasons.unshift(lookupHint(project));
      }
      if (score >= 8) {
        hits.push({
          project,
          score,
          reason: reasons.slice(0, 2).join(" + "),
          matchedFiles: topFiles.map((f) => ({
            relPath: f.relPath,
            absPath: f.absPath,
            matchedSymbols: f.matchedSymbols,
          })),
        });
      }
    }

    return hits
      .sort((a, b) => Number(!!b.project.lookupRule?.directory) - Number(!!a.project.lookupRule?.directory) ||
        Number(!!b.project.lookupRule) - Number(!!a.project.lookupRule) || b.score - a.score || b.project.id - a.project.id)
      .slice(0, Math.max(1, input.limit ?? 2));
  }

  readProjectAgentsGuide(
    project: LocalProjectRecord,
    maxChars = 3000,
  ): ProjectAgentsGuide | null {
    return readProjectAgentsGuide(project.rootPath, maxChars);
  }

  buildProjectsAgentsPromptBlock(
    projects: LocalProjectRecord[],
    opts: { totalMaxChars?: number; perProjectMaxChars?: number } = {},
  ): { promptBlock: string; projectNames: string[] } {
    const unique: LocalProjectRecord[] = [];
    const seen = new Set<number>();
    for (const p of projects) {
      if (!p || seen.has(p.id)) continue;
      seen.add(p.id);
      unique.push(p);
    }
    if (unique.length === 0) {
      return { promptBlock: "", projectNames: [] };
    }

    const totalMaxChars = Math.max(800, Math.min(opts.totalMaxChars ?? 4200, 12_000));
    const found: Array<{ project: LocalProjectRecord; guide: ProjectAgentsGuide }> = [];
    for (const p of unique) {
      const guide = readProjectAgentsGuide(p.rootPath, totalMaxChars);
      if (guide) found.push({ project: p, guide });
    }
    if (found.length === 0) {
      return { promptBlock: "", projectNames: [] };
    }

    const perProjectBudget = Math.max(
      700,
      Math.min(
        opts.perProjectMaxChars ?? (found.length === 1 ? 3600 : 2000),
        Math.floor((totalMaxChars - 200) / found.length),
      ),
    );

    const blocks: string[] = [];
    const projectNames: string[] = [];
    for (const { project, guide } of found) {
      const clipped =
        guide.content.length > perProjectBudget
          ? `${guide.content.slice(0, perProjectBudget).trimEnd()}\n...(AGENTS.md 过长已截断)...`
          : guide.content;
      blocks.push(`### ${project.name}/${guide.fileName}\n${clipped}`);
      projectNames.push(project.name);
    }

    return {
      promptBlock:
        "【关联工程 AGENTS.md 指南（回答该工程相关问题时请优先依据并严格遵循其中的架构、规范、流程、口径与约定）】\n" +
        blocks.join("\n\n"),
      projectNames,
    };
  }

  // ---- Sandboxed Read-Only Directory Exploration Primitives (for Agentic Investigation & Fast Search) ----

  getProjectDirectoryTree(project: LocalProjectRecord, maxDepth = 2, maxEntries = 55): string {
    const lines: string[] = [];
    const preferred = project.lookupRule?.directory.split("/") ?? [];
    const walk = (dir: string, depth: number, prefix: string) => {
      if (lines.length >= maxEntries || depth > maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => Number(b.name === preferred[depth]) - Number(a.name === preferred[depth]) ||
        Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (lines.length >= maxEntries) break;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
          lines.push(`${prefix}${ent.name}/`);
          if (depth < maxDepth) {
            walk(path.join(dir, ent.name), depth + 1, `${prefix}  `);
          }
        } else if (depth === 0 && isIndexableFile(ent.name)) {
          lines.push(`${prefix}${ent.name}`);
        }
      }
    };
    walk(project.rootPath, 0, "");
    return lines.join("\n") || "(空目录)";
  }

  listProjectDir(
    project: LocalProjectRecord,
    relPath = "",
    limit = 80,
  ): { relPath: string; entries: string[] } {
    const cleanRel = relPath.replace(/^[/\\]+/, "");
    const targetDir = path.resolve(project.rootPath, cleanRel);
    const check = resolveSafePathInsideRoot(project.rootPath, targetDir);
    if (!check.ok) {
      throw new Error(`安全拦截：${check.reason ?? "禁止访问工程目录之外或敏感路径"}`);
    }
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      throw new Error(`目录不存在：${cleanRel || "."}`);
    }
    const raw = fs
      .readdirSync(targetDir, { withFileTypes: true })
      .filter((e) => !e.isSymbolicLink())
      .filter((e) =>
        e.isDirectory()
          ? !IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")
          : !isSensitiveOrIgnoredFile(e.name),
      )
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

    const entries = raw.slice(0, limit).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (raw.length > limit) {
      entries.push(`... (还有 ${raw.length - limit} 项，请进入子目录或用 find_files 过滤)`);
    }
    return { relPath: cleanRel || ".", entries };
  }

  async findFilesInProject(
    project: LocalProjectRecord,
    namePattern: string,
    subPath = "",
    limit = 40,
  ): Promise<string[]> {
    if (!subPath.trim() && project.lookupRule?.directory) {
      const base = { ...project, lookupRule: undefined };
      const first = await this.findFilesInProject(base, namePattern, project.lookupRule.directory, limit);
      if (first.length >= limit) return first;
      const rest = await this.findFilesInProject(base, namePattern, "", limit);
      return [...new Set([...first, ...rest])].slice(0, limit);
    }
    const cleanSub = subPath.replace(/^[/\\]+/, "").replace(/\\/g, "/").replace(/\/+$/, "");
    const searchRoot = path.resolve(project.rootPath, cleanSub);
    const check = resolveSafePathInsideRoot(project.rootPath, searchRoot);
    if (!check.ok) {
      throw new Error(`安全拦截：${check.reason ?? "禁止访问工程目录之外的路径"}`);
    }
    if (!fs.existsSync(searchRoot)) return [];

    const needle = namePattern.trim().toLowerCase();
    const rgBin = resolveRipgrepBin();
    if (rgBin) {
      const args = ["--files", "--hidden"];
      for (const g of RG_EXCLUDE_GLOBS) args.push("--iglob", g);
      // Stream line-by-line without a premature 256KB stdout cap so 50k+ file repos stay searchable
      const matched = await streamMatchedFilesWithRg(
        rgBin,
        args,
        searchRoot,
        (rel) => {
          if (isSensitivePath(rel) || isSensitiveOrIgnoredFile(path.basename(rel))) return false;
          return !needle || rel.toLowerCase().includes(needle);
        },
        Math.max(1, limit),
        12_000,
      );
      const prefix = cleanSub ? `${cleanSub}/` : "";
      return matched.map((f) => `${prefix}${f}`);
    }

    // Fallback to indexed files
    const subPrefix = cleanSub ? `${cleanSub.toLowerCase()}/` : "";
    const files = this.storage.listProjectFiles(project.id);
    return files
      .map((f) => f.relPath)
      .filter((rel) => {
        if (subPrefix && !rel.toLowerCase().startsWith(subPrefix)) return false;
        if (isSensitivePath(rel) || isSensitiveOrIgnoredFile(path.basename(rel))) return false;
        return !needle || rel.toLowerCase().includes(needle);
      })
      .slice(0, limit);
  }

  async searchInProject(
    project: LocalProjectRecord,
    query: string,
    opts: { subPath?: string; fileGlob?: string; limit?: number } = {},
  ): Promise<ProjectCodeSearchHit[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 25, 60));
    if (!opts.subPath?.trim() && project.lookupRule?.directory) {
      const base = { ...project, lookupRule: undefined };
      const first = await this.searchInProject(base, query, { ...opts, subPath: project.lookupRule.directory });
      if (first.length >= limit) return first;
      const rest = await this.searchInProject(base, query, opts);
      const seen = new Set(first.map(h => h.relPath + ":" + h.line));
      return first.concat(rest.filter(h => !seen.has(h.relPath + ":" + h.line))).slice(0, limit);
    }
    const cleanSub = (opts.subPath ?? "").replace(/^[/\\]+/, "").replace(/\\/g, "/").replace(/\/+$/, "");
    const searchRoot = path.resolve(project.rootPath, cleanSub);
    const check = resolveSafePathInsideRoot(project.rootPath, searchRoot);
    if (!check.ok) {
      throw new Error(`安全拦截：${check.reason ?? "禁止搜索工程目录之外的路径"}`);
    }
    if (!fs.existsSync(searchRoot)) return [];

    const rgBin = resolveRipgrepBin();
    if (rgBin) {
      const args = [
        "-n",
        "--no-heading",
        "--color",
        "never",
        "--smart-case",
        "--fixed-strings",
        "--max-filesize",
        "256K",
        "--max-count",
        "3",
      ];
      // Put user fileGlob BEFORE exclusion --iglob rules so exclusions ALWAYS win
      const safeGlob = sanitizeUserFileGlob(opts.fileGlob);
      if (safeGlob) {
        args.push("--iglob", safeGlob);
      }
      for (const g of RG_EXCLUDE_GLOBS) args.push("--iglob", g);
      args.push("--", cleanQuery, ".");

      const res = await runSubprocessCapture(rgBin, args, searchRoot, 12_000);
      const hits: ProjectCodeSearchHit[] = [];
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        if (hits.length >= limit) break;
        const m = rawLine.match(/^(?:\.[\\/])?(.+?):(\d+):(.*)$/);
        if (!m) continue;
        const relFromSub = m[1].replace(/\\/g, "/");
        if (isSensitivePath(relFromSub) || isSensitiveOrIgnoredFile(path.basename(relFromSub))) {
          continue;
        }
        const relPath = cleanSub ? `${cleanSub}/${relFromSub}` : relFromSub;
        const line = Number.parseInt(m[2], 10) || 1;
        hits.push({
          projectId: project.id,
          projectName: project.name,
          rootPath: project.rootPath,
          relPath,
          absPath: path.join(project.rootPath, relPath),
          line,
          preview: redactSecrets(m[3].trim()).slice(0, 180),
          matchType: "content",
        });
      }
      return hits;
    }

    // Fallback: Node line scan on indexed files
    const terms = cleanQuery
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const primary = terms[0] ?? cleanQuery.toLowerCase();
    const subPrefix = cleanSub ? `${cleanSub.toLowerCase()}/` : "";
    const files = this.storage.listProjectFiles(project.id);
    const hits: ProjectCodeSearchHit[] = [];
    for (const f of files) {
      if (hits.length >= limit) break;
      if (subPrefix && !f.relPath.toLowerCase().startsWith(subPrefix)) continue;
      const absPath = path.join(project.rootPath, f.relPath);
      if (
        isSensitivePath(f.relPath) ||
        isSensitiveOrIgnoredFile(path.basename(absPath)) ||
        !resolveSafePathInsideRoot(project.rootPath, absPath).ok
      ) {
        continue;
      }
      try {
        const stat = fs.statSync(absPath);
        if (stat.size > MAX_FILE_SIZE_BYTES) continue;
        const rawBuf = fs.readFileSync(absPath);
        if (rawBuf.subarray(0, 8192).includes(0)) continue;
        const text = rawBuf.toString("utf-8");
        if (!text.toLowerCase().includes(primary)) continue;
        const lines = text.split(/\r?\n/);
        let perFile = 0;
        for (let i = 0; i < lines.length && perFile < 3 && hits.length < limit; i++) {
          if (lines[i].toLowerCase().includes(primary)) {
            hits.push({
              projectId: project.id,
              projectName: project.name,
              rootPath: project.rootPath,
              relPath: f.relPath,
              absPath,
              line: i + 1,
              preview: redactSecrets(lines[i].trim()).slice(0, 180),
              matchType: "content",
            });
            perFile += 1;
          }
        }
      } catch {
        continue;
      }
    }
    return hits;
  }

  readProjectFileLines(
    project: LocalProjectRecord,
    relPath: string,
    startLine = 1,
    endLine = 120,
  ): { relPath: string; totalLines: number; startLine: number; endLine: number; content: string } {
    const cleanRel = relPath.replace(/^[/\\]+/, "").replace(/\\/g, "/");
    const absPath = path.resolve(project.rootPath, cleanRel);
    const check = resolveSafePathInsideRoot(project.rootPath, absPath);
    if (!check.ok) {
      throw new Error(`安全拦截：${check.reason ?? "禁止读取工程目录之外或敏感文件"}`);
    }
    if (isSensitiveOrIgnoredFile(path.basename(absPath)) || isSensitiveOrIgnoredFile(path.basename(check.realTarget))) {
      throw new Error("安全拦截：禁止读取敏感配置文件或密钥文件");
    }
    if (!fs.existsSync(check.realTarget) || !fs.statSync(check.realTarget).isFile()) {
      throw new Error(`文件不存在：${cleanRel}`);
    }
    const stat = fs.statSync(check.realTarget);
    if (stat.size > 512 * 1024) {
      throw new Error(`文件过大（${Math.round(stat.size / 1024)}KB），请先用 search_code 定位具体行号`);
    }
    const rawBuf = fs.readFileSync(check.realTarget);
    if (rawBuf.subarray(0, 8192).includes(0)) {
      throw new Error(`跳过二进制文件：${cleanRel}`);
    }
    const lines = rawBuf.toString("utf-8").split(/\r?\n/);
    const s = Math.max(1, Math.min(Math.floor(startLine) || 1, lines.length || 1));
    const e = Math.max(s, Math.min(Math.floor(endLine) || s + 119, s + 139, lines.length));
    const numbered = lines
      .slice(s - 1, e)
      .map((l, idx) => `${s + idx}: ${redactSecrets(l).slice(0, 240)}`)
      .join("\n");
    return {
      relPath: cleanRel,
      totalLines: lines.length,
      startLine: s,
      endLine: e,
      content: numbered,
    };
  }

  /** Tracking only inspects local Git HEAD. Never fall back to a network SVN query. */
  async recentGitCommits(project: LocalProjectRecord) {
    if (!project.enabled || !fs.existsSync(path.join(project.rootPath, ".git"))) return [];
    const result = await runSubprocessCapture("git",
      ["--no-pager", "log", "-n", "100", "--no-show-signature", "--format=%H%x09%ct%x09%s"],
      project.rootPath, 8_000);
    if (result.code !== 0) return [];
    return result.stdout.split(/\r?\n/).flatMap(line => {
      const parsed = /^([a-f0-9]{40,64})\t(\d{1,11})\t(.+)$/.exec(line);
      if (!parsed || Number(parsed[2]) * 1000 > Date.now()) return [];
      return [{ hash: parsed[1], at: new Date(Number(parsed[2]) * 1000).toISOString(), subject: parsed[3] }];
    });
  }

  /**
   * Read-only version control log query supporting both Git and SVN working copies.
   * For SVN, queries `-r HEAD:1` first so remote latest commits are returned (falling back to local BASE).
   */
  async getProjectVcsLog(
    project: LocalProjectRecord,
    opts: { limit?: number; subPath?: string; author?: string; query?: string } = {},
  ): Promise<{ vcs: "git" | "svn" | "none"; output: string; summary: string }> {
    const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 8) || 8, 20));
    const cleanSub = (opts.subPath ?? "").replace(/^[/\\]+/, "").replace(/\\/g, "/");
    if (cleanSub) {
      const target = path.resolve(project.rootPath, cleanSub);
      if (!isPathInsideRoot(target, project.rootPath)) {
        throw new Error("安全拦截：禁止查询工程目录之外的提交记录");
      }
    }

    // 1) Try Git (verify actual valid git repo, not an empty/broken .git folder)
    const gitCheck = await runSubprocessCapture(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      project.rootPath,
      5_000,
    );
    if (gitCheck.code === 0 && gitCheck.stdout.trim() === "true") {
      const args = [
        "log",
        `-n`,
        String(limit),
        "--date=format:%Y-%m-%d %H:%M",
        "--pretty=format:%h | %an | %ad | %s",
      ];
      if (opts.author?.trim()) args.push(`--author=${opts.author.trim()}`);
      if (opts.query?.trim()) args.push(`--grep=${opts.query.trim()}`, "-i");
      if (cleanSub) args.push("--", cleanSub);

      const res = await runSubprocessCapture("git", args, project.rootPath, 10_000);
      if (res.code === 0) {
        const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
        return {
          vcs: "git",
          output:
            lines.length > 0
              ? `Git 提交记录（${project.name}，最新 ${lines.length} 条）：\n${lines.join("\n")}`
              : `Git 提交记录为空（未命中筛选条件）`,
          summary: `Git ${lines.length} 条提交`,
        };
      }
    }

    // 2) Try SVN working copy (queries live remote HEAD first, falls back to local BASE)
    if (fs.existsSync(path.join(project.rootPath, ".svn"))) {
      const targetPath = cleanSub ? path.join(project.rootPath, cleanSub) : project.rootPath;
      const baseArgs = ["log", "-l", String(limit), "--non-interactive"];
      if (opts.author?.trim()) baseArgs.push("--search", opts.author.trim());
      if (opts.query?.trim()) baseArgs.push("--search", opts.query.trim());

      let res = await runSubprocessCapture(
        "svn",
        [...baseArgs, "-r", "HEAD:1", targetPath],
        project.rootPath,
        12_000,
      );
      let scopeLabel = "远端最新 HEAD";
      if (res.code !== 0 || !res.stdout.trim()) {
        res = await runSubprocessCapture("svn", [...baseArgs, targetPath], project.rootPath, 10_000);
        scopeLabel = "本地工作副本 BASE";
      }
      if (res.code === 0 && res.stdout.trim()) {
        const revCount = (res.stdout.match(/^r\d+\s+\|/gm) ?? []).length;
        return {
          vcs: "svn",
          output: `SVN 提交记录（${project.name} · ${scopeLabel}，共 ${revCount} 条）：\n${res.stdout.trim().slice(0, 8000)}`,
          summary: `SVN ${revCount} 条提交（${scopeLabel}）`,
        };
      }
      return {
        vcs: "svn",
        output: `SVN 查询失败：${(res.stderr || res.stdout || "未知错误").trim().slice(0, 300)}`,
        summary: "SVN 查询失败",
      };
    }

    return {
      vcs: "none",
      output: `工程 ${project.name} 未检测到有效的 Git 或 SVN 版本控制元数据`,
      summary: "无 Git/SVN 仓库",
    };
  }

  /**
   * Read-only commit changed-files detail for a specific Git hash or SVN revision (e.g. r1033).
   */
  async getProjectVcsCommitDetail(
    project: LocalProjectRecord,
    revision: string,
  ): Promise<{ vcs: "git" | "svn" | "none"; output: string; summary: string }> {
    const rev = revision.trim();
    if (!rev || rev.startsWith("-") || !/^[A-Za-z0-9_.^~-]+$/.test(rev)) {
      throw new Error("无效的版本号格式");
    }

    const gitCheck = await runSubprocessCapture(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      project.rootPath,
      5_000,
    );
    if (gitCheck.code === 0 && gitCheck.stdout.trim() === "true") {
      const res = await runSubprocessCapture(
        "git",
        ["show", "--stat", "--date=format:%Y-%m-%d %H:%M", "--format=fuller", rev, "--"],
        project.rootPath,
        10_000,
      );
      if (res.code === 0) {
        return {
          vcs: "git",
          output: res.stdout.trim().slice(0, 6000),
          summary: `Git ${rev} 变更概览`,
        };
      }
    }

    if (fs.existsSync(path.join(project.rootPath, ".svn"))) {
      if (!/^r?\d+$/i.test(rev)) {
        throw new Error("无效的 SVN 版本号格式");
      }
      const cleanRev = rev.replace(/^r/i, "");
      const res = await runSubprocessCapture(
        "svn",
        ["log", "-v", "-r", cleanRev, "--non-interactive", project.rootPath],
        project.rootPath,
        12_000,
      );
      if (res.code === 0 && res.stdout.trim()) {
        return {
          vcs: "svn",
          output: res.stdout.trim().slice(0, 6000),
          summary: `SVN r${cleanRev} 变更详情`,
        };
      }
    }

    return {
      vcs: "none",
      output: `未能查询到版本 ${rev} 的变更详情`,
      summary: "未找到版本详情",
    };
  }

  /**
   * Read-only line-level blame (`git blame` / `svn blame`) for a specific file and line range,
   * so the investigator can pinpoint who last modified an erroring line and in which commit.
   */
  async getProjectFileBlame(
    project: LocalProjectRecord,
    relPath: string,
    startLine = 1,
    endLine?: number,
  ): Promise<{ vcs: "git" | "svn" | "none"; output: string; summary: string }> {
    const cleanRel = relPath.replace(/^[/\\]+/, "").replace(/\\/g, "/").trim();
    if (!cleanRel) {
      throw new Error("请提供相对文件路径");
    }
    const absPath = path.resolve(project.rootPath, cleanRel);
    const check = resolveSafePathInsideRoot(project.rootPath, absPath);
    if (!check.ok) {
      throw new Error(`安全拦截：${check.reason ?? "禁止访问工程目录外或敏感文件"}`);
    }
    if (
      isSensitiveOrIgnoredFile(path.basename(absPath)) ||
      isSensitiveOrIgnoredFile(path.basename(check.realTarget))
    ) {
      throw new Error("安全拦截：禁止对敏感配置文件执行 blame");
    }
    if (!fs.existsSync(check.realTarget) || !fs.statSync(check.realTarget).isFile()) {
      throw new Error(`文件不存在：${cleanRel}`);
    }

    const s = Math.max(1, Math.floor(startLine) || 1);
    const e = Math.max(s, Math.min(Math.floor(endLine ?? s + 29) || s + 29, s + 39));

    const gitCheck = await runSubprocessCapture(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      project.rootPath,
      5_000,
    );
    if (gitCheck.code === 0 && gitCheck.stdout.trim() === "true") {
      const res = await runSubprocessCapture(
        "git",
        ["blame", `-L`, `${s},${e}`, "--date=short", "--", cleanRel],
        project.rootPath,
        10_000,
      );
      if (res.code === 0 && res.stdout.trim()) {
        const lines = res.stdout
          .trim()
          .split(/\r?\n/)
          .map((l) => redactSecrets(l).slice(0, 220));
        return {
          vcs: "git",
          output: `Git blame ${project.name}/${cleanRel}（第 ${s}-${e} 行）：\n${lines.join("\n")}`,
          summary: `Git blame 第 ${s}-${e} 行（${lines.length} 行）`,
        };
      }
      // Fall back to file-level log if range exceeds file or file is untracked
      return this.getProjectVcsLog(project, { limit: 6, subPath: cleanRel });
    }

    if (fs.existsSync(path.join(project.rootPath, ".svn"))) {
      const res = await runSubprocessCapture(
        "svn",
        ["blame", "-v", "--non-interactive", check.realTarget],
        project.rootPath,
        12_000,
      );
      if (res.code === 0 && res.stdout.trim()) {
        const allLines = res.stdout.split(/\r?\n/);
        const sliced = allLines
          .slice(s - 1, e)
          .map((l, idx) => `L${s + idx}: ${redactSecrets(l.trim()).slice(0, 220)}`);
        if (sliced.length > 0) {
          return {
            vcs: "svn",
            output: `SVN blame ${project.name}/${cleanRel}（第 ${s}-${s + sliced.length - 1} 行）：\n${sliced.join("\n")}`,
            summary: `SVN blame 第 ${s}-${s + sliced.length - 1} 行`,
          };
        }
      }
      return this.getProjectVcsLog(project, { limit: 6, subPath: cleanRel });
    }

    return {
      vcs: "none",
      output: `工程 ${project.name} 未检测到 Git/SVN 元数据，无法执行 blame`,
      summary: "无 Git/SVN 仓库",
    };
  }

  /**
   * 100% local cross-project code & filename search powered by ripgrep (no 2500-file limit).
   */
  async searchCodeAndFilesAsync(opts: {
    query: string;
    projectId?: number;
    limit?: number;
  }): Promise<ProjectCodeSearchHit[]> {
    const rawQuery = opts.query.trim();
    if (!rawQuery) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 40, 100));

    const projects = this.candidatesForMessage(rawQuery)
      .filter(p => !opts.projectId || p.id === opts.projectId)
      .sort((a, b) => Number(!!b.lookupRule) - Number(!!a.lookupRule));

    const hits: ProjectCodeSearchHit[] = [];

    for (const proj of projects) {
      if (hits.length >= limit) break;
      const remaining = limit - hits.length;

      // 1) Fast filename matches across entire repo (via ripgrep --files)
      const matchedFiles = await this.findFilesInProject(proj, rawQuery, "", Math.min(6, remaining));
      for (const relPath of matchedFiles) {
        if (hits.length >= limit) break;
        hits.push({
          projectId: proj.id,
          projectName: proj.name,
          rootPath: proj.rootPath,
          relPath,
          absPath: path.join(proj.rootPath, relPath),
          line: 1,
          preview: `[文件名命中] ${relPath}`,
          matchType: "file",
        });
      }

      // 2) Full-repo content line search via ripgrep (works cleanly on 50k+ file UE repos)
      if (hits.length < limit) {
        const contentHits = await this.searchInProject(proj, rawQuery, {
          limit: limit - hits.length,
        });
        hits.push(...contentHits);
      }
    }

    return hits;
  }

  /**
   * Open a file (at line) or folder inside a registered local project in VS Code / Cursor / Explorer.
   */
  openInEditor(opts: {
    absPath: string;
    line?: number;
    editor?: PreferredEditor;
  }): { ok: true; openedPath: string; editor: PreferredEditor } {
    const targetPath = path.resolve(opts.absPath.trim());
    const projects = this.storage.listLocalProjects();
    const allowed = projects.some((p) => isPathInsideRoot(targetPath, p.rootPath));
    if (!allowed) {
      throw new Error("安全拦截：仅允许打开已登记在「关联本地工程」目录内的文件或文件夹");
    }
    if (!fs.existsSync(targetPath)) {
      throw new Error(`目标文件或目录不存在：${targetPath}`);
    }

    const editor: PreferredEditor = opts.editor ?? "vscode";
    const isDir = fs.statSync(targetPath).isDirectory();
    const lineNum = Number.isFinite(opts.line) && (opts.line ?? 0) > 0 ? Math.floor(opts.line!) : 0;
    const isWin = process.platform === "win32";

    if (editor === "explorer") {
      if (isWin) {
        const args = isDir ? [targetPath] : [`/select,${targetPath}`];
        const child = spawn("explorer.exe", args, { detached: true, stdio: "ignore" });
        child.unref();
      } else if (process.platform === "darwin") {
        const args = isDir ? [targetPath] : ["-R", targetPath];
        const child = spawn("open", args, { detached: true, stdio: "ignore" });
        child.unref();
      } else {
        const openDir = isDir ? targetPath : path.dirname(targetPath);
        const child = spawn("xdg-open", [openDir], { detached: true, stdio: "ignore" });
        child.unref();
      }
      return { ok: true, openedPath: targetPath, editor };
    }

    const bin = editor === "cursor" ? "cursor" : "code";
    const cliArgs = isDir
      ? [targetPath]
      : lineNum > 0
        ? ["-g", `${targetPath}:${lineNum}`]
        : ["-g", targetPath];

    if (isWin) {
      const resolved = resolveWindowsExecutable(bin);
      const fullArgs = [...resolved.prefixArgs, ...cliArgs];
      if (resolved.needsCmdShell) {
        assertSafeWindowsCmdArgs([resolved.command, ...fullArgs]);
        const child = spawn("cmd.exe", ["/d", "/s", "/c", resolved.command, ...fullArgs], {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
        });
        child.unref();
      } else {
        const child = spawn(resolved.command, fullArgs, {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
        });
        child.unref();
      }
    } else {
      const child = spawn(bin, cliArgs, {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    }

    return { ok: true, openedPath: targetPath, editor };
  }
}
