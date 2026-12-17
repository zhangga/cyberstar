import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import net from "node:net";
import type {
  NetworkProbeKind,
  NetworkProbeResult,
  NetworkProbeSuggestion,
} from "../../shared/schemas.js";
import { killProcessTree, sanitizeChildEnv } from "./security.js";

const DOMAIN_RE =
  /^(?=.{3,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

// Common file extensions that look syntactically like hostnames (e.g. `demo-ping.bat`, `Foo.java`)
const NON_DOMAIN_TLDS = new Set([
  "bat",
  "cmd",
  "ps1",
  "sh",
  "bash",
  "zsh",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "java",
  "kt",
  "go",
  "rs",
  "cpp",
  "cc",
  "hpp",
  "cs",
  "lua",
  "sql",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "ini",
  "conf",
  "cfg",
  "log",
  "txt",
  "md",
  "csv",
  "tsv",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "zip",
  "tar",
  "gz",
  "rar",
  "7z",
  "exe",
  "dll",
  "so",
  "dylib",
  "dmg",
  "apk",
  "ipa",
  "env",
  "pem",
  "key",
  "crt",
  "bak",
  "tmp",
  "lock",
  "map",
  "vue",
  "css",
  "scss",
  "html",
  "htm",
  "gradle",
  "properties",
  "diff",
  "patch",
]);

const SKIP_HTTP_PROBE_HOSTS = new Set([
  "open.feishu.cn",
  "open.larksuite.com",
  "feishu.cn",
  "www.feishu.cn",
  "larkoffice.com",
  "applink.feishu.cn",
  "applink.larksuite.com",
  "meego.feishu.cn",
  "meego.larkoffice.com",
]);

function isBlockedMetadataOrLoopbackHost(host: string, blockLoopback: boolean): boolean {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!lower) return true;
  if (lower === "169.254.169.254" || lower === "metadata.google.internal") return true;
  if (lower.startsWith("169.254.")) return true;
  if (blockLoopback) {
    if (
      lower === "localhost" ||
      lower === "::1" ||
      lower === "0.0.0.0" ||
      lower.startsWith("127.")
    ) {
      return true;
    }
  }
  return false;
}

function isValidIpv4(s: string): boolean {
  if (!net.isIPv4(s)) return false;
  // Reject 0.x.x.x
  return !s.startsWith("0.");
}

function isLikelyDomain(s: string): boolean {
  const lower = s.trim().toLowerCase();
  if (!DOMAIN_RE.test(lower)) return false;
  const tld = lower.split(".").pop() ?? "";
  if (NON_DOMAIN_TLDS.has(tld)) return false;
  return true;
}

export function validateProbeTarget(
  kind: NetworkProbeKind,
  rawTarget: string,
): { ok: boolean; normalized: string; error?: string } {
  const target = (rawTarget ?? "").trim();
  if (!target || target.length > 512) {
    return { ok: false, normalized: "", error: "探测目标为空或长度超限" };
  }
  if (/[\s"'`;&|<>^%$!\r\n\\]/.test(target)) {
    return { ok: false, normalized: "", error: "探测目标包含非法字符" };
  }

  if (kind === "http") {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return { ok: false, normalized: "", error: "无效的 HTTP/HTTPS 地址" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, normalized: "", error: "仅支持 http:// 或 https:// 接口探测" };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, normalized: "", error: "不允许在探测 URL 中携带凭据" };
    }
    if (isBlockedMetadataOrLoopbackHost(parsed.hostname, true)) {
      return { ok: false, normalized: "", error: "已拦截本机回环或云元数据地址探测" };
    }
    return { ok: true, normalized: parsed.toString() };
  }

  // kind === "ping" | "dns"
  if (target.startsWith("-")) {
    return { ok: false, normalized: "", error: "目标不能以连字符开头" };
  }
  if (isBlockedMetadataOrLoopbackHost(target, false)) {
    return { ok: false, normalized: "", error: "已拦截云元数据地址探测" };
  }
  if (isValidIpv4(target) || net.isIPv6(target)) {
    if (kind === "dns") {
      return { ok: false, normalized: "", error: "DNS 解析探测需要域名而非纯 IP" };
    }
    return { ok: true, normalized: target };
  }
  if (isLikelyDomain(target)) {
    return { ok: true, normalized: target.toLowerCase() };
  }
  return { ok: false, normalized: "", error: `不是有效的 IP 或域名：${target.slice(0, 60)}` };
}

/**
 * Detect whether a chat message (including recognized screenshots / read scripts) requests or
 * implies a simple read-only network diagnostic (ping / DNS / HTTP health check).
 * Purely produces a button suggestion; never auto-executes anything on its own.
 */
