import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeCommandOutput,
  getDaemonServiceStatus,
  installAutostart,
  uninstallAutostart,
  type ServiceCommandRunner,
} from "../src/server/core/serviceManager.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-svc-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeBuiltRepo(prefix = "cyberstar-repo-"): { repoRoot: string; dataDir: string } {
  const repoRoot = makeTmpDir(prefix);
  const cliDir = path.join(repoRoot, "dist", "server");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, "cli.js"), "// stub\n", "utf-8");
  const dataDir = path.join(repoRoot, "data");
  return { repoRoot, dataDir };
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("serviceManager (Windows non-admin autostart)", () => {
  it("installs, detects, and uninstalls autostart via HKCU Run without calling schtasks /Create", () => {
    const { repoRoot, dataDir } = makeBuiltRepo("cyberstar-中文路径-");
    const calls: Array<{ file: string; args: string[] }> = [];
    const registry = new Map<string, string>();

    const mockRunner: ServiceCommandRunner = (file, args) => {
      calls.push({ file, args });
      if (file === "reg") {
        const sub = args[0];
        const key = `${args[1]}::${args[args.indexOf("/v") + 1]}`;
        if (sub === "add") {
          registry.set(key, args[args.indexOf("/d") + 1]);
          return Buffer.from("The operation completed successfully.\r\n");
        }
        if (sub === "query") {
          if (!registry.has(key)) throw new Error("ERROR: unable to find the specified registry key or value");
          return Buffer.from(`    CyberStarDaemon    REG_SZ    ${registry.get(key)}\r\n`);
        }
        if (sub === "delete") {
          if (!registry.has(key)) throw new Error("ERROR: unable to find the specified registry key or value");
          registry.delete(key);
          return Buffer.from("The operation completed successfully.\r\n");
        }
      }
      if (file === "schtasks") {
        if (args[0] === "/Create") {
          throw new Error("Should not call schtasks /Create for user-level Windows autostart");
        }
        throw new Error("ERROR: The system cannot find the file specified.");
      }
      throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
    };

    const opts = {
      platform: "windows" as const,
      repoRoot,
      nodeExe: "C:\\Program Files\\nodejs\\node.exe",
      systemRoot: "C:\\Windows",
      execFileSync: mockRunner,
    };

    // Initially not installed
    const before = getDaemonServiceStatus(dataDir, opts);
    expect(before.autostartSupported).toBe(true);
    expect(before.autostartInstalled).toBe(false);

    // Install -> uses HKCU\...\Run and writes UTF-8 cmd (with chcp 65001) + UTF-16LE BOM vbs
    const installed = installAutostart(dataDir, opts);
    expect(installed.autostartInstalled).toBe(true);
    expect(calls.some((c) => c.file === "schtasks" && c.args[0] === "/Create")).toBe(false);

    const regValue = registry.get(
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run::CyberStarDaemon",
    );
    const vbsPath = path.join(dataDir, "run-hidden.vbs");
    const cmdPath = path.join(dataDir, "run-daemon.cmd");
    expect(regValue).toBe(`"C:\\Windows\\System32\\wscript.exe" "${vbsPath}"`);

    const cmdContent = fs.readFileSync(cmdPath, "utf-8");
    expect(cmdContent).toContain("chcp 65001 >nul");
    expect(cmdContent).toContain(`cd /d "${repoRoot}"`);

    const vbsRaw = fs.readFileSync(vbsPath);
    expect(vbsRaw[0]).toBe(0xff);
    expect(vbsRaw[1]).toBe(0xfe);
    const vbsText = vbsRaw.subarray(2).toString("utf16le");
    expect(vbsText).toContain(`WshShell.Run """${cmdPath}""", 0, False`);

    // Uninstall -> removes HKCU\...\Run entry
    const after = uninstallAutostart(dataDir, opts);
    expect(after.autostartInstalled).toBe(false);
    expect(registry.size).toBe(0);
  });

  it("decodes GBK/CP936 Windows stderr cleanly instead of showing garbled replacement chars", () => {
    // GBK bytes for "错误: 拒绝访问。"
    const gbkAccessDenied = Buffer.from([
      0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca, 0xa1,
      0xa3,
    ]);
    expect(decodeCommandOutput(gbkAccessDenied)).toBe("错误: 拒绝访问。");

    const { repoRoot, dataDir } = makeBuiltRepo();
    const failingRunner: ServiceCommandRunner = (file) => {
      if (file === "reg") {
        const err = Object.assign(new Error("Command failed"), { stderr: gbkAccessDenied });
        throw err;
      }
      throw new Error("not found");
    };

    expect(() =>
      installAutostart(dataDir, {
        platform: "windows",
        repoRoot,
        execFileSync: failingRunner,
      }),
    ).toThrow("注册 Windows 登录自启失败：错误: 拒绝访问。");
  });

  it("cleans up legacy scheduled task on install/uninstall and surfaces readable error if legacy task deletion fails", () => {
    const { repoRoot, dataDir } = makeBuiltRepo();
    let hasLegacyTask = true;
    let legacyDeleteBlocked = false;
    const registry = new Map<string, string>();

    const mockRunner: ServiceCommandRunner = (file, args) => {
      if (file === "reg") {
        const key = `${args[1]}::${args[args.indexOf("/v") + 1]}`;
        if (args[0] === "add") {
          registry.set(key, args[args.indexOf("/d") + 1]);
          return Buffer.from("OK");
        }
        if (args[0] === "query") {
          if (!registry.has(key)) throw new Error("missing");
          return Buffer.from("OK");
        }
        if (args[0] === "delete") {
          registry.delete(key);
          return Buffer.from("OK");
        }
      }
      if (file === "schtasks") {
        if (args[0] === "/Query") {
          if (!hasLegacyTask) throw new Error("missing");
          return Buffer.from("CyberStarDaemon");
        }
        if (args[0] === "/Delete") {
          if (legacyDeleteBlocked) {
            const gbkAccessDenied = Buffer.from([
              0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca,
              0xa1, 0xa3,
            ]);
            throw Object.assign(new Error("Command failed"), { stderr: gbkAccessDenied });
          }
          hasLegacyTask = false;
          return Buffer.from("DELETED");
        }
      }
      throw new Error("unexpected");
    };

    const opts = { platform: "windows" as const, repoRoot, execFileSync: mockRunner };

    // Legacy task alone counts as installed
    expect(getDaemonServiceStatus(dataDir, opts).autostartInstalled).toBe(true);

    // Installing migrates to HKCU Run and removes legacy task
    installAutostart(dataDir, opts);
    expect(hasLegacyTask).toBe(false);
    expect(registry.size).toBe(1);

    // If an admin-owned legacy task cannot be deleted during uninstall, report a readable error
    hasLegacyTask = true;
    legacyDeleteBlocked = true;
    expect(() => uninstallAutostart(dataDir, opts)).toThrow(/管理员权限.*错误: 拒绝访问。/);
  });
});
