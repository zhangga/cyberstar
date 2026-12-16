import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonServiceStatus } from "../../shared/schemas.js";
import { currentPlatformName } from "./plugin.js";

const WIN_TASK_NAME = "CyberStarDaemon";
const MAC_PLIST_LABEL = "com.cyberstar.daemon";

function resolveRepoRoot(): string {
  return process.cwd();
}

function resolveMacPlistPath(): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${MAC_PLIST_LABEL}.plist`);
}

function resolveWinVbsPath(dataDir: string): string {
  return path.join(dataDir, "run-hidden.vbs");
}

function resolveLogPath(dataDir: string): string {
  return path.join(dataDir, "cyberstar.log");
}

function isWinAutostartInstalled(): boolean {
  try {
    execFileSync("schtasks", ["/Query", "/TN", WIN_TASK_NAME], {
      stdio: "ignore",
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function getDaemonServiceStatus(dataDir: string): DaemonServiceStatus {
  const platform = currentPlatformName();
  const logPath = resolveLogPath(dataDir);

  if (platform === "windows") {
    return {
      platform,
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      autostartSupported: true,
      autostartInstalled: isWinAutostartInstalled(),
      autostartLabel: `Windows 计划任务 (${WIN_TASK_NAME} · 无窗口后台自启)`,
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

export function installAutostart(dataDir: string): DaemonServiceStatus {
  const platform = currentPlatformName();
  const repoRoot = resolveRepoRoot();
  const cliJs = path.join(repoRoot, "dist", "server", "cli.js");
  const logPath = resolveLogPath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });

  if (!fs.existsSync(cliJs)) {
    throw new Error("未找到编译产物 dist/server/cli.js，请先运行 npm run build");
  }

  if (platform === "windows") {
    const nodeExe = process.execPath;
    const cmdPath = path.join(dataDir, "run-daemon.cmd");
    const vbsPath = resolveWinVbsPath(dataDir);
    const cmdBody =
      `@echo off\r\n` +
      `cd /d "${repoRoot}"\r\n` +
      `"${nodeExe}" --no-warnings=ExperimentalWarning "${cliJs}" serve >> "${logPath}" 2>&1\r\n`;
    fs.writeFileSync(cmdPath, cmdBody, "utf-8");

    const vbsContent =
      `Set WshShell = CreateObject("WScript.Shell")\r\n` +
      `WshShell.Run """${cmdPath}""", 0, False\r\n`;
    fs.writeFileSync(vbsPath, vbsContent, "utf-8");

    execFileSync(
      "schtasks",
      [
        "/Create",
        "/TN",
        WIN_TASK_NAME,
        "/SC",
        "ONLOGON",
        "/TR",
        `wscript.exe "${vbsPath}"`,
        "/F",
      ],
      { stdio: "pipe", windowsHide: true },
    );
    return getDaemonServiceStatus(dataDir);
  }

  if (platform === "darwin") {
    const plistPath = resolveMacPlistPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_PLIST_LABEL}</string>
  <key>WorkingDirectory</key>
  <string>${repoRoot}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${cliJs}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plistXml, "utf-8");
    try {
      execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" });
    } catch {
      // Ignore if not previously loaded
    }
    execFileSync("launchctl", ["load", plistPath], { stdio: "pipe" });
    return getDaemonServiceStatus(dataDir);
  }

  throw new Error(`当前系统 (${platform}) 暂不支持一键安装开机自启`);
}

export function uninstallAutostart(dataDir: string): DaemonServiceStatus {
  const platform = currentPlatformName();

  if (platform === "windows") {
    if (isWinAutostartInstalled()) {
      execFileSync("schtasks", ["/Delete", "/TN", WIN_TASK_NAME, "/F"], {
        stdio: "pipe",
        windowsHide: true,
      });
    }
    return getDaemonServiceStatus(dataDir);
  }

  if (platform === "darwin") {
    const plistPath = resolveMacPlistPath();
    if (fs.existsSync(plistPath)) {
      try {
        execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" });
      } catch {
        // Ignore unload error
      }
      fs.rmSync(plistPath, { force: true });
    }
    return getDaemonServiceStatus(dataDir);
  }

  return getDaemonServiceStatus(dataDir);
}