export function detectNetworkProbeSuggestion(text: string): NetworkProbeSuggestion | null {
  const clean = (text ?? "").trim();
  if (!clean || clean.length < 4) return null;

  const hasExplicitPingCue =
    /\b(?:ping\d*|mtr|tracert|traceroute)\b|丢包|延迟|掉包|长\s*ping|ping\s*一下/i.test(clean);
  const hasConnectivityCue = /连通性|通不通/i.test(clean);
  const hasDnsCue = /\b(?:nslookup|dig|dns)\b|域名解析|解析出|解析到/i.test(clean);
  const hasHttpCue =
    /(?:接口|服务|站点|网页|地址|请求|访问).{0,24}(?:通不通|打不开|报错|超时|502|503|504|500|404|状态码|测一下|看下通)|(?:502|503|504|Bad\s+Gateway|Gateway\s+Timeout)/i.test(
      clean,
    );

  if (!hasExplicitPingCue && !hasConnectivityCue && !hasDnsCue && !hasHttpCue) {
    return null;
  }

  // Extract explicit HTTP(S) URLs
  const urlMatches = clean.match(/https?:\/\/[^\s<>()[\]"'，。；！？]+/gi) ?? [];
  const validUrls: Array<{ url: string; host: string }> = [];
  for (const rawUrl of urlMatches) {
    const trimmed = rawUrl.replace(/[.,;:!?)\]]+$/, "");
    const check = validateProbeTarget("http", trimmed);
    if (!check.ok) continue;
    try {
      const host = new URL(check.normalized).hostname.toLowerCase();
      if (SKIP_HTTP_PROBE_HOSTS.has(host) || host.endsWith(".feishu.cn") || host.endsWith(".larkoffice.com")) {
        continue;
      }
      validUrls.push({ url: check.normalized, host });
    } catch {
      continue;
    }
  }

  // Strip full URLs before extracting standalone domains so subdomain prefixes are never sliced
  const textWithoutUrls = clean.replace(/https?:\/\/[^\s<>()[\]"'，。；！？]+/gi, " ");

  // Extract IPv4 addresses (avoiding version numbers like v1.2.3.4)
  const ipMatches = clean.match(/(?<![A-Za-z0-9_.])(?:\d{1,3}\.){3}\d{1,3}(?![A-Za-z0-9_.])/g) ?? [];
  const validIps = ipMatches.filter(
    (ip) => isValidIpv4(ip) && !isBlockedMetadataOrLoopbackHost(ip, true),
  );

  // Extract standalone domains
  const domainMatches =
    textWithoutUrls.match(
      /(?<![A-Za-z0-9_@/.-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?![A-Za-z0-9_.-])/g,
    ) ?? [];
  const validDomains = domainMatches
    .map((d) => d.toLowerCase())
    .filter(
      (d) =>
        isLikelyDomain(d) &&
        !SKIP_HTTP_PROBE_HOSTS.has(d) &&
        !d.endsWith(".feishu.cn") &&
        !d.endsWith(".larkoffice.com"),
    );

  // Prefer HTTP health probe when message has HTTP cues + explicit URL and no explicit ping/mtr cue
  if (hasHttpCue && !hasExplicitPingCue && validUrls[0]) {
    const { url, host } = validUrls[0];
    return {
      kind: "http",
      target: url,
      label: `🧪 测接口连通 ${host}`,
    };
  }

  if (hasExplicitPingCue || (hasConnectivityCue && !validUrls[0])) {
    const target = validIps[0] ?? validDomains[0] ?? validUrls[0]?.host;
    if (target && validateProbeTarget("ping", target).ok) {
      return {
        kind: "ping",
        target,
        label: `🧪 测 ping ${target}（6包）`,
      };
    }
  }

  if (hasDnsCue) {
    const domain = validDomains[0] ?? validUrls[0]?.host;
    if (domain && validateProbeTarget("dns", domain).ok) {
      return {
        kind: "dns",
        target: domain,
        label: `🧪 查 DNS 解析 ${domain}`,
      };
    }
  }

  if ((hasHttpCue || hasConnectivityCue) && validUrls[0]) {
    const { url, host } = validUrls[0];
    return {
      kind: "http",
      target: url,
      label: `🧪 测接口连通 ${host}`,
    };
  }

  return null;
}

function decodeConsoleOutput(buf: Buffer): string {
  if (!buf || buf.length === 0) return "";
  const utf8 = buf.toString("utf-8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gb18030").decode(buf);
  } catch {
    return utf8;
  }
}

export interface ParsedPingStats {
  sent: number | null;
  received: number | null;
  lost: number | null;
  lossPercent: number | null;
  minMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
  resolvedIp: string;
}

export function parsePingOutput(rawOutput: string): ParsedPingStats {
  const text = rawOutput ?? "";
  let sent: number | null = null;
  let received: number | null = null;
  let lost: number | null = null;
  let lossPercent: number | null = null;
  let minMs: number | null = null;
  let avgMs: number | null = null;
  let maxMs: number | null = null;
  let resolvedIp = "";

  // Extract resolved IP from header line e.g. `正在 Ping example.com [192.0.2.42]` or `PING example.com (192.0.2.42)`
  const ipHeader = text.match(/(?:\[|\()((?:\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F:]{4,})(?:\]|\))/);
  if (ipHeader?.[1]) {
    resolvedIp = ipHeader[1];
  }

  // Windows Chinese: 已发送 = 6，已接收 = 5，丢失 = 1 (16% 丢失)
  const zhPkt = text.match(/已发送\s*=\s*(\d+)[，,\s]+已接收\s*=\s*(\d+)[，,\s]+丢失\s*=\s*(\d+)/);
  if (zhPkt) {
    sent = Number.parseInt(zhPkt[1], 10);
    received = Number.parseInt(zhPkt[2], 10);
    lost = Number.parseInt(zhPkt[3], 10);
  }

  // Windows English: Sent = 6, Received = 5, Lost = 1 (16% loss)
  if (sent === null) {
    const enWinPkt = text.match(/Sent\s*=\s*(\d+),\s*Received\s*=\s*(\d+),\s*Lost\s*=\s*(\d+)/i);
    if (enWinPkt) {
      sent = Number.parseInt(enWinPkt[1], 10);
      received = Number.parseInt(enWinPkt[2], 10);
      lost = Number.parseInt(enWinPkt[3], 10);
    }
  }

  // POSIX / macOS / Linux: 6 packets transmitted, 5 packets received, 16.7% packet loss
  if (sent === null) {
    const unixPkt = text.match(/(\d+)\s+packets?\s+transmitted,\s*(\d+)\s+(?:packets?\s+)?received/i);
    if (unixPkt) {
      sent = Number.parseInt(unixPkt[1], 10);
      received = Number.parseInt(unixPkt[2], 10);
      lost = Math.max(0, sent - received);
    }
  }

  const lossMatch = text.match(/(\d+(?:\.\d+)?)\s*%\s*(?:丢失|packet\s+loss|loss)/i);
  if (lossMatch) {
    lossPercent = Number.parseFloat(lossMatch[1]);
  } else if (sent !== null && sent > 0 && lost !== null) {
    lossPercent = Math.round((lost / sent) * 1000) / 10;
  }

  // Windows Chinese RTT: 最短 = 42ms，最长 = 180ms，平均 = 95ms
  const zhRtt = text.match(/最短\s*=\s*(\d+)\s*ms[，,\s]+最长\s*=\s*(\d+)\s*ms[，,\s]+平均\s*=\s*(\d+)\s*ms/i);
  if (zhRtt) {
    minMs = Number.parseInt(zhRtt[1], 10);
    maxMs = Number.parseInt(zhRtt[2], 10);
    avgMs = Number.parseInt(zhRtt[3], 10);
  }

  // Windows English RTT: Minimum = 42ms, Maximum = 180ms, Average = 95ms
  if (avgMs === null) {
    const enWinRtt = text.match(
      /Minimum\s*=\s*(\d+)\s*ms,\s*Maximum\s*=\s*(\d+)\s*ms,\s*Average\s*=\s*(\d+)\s*ms/i,
    );
    if (enWinRtt) {
      minMs = Number.parseInt(enWinRtt[1], 10);
      maxMs = Number.parseInt(enWinRtt[2], 10);
      avgMs = Number.parseInt(enWinRtt[3], 10);
    }
  }

  // POSIX RTT: min/avg/max/... = 42.1/95.3/180.2/... ms
  if (avgMs === null) {
    const unixRtt = text.match(/=\s*(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)/);
    if (unixRtt) {
      minMs = Math.round(Number.parseFloat(unixRtt[1]));
      avgMs = Math.round(Number.parseFloat(unixRtt[2]));
      maxMs = Math.round(Number.parseFloat(unixRtt[3]));
    }
  }

  return { sent, received, lost, lossPercent, minMs, avgMs, maxMs, resolvedIp };
}

function runPingProcess(target: string, count = 6, timeoutMs = 14_000): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const args = isWin
      ? ["-n", String(count), "-w", "1500", target]
      : ["-c", String(count), "-W", "2", target];

    const child = spawn("ping", args, {
      shell: false,
      windowsHide: true,
      env: sanitizeChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      resolve({ code: -1, output: decodeConsoleOutput(Buffer.concat(chunks)) });
    }, timeoutMs);

    const onChunk = (buf: Buffer) => {
      if (totalBytes >= 64 * 1024) return;
      chunks.push(buf);
      totalBytes += buf.length;
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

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
      resolve({ code: code ?? -1, output: decodeConsoleOutput(Buffer.concat(chunks)) });
    });
  });
}

