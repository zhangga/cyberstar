import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonServiceStatus } from "../../shared/schemas.js";
import { currentPlatformName } from "./plugin.js";

const WIN_TASK_NAME = "CyberStarDaemon";
const WIN_RUN_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const MAC_PLIST_LABEL = "com.cyberstar.daemon";

export type ServiceCommandRunner = (
  file: string,
  args: string[],
  options?: ExecFileSyncOptions,
) => Buffer | string;

export interface ServiceManagerOptions {
  platform?: string;
  repoRoot?: string;
  nodeExe?: string;
  systemRoot?: string;
  execFileSync?: ServiceCommandRunner;
}

function resolveRepoRoot(opts?: ServiceManagerOptions): string {
  return opts?.repoRoot ?? process.cwd();
}

function resolveMacPlistPath(): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${MAC_PLIST_LABEL}.plist`);
}

function resolveWinVbsPath(dataDir: string): string {
  return path.join(dataDir, "run-hidden.vbs");
}

function resolveWinWscriptExe(opts?: ServiceManagerOptions): string {
  const root = opts?.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  return path.win32.join(root, "System32", "wscript.exe");
}

function resolveLogPath(dataDir: string): string {
  return path.join(dataDir, "cyberstar.log");
}

function getRunner(opts?: ServiceManagerOptions): ServiceCommandRunner {
  return opts?.execFileSync ?? execFileSync;
}

export function decodeCommandOutput(raw: Buffer | string | null | undefined): string {
  if (raw == null) return "";
  if (typeof raw === "string") return raw.trim();
  if (raw.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw).trim();
  } catch {
    try {
      return new TextDecoder("gb18030").decode(raw).trim();
    } catch {
      return raw.toString("utf-8").trim();
    }
  }
}

function formatExecError(actionDesc: string, err: unknown): Error {
  if (err && typeof err === "object") {
    const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const detail = decodeCommandOutput(e.stderr) || decodeCommandOutput(e.stdout);
    if (detail) {
      return new Error(`${actionDesc}：${detail}`);
    }
    if (typeof e.message === "string" && e.message.trim()) {
      return new Error(`${actionDesc}：${e.message.trim()}`);
    }
  }
  return new Error(`${actionDesc}：${String(err)}`);
}

function hasWinRegistryAutostart(run: ServiceCommandRunner): boolean {
  try {
    run("reg", ["query", WIN_RUN_REG_KEY, "/v", WIN_TASK_NAME], {
      stdio: "pipe",
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function hasWinLegacyTask(run: ServiceCommandRunner): boolean {
  try {
    run("schtasks", ["/Query", "/TN", WIN_TASK_NAME], {
      stdio: "pipe",
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function getDaemonServiceStatus(
  dataDir: string,
  opts?: ServiceManagerOptions,
): DaemonServiceStatus {
  const platform = opts?.platform ?? currentPlatformName();
  const logPath = resolveLogPath(dataDir);

  if (platform === "windows") {
    const run = getRunner(opts);
    const hasReg = hasWinRegistryAutostart(run);
    const hasLegacyTask = !hasReg && hasWinLegacyTask(run);
    return {
      platform,
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      autostartSupported: true,
      autostartInstalled: hasReg || hasLegacyTask,
      autostartLabel: hasLegacyTask
        ? `Windows 计划任务 (${WIN_TASK_NAME} · 旧版管理员任务)`
        : `Windows 当前用户登录自启 (${WIN_TASK_NAME} · 无窗口后台运行)`,
      logPath,
    };
  }

  if (platform === "darwin") {
    const plist = resolveMacPlistPath();
    return {
      platform,
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      autostartSupported: true,
      autostartInstalled: fs.existsSync(plist),
      autostartLabel: `macOS LaunchAgent (${MAC_PLIST_LABEL})`,
      logPath,
    };
  }

  return {
    platform,
    pid: process.pid,
    uptimeSeconds: Math.floor(process.uptime()),
    autostartSupported: false,
    autostartInstalled: false,
    autostartLabel: "暂未配置系统自启",
    logPath,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildMacLaunchPath(nodeExe: string): string {
  const parts = [
    path.dirname(nodeExe),
    ...(process.env.PATH ? process.env.PATH.split(":") : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter(Boolean);
  return Array.from(new Set(parts)).join(":");
}

export function installAutostart(
  dataDir: string,
  opts?: ServiceManagerOptions,
): DaemonServiceStatus {
  const platform = opts?.platform ?? currentPlatformName();
  const repoRoot = resolveRepoRoot(opts);
  const cliJs = path.join(repoRoot, "dist", "server", "cli.js");
  const logPath = resolveLogPath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });

  if (!fs.existsSync(cliJs)) {
    throw new Error("未找到编译产物 dist/server/cli.js，请先运行 npm run build");
  }

  if (platform === "windows") {
    const run = getRunner(opts);
    const nodeExe = opts?.nodeExe ?? process.execPath;
    const cmdPath = path.join(dataDir, "run-daemon.cmd");
    const vbsPath = resolveWinVbsPath(dataDir);
    const cmdBody =
      `@echo off\r\n` +
      `chcp 65001 >nul\r\n` +
      `cd /d "${repoRoot}"\r\n` +
      `"${nodeExe}" --no-warnings=ExperimentalWarning "${cliJs}" serve --data-dir "${dataDir}" >> "${logPath}" 2>&1\r\n`;
    fs.writeFileSync(cmdPath, cmdBody, "utf-8");

    const vbsContent =
      `Set WshShell = CreateObject("WScript.Shell")\r\n` +
      `WshShell.Run """${cmdPath}""", 0, False\r\n`;
    // Write UTF-16LE with BOM so wscript.exe handles non-ASCII (e.g. Chinese) paths reliably
    fs.writeFileSync(
      vbsPath,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbsContent, "utf16le")]),
    );

    const wscriptExe = resolveWinWscriptExe(opts);
    const runValue = `"${wscriptExe}" "${vbsPath}"`;
    try {
      run(
        "reg",
        ["add", WIN_RUN_REG_KEY, "/v", WIN_TASK_NAME, "/t", "REG_SZ", "/d", runValue, "/f"],
        { stdio: "pipe", windowsHide: true },
      );
    } catch (err) {
      throw formatExecError("注册 Windows 登录自启失败", err);
    }

    // Best-effort cleanup of legacy scheduled task to avoid duplicate launches on login
    if (hasWinLegacyTask(run)) {
      try {
        run("schtasks", ["/Delete", "/TN", WIN_TASK_NAME, "/F"], {
          stdio: "pipe",
          windowsHide: true,
        });
      } catch {
        // Ignore if legacy task was created with Administrator privileges
      }
    }

    return getDaemonServiceStatus(dataDir, opts);
  }

  if (platform === "darwin") {
    const plistPath = resolveMacPlistPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    const nodeExe = opts?.nodeExe ?? process.execPath;
    const launchPath = buildMacLaunchPath(nodeExe);
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(MAC_PLIST_LABEL)}</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(launchPath)}</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodeExe)}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${escapeXml(cliJs)}</string>
    <string>serve</string>
    <string>--data-dir</string>
    <string>${escapeXml(dataDir)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plistXml, "utf-8");
    // Avoid immediate `launchctl load` while current server holds the port (prevents EADDRINUSE crash loop).
    return getDaemonServiceStatus(dataDir, opts);
  }

  throw new Error(`当前系统 (${platform}) 暂不支持一键安装开机自启`);
}

export function uninstallAutostart(
  dataDir: string,
  opts?: ServiceManagerOptions,
): DaemonServiceStatus {
  const platform = opts?.platform ?? currentPlatformName();

  if (platform === "windows") {
    const run = getRunner(opts);
    if (hasWinRegistryAutostart(run)) {
      try {
        run("reg", ["delete", WIN_RUN_REG_KEY, "/v", WIN_TASK_NAME, "/f"], {
          stdio: "pipe",
          windowsHide: true,
        });
      } catch (err) {
        throw formatExecError("移除 Windows 登录自启失败", err);
      }
    }

    if (hasWinLegacyTask(run)) {
      try {
        run("schtasks", ["/Delete", "/TN", WIN_TASK_NAME, "/F"], {
          stdio: "pipe",
          windowsHide: true,
        });
      } catch (err) {
        throw formatExecError(
          `已移除当前用户注册表自启，但移除旧版计划任务 ${WIN_TASK_NAME} 失败（请以管理员权限执行 scripts/service-win.ps1 -Action uninstall）`,
          err,
        );
      }
    }

    return getDaemonServiceStatus(dataDir, opts);
  }

  if (platform === "darwin") {
    const plistPath = resolveMacPlistPath();
    if (fs.existsSync(plistPath)) {
      // Remove plist first so we never SIGTERM ourselves mid-HTTP-request if running inside LaunchAgent
      fs.rmSync(plistPath, { force: true });
    }
    return getDaemonServiceStatus(dataDir, opts);
  }

  return getDaemonServiceStatus(dataDir, opts);
}