/**
 * Execute an explicitly allowlisted, read-only, bounded network diagnostic probe.
 * Only called after explicit user confirmation (Card 2.0 button or Web Console click).
 */
export async function runSafeNetworkProbe(
  kind: NetworkProbeKind,
  rawTarget: string,
): Promise<NetworkProbeResult> {
  const startedAt = Date.now();
  const check = validateProbeTarget(kind, rawTarget);
  if (!check.ok) {
    return {
      ok: false,
      kind,
      target: rawTarget,
      summary: check.error || "无效的探测目标",
      detail: "",
      durationMs: Date.now() - startedAt,
      error: check.error,
    };
  }
  const target = check.normalized;

  try {
    if (kind === "dns") {
      const records = await Promise.race([
        dns.lookup(target, { all: true }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("DNS 解析超时（>6s）")), 6_000),
        ),
      ]);
      const ips = Array.from(new Set(records.map((r) => r.address)));
      const durationMs = Date.now() - startedAt;
      if (ips.length === 0) {
        return {
          ok: false,
          kind,
          target,
          summary: `DNS 解析 ${target} 未返回 IP`,
          detail: "",
          durationMs,
          error: "未返回解析记录",
        };
      }
      const summary = `DNS 解析 ${target} → ${ips.join("、")}（耗时 ${durationMs}ms）`;
      return {
        ok: true,
        kind,
        target,
        summary,
        detail: summary,
        durationMs,
      };
    }

    if (kind === "http") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        let resp = await fetch(target, {
          method: "HEAD",
          redirect: "manual",
          signal: controller.signal,
        });
        if (resp.status === 405) {
          try {
            await resp.body?.cancel();
          } catch {
            // Ignore cancel failure
          }
          resp = await fetch(target, {
            method: "GET",
            redirect: "manual",
            signal: controller.signal,
          });
        }
        try {
          await resp.body?.cancel();
        } catch {
          // Ignore cancel failure
        }
        const durationMs = Date.now() - startedAt;
        const loc = resp.headers.get("location");
        const locPart = loc ? `，重定向 → ${loc.slice(0, 80)}` : "";
        const summary = `HTTP ${resp.status} ${resp.statusText || ""}（耗时 ${durationMs}ms${locPart}）`.trim();
        return {
          ok: true,
          kind,
          target,
          summary,
          detail: `目标：${target}\n结果：${summary}`,
          durationMs,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // kind === "ping"
    const res = await runPingProcess(target, 6, 14_000);
    const durationMs = Date.now() - startedAt;
    const stats = parsePingOutput(res.output);
    const ipPart = stats.resolvedIp && stats.resolvedIp !== target ? ` [${stats.resolvedIp}]` : "";

    if (stats.sent !== null) {
      const rttPart =
        stats.avgMs !== null
          ? `，延迟最小/平均/最大 ${stats.minMs ?? "-"} / ${stats.avgMs} / ${stats.maxMs ?? "-"} ms`
          : "，全部超时无响应";
      const lossStr = stats.lossPercent !== null ? `${stats.lossPercent}%` : "-";
      const summary = `ping ${target}${ipPart}（${stats.sent}包）：接收 ${stats.received ?? 0}，丢包 ${stats.lost ?? 0}（${lossStr}）${rttPart}`;
      return {
        ok: true,
        kind,
        target,
        summary,
        detail: res.output.trim().slice(0, 1000),
        durationMs,
      };
    }

    const firstLine = res.output.trim().split(/\r?\n/).find((l) => l.trim()) ?? "无输出";
    return {
      ok: res.code === 0,
      kind,
      target,
      summary: `ping ${target} 探测结束：${firstLine.slice(0, 100)}`,
      detail: res.output.trim().slice(0, 1000),
      durationMs,
      ...(res.code !== 0 ? { error: firstLine.slice(0, 120) } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      kind,
      target,
      summary: `探测 ${target} 失败：${msg.slice(0, 100)}`,
      detail: "",
      durationMs: Date.now() - startedAt,
      error: msg,
    };
  }
}
