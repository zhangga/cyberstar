import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { serve } from "@hono/node-server";
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  safeStorage,
  shell,
  Tray,
  type NativeImage,
} from "electron";
import type { DaemonServiceStatus } from "../shared/schemas.js";
import { currentPlatformName } from "../server/core/plugin.js";
import { NOOP_SECRET_CIPHER, type SecretCipher } from "../server/core/secretStore.js";
import { resolveLogPath } from "../server/core/serviceManager.js";
import { CYBERSTAR_VERSION, CyberStarRuntime } from "../server/runtime.js";
import { createApp } from "../server/web/app.js";
import { DesktopUpdater } from "./updater.js";

const APP_NAME = "CyberStar";
const START_HIDDEN = process.argv.includes("--hidden");
const SMOKE_TEST = process.env.CYBERSTAR_DESKTOP_SMOKE_TEST === "1";

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let runtime: CyberStarRuntime | null = null;
let httpServer: ReturnType<typeof serve> | null = null;
let unsubscribeBus: (() => void) | null = null;
let updater: DesktopUpdater | null = null;
let consoleUrl = "";
let isQuitting = false;
let hasShownTrayHint = false;
let cleanupStarted = false;

function createElectronSecretCipher(): SecretCipher {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      return NOOP_SECRET_CIPHER;
    }
    const backend =
      process.platform === "win32"
        ? "Windows DPAPI"
        : process.platform === "darwin"
          ? "macOS Keychain"
          : typeof safeStorage.getSelectedStorageBackend === "function"
            ? safeStorage.getSelectedStorageBackend()
            : "safeStorage";
    return {
      backend,
      available: true,
      encrypt: (plain: string) => safeStorage.encryptString(plain).toString("base64"),
      decrypt: (base64Payload: string) =>
        safeStorage.decryptString(Buffer.from(base64Payload, "base64")),
    };
  } catch {
    return NOOP_SECRET_CIPHER;
  }
}

function resolveDesktopDataDir(): string {
  const envDir = process.env.CYBERSTAR_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(app.getPath("userData"), "data");
}

function attachFileLogger(logPath: string): void {
  if (SMOKE_TEST) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
  } catch {
    return;
  }

  const writeLine = (level: string, args: unknown[]) => {
    try {
      const text = args
        .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "string" ? a : JSON.stringify(a)))
        .join(" ");
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${text}\n`, "utf-8");
    } catch {
      // Never throw from logger
    }
  };

  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origErr = console.error.bind(console);
  console.log = (...args: unknown[]) => {
    origLog(...args);
    writeLine("INFO", args);
  };
  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    writeLine("WARN", args);
  };
  console.error = (...args: unknown[]) => {
    origErr(...args);
    writeLine("ERROR", args);
  };
}

function loadBrandIcon(preferIco: boolean): NativeImage {
  const baseDir = app.getAppPath();
  const candidates = preferIco
    ? [
        path.join(baseDir, "assets", "brand", "cyberstar-app.ico"),
        path.join(baseDir, "assets", "brand", "cyberstar-icon-256.png"),
        path.join(baseDir, "assets", "brand", "cyberstar-icon-512.png"),
      ]
    : [
        path.join(baseDir, "assets", "brand", "cyberstar-icon-256.png"),
        path.join(baseDir, "assets", "brand", "cyberstar-icon-512.png"),
        path.join(baseDir, "assets", "brand", "cyberstar-app.ico"),
      ];

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const img = nativeImage.createFromPath(file);
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createEmpty();
}

function loadTrayIcon(): NativeImage {
  const icon = loadBrandIcon(process.platform === "win32");
  if (icon.isEmpty()) return icon;
  if (process.platform === "darwin") {
    return icon.resize({ width: 18, height: 18 });
  }
  return icon.resize({ width: 16, height: 16 });
}

const LOGIN_ITEM_ARGS = ["--hidden"];

function isDesktopAutostartEnabled(): boolean {
  if (!app.isPackaged) return false;
  if (process.platform === "win32") {
    const withHidden = app.getLoginItemSettings({ args: LOGIN_ITEM_ARGS });
    const withoutArgs = app.getLoginItemSettings();
    return Boolean(withHidden.openAtLogin || withoutArgs.openAtLogin);
  }
  if (process.platform === "darwin") {
    return Boolean(app.getLoginItemSettings().openAtLogin);
  }
  return false;
}

function getDesktopAutostartStatus(dataDir: string): DaemonServiceStatus {
  const platform = currentPlatformName();
  const supported = process.platform === "win32" || process.platform === "darwin";
  const installed = supported ? isDesktopAutostartEnabled() : false;
  return {
    platform,
    pid: process.pid,
    uptimeSeconds: Math.floor(process.uptime()),
    autostartSupported: supported,
    autostartInstalled: installed,
    autostartLabel: app.isPackaged
      ? `${APP_NAME} 桌面端系统托盘自启（原生登录项）`
      : `${APP_NAME} 桌面开发模式（安装桌面版后生效）`,
    logPath: resolveLogPath(dataDir),
  };
}

function setDesktopAutostart(dataDir: string, enabled: boolean): DaemonServiceStatus {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error(`当前系统 (${process.platform}) 暂不支持一键开机自启`);
  }
  if (!app.isPackaged) {
    throw new Error("当前处于 Electron 开发模式，请安装打包后的桌面应用后再开启开机自启");
  }
  if (process.platform === "win32") {
    if (enabled) {
      app.setLoginItemSettings({ openAtLogin: true, args: LOGIN_ITEM_ARGS });
    } else {
      app.setLoginItemSettings({ openAtLogin: false, args: LOGIN_ITEM_ARGS });
      app.setLoginItemSettings({ openAtLogin: false, args: [] });
    }
  } else {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      args: enabled ? LOGIN_ITEM_ARGS : [],
    });
  }
  refreshTrayMenu();
  return getDesktopAutostartStatus(dataDir);
}

function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function bindHttpServer(
  fetchHandler: ReturnType<typeof createApp>["fetch"],
  host: string,
  preferredPort: number,
): Promise<{ server: ReturnType<typeof serve>; port: number }> {
  const portsToTry: number[] = [];
  for (let p = preferredPort; p <= Math.min(65535, preferredPort + 20); p += 1) {
    portsToTry.push(p);
  }
  portsToTry.push(0); // OS-assigned ephemeral fallback

  let lastErr: unknown = null;
  for (const port of portsToTry) {
    try {
      const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
        const s = serve({ fetch: fetchHandler, hostname: host, port }, () => {
          s.off("error", onError);
          resolve(s);
        });
        const onError = (err: Error) => {
          reject(err);
        };
        s.once("error", onError);
      });
      const addr = server.address() as AddressInfo | string | null;
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      return { server, port: actualPort };
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EADDRINUSE" && code !== "EACCES") {
        throw err;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("无法绑定本地端口启动服务");
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) return;

  mainWindow = new BrowserWindow({
    title: `${APP_NAME} — 个人数字助理与数字记忆底座`,
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#09090b",
    icon: loadBrandIcon(process.platform === "win32"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!consoleUrl || url.startsWith(consoleUrl)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
  });

  mainWindow.on("close", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow?.hide();
    if (!hasShownTrayHint && tray && process.platform === "win32") {
      hasShownTrayHint = true;
      try {
        tray.displayBalloon({
          title: APP_NAME,
          content: "CyberStar 已最小化到系统托盘，后台持续守护中。点击托盘图标可随时恢复窗口。",
        });
      } catch {
        // Ignore balloon errors on unsupported shells
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.once("ready-to-show", () => {
    if (!START_HIDDEN && !SMOKE_TEST) {
      mainWindow?.show();
    }
  });

  if (consoleUrl) {
    void mainWindow.loadURL(consoleUrl);
  }
}

function refreshTrayMenu(): void {
  if (!tray || !runtime) return;
  const dataDir = runtime.dataDir;
  const autostart = getDesktopAutostartStatus(dataDir);
  const pendingDrafts = runtime.storage.getCopilotDraftCounts().pending;
  const focus = runtime.copilot.getFocusState();
  const statusLabel = focus.active
    ? focus.reason === "manual"
      ? `专注静音中（剩余约 ${focus.remainingMinutes} 分钟）`
      : focus.reason === "weekend"
        ? "周末免打扰中"
        : "非工作时段免打扰中"
    : pendingDrafts > 0
      ? `待确认飞书草稿：${pendingDrafts} 条`
      : "后台守护运行中";

  tray.setToolTip(`${APP_NAME} v${CYBERSTAR_VERSION} · ${statusLabel}`);
  const menu = Menu.buildFromTemplate([
    { label: `${APP_NAME} v${CYBERSTAR_VERSION}`, enabled: false },
    { label: statusLabel, enabled: false },
    { type: "separator" },
    {
      label: "打开控制面板",
      click: () => showMainWindow(),
    },
    {
      label: "立即扫描飞书未读",
      click: () => {
        if (!runtime) return;
        void runtime.copilot.scanUnreadMessages().catch((err) => {
          console.error("[Desktop] 手动扫描失败：", err);
        });
      },
    },
    {
      label: focus.reason === "manual" ? `专注静音中（剩余 ${focus.remainingMinutes}m）` : "专注静音",
      submenu: [
        {
          label: "专注静音 1 小时",
          click: () => {
            runtime?.copilot.setFocusMute(60);
            refreshTrayMenu();
          },
        },
        {
          label: "专注静音 2 小时",
          click: () => {
            runtime?.copilot.setFocusMute(120);
            refreshTrayMenu();
          },
        },
        { type: "separator" },
        {
          label: "解除专注静音",
          enabled: focus.reason === "manual",
          click: () => {
            runtime?.copilot.setFocusMute(0);
            refreshTrayMenu();
          },
        },
      ],
    },
    {
      label: `在系统浏览器中打开 (${consoleUrl.replace(/^http:\/\//, "")})`,
      click: () => {
        if (consoleUrl) void shell.openExternal(consoleUrl);
      },
    },
    {
      label: "打开本地数据与日志目录",
      click: () => {
        void shell.openPath(dataDir);
      },
    },
    { type: "separator" },
    {
      label: "开机自动启动",
      type: "checkbox",
      checked: autostart.autostartInstalled,
      enabled: autostart.autostartSupported && app.isPackaged,
      click: (item) => {
        try {
          setDesktopAutostart(dataDir, item.checked);
        } catch (err) {
          console.error("[Desktop] 设置开机自启失败：", err);
          refreshTrayMenu();
        }
      },
    },
    {
      label: updater ? updater.getMenuLabel() : "检查更新...",
      click: () => {
        updater?.handleMenuClick();
      },
    },
    { type: "separator" },
    {
      label: "退出 CyberStar",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray(): void {
  if (tray) return;
  tray = new Tray(loadTrayIcon());
  tray.on("click", () => showMainWindow());
  tray.on("double-click", () => showMainWindow());
  refreshTrayMenu();
}

async function shutdownAll(): Promise<void> {
  if (cleanupStarted) return;
  cleanupStarted = true;

  if (unsubscribeBus) {
    try {
      unsubscribeBus();
    } catch {
      // Ignore
    }
    unsubscribeBus = null;
  }

  if (updater) {
    updater.dispose();
    updater = null;
  }

  if (tray) {
    try {
      tray.destroy();
    } catch {
      // Ignore
    }
    tray = null;
  }

  if (httpServer) {
    const serverRef = httpServer;
    httpServer = null;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      try {
        serverRef.close(() => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  if (runtime) {
    const rtRef = runtime;
    runtime = null;
    try {
      await rtRef.stop();
    } catch (err) {
      console.error("[Desktop] 停止 Runtime 时出错：", err);
    }
  }
}

// Enforce single instance (second launch restores existing window)
const gotLock = SMOKE_TEST ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setAppUserModelId("com.cyberstar.desktop");

  app.on("second-instance", () => {
    showMainWindow();
  });

  app.on("window-all-closed", () => {
    // Keep alive in system tray until user explicitly chooses "退出 CyberStar"
  });

  app.on("activate", () => {
    showMainWindow();
  });

  app.on("before-quit", (event) => {
    isQuitting = true;
    if (!cleanupStarted) {
      event.preventDefault();
      void shutdownAll().finally(() => {
        app.exit(0);
      });
    }
  });

  app.whenReady().then(async () => {
    try {
      const dataDir = resolveDesktopDataDir();
      attachFileLogger(resolveLogPath(dataDir));
      const secretCipher = createElectronSecretCipher();

      const rt = new CyberStarRuntime({ dataDir, secretCipher });
      runtime = rt;
      await rt.start();

      const hApp = createApp(rt, {
        desktopService: {
          getStatus: () => getDesktopAutostartStatus(rt.dataDir),
          setAutostart: (enabled: boolean) => setDesktopAutostart(rt.dataDir, enabled),
        },
      });

      const cfgHost = rt.configManager.config.server.host || "127.0.0.1";
      const bindHost = cfgHost === "0.0.0.0" || cfgHost === "::" ? "127.0.0.1" : cfgHost;
      const preferredPort = rt.configManager.config.server.port || 8787;
      const bound = await bindHttpServer(hApp.fetch, cfgHost, preferredPort);
      httpServer = bound.server;
      consoleUrl = `http://${bindHost}:${bound.port}`;
      console.log(`[Desktop] CyberStar v${CYBERSTAR_VERSION} started at ${consoleUrl} (dataDir=${dataDir})`);

      unsubscribeBus = rt.bus.subscribe((msg) => {
        if (msg.type === "copilot") {
          refreshTrayMenu();
        }
      });

      updater = new DesktopUpdater({
        currentVersion: CYBERSTAR_VERSION,
        getParentWindow: () => mainWindow,
        onStateChange: () => refreshTrayMenu(),
        onBeforeInstall: () => {
          isQuitting = true;
        },
      });

      createTray();
      createMainWindow();
      updater.startSchedule({ disabled: SMOKE_TEST });

      if (SMOKE_TEST) {
        const res = await fetch(`${consoleUrl}/api/overview`);
        const ov = (await res.json()) as {
          version?: string;
          plugins?: unknown[];
          secretEncryptionActive?: boolean;
          secretEncryptionBackend?: string;
        };
        console.log(
          `DESKTOP_SMOKE_OK status=${res.status} version=${ov.version ?? ""} plugins=${ov.plugins?.length ?? 0} port=${bound.port} secretEnc=${Boolean(ov.secretEncryptionActive)} backend=${ov.secretEncryptionBackend ?? "none"}`,
        );
        isQuitting = true;
        await shutdownAll();
        app.exit(res.status === 200 ? 0 : 1);
      }
    } catch (err) {
      console.error("[Desktop] 启动失败：", err);
      if (!SMOKE_TEST) {
        dialog.showErrorBox(
          `${APP_NAME} 启动失败`,
          err instanceof Error ? err.message : String(err),
        );
      }
      isQuitting = true;
      await shutdownAll();
      app.exit(1);
    }
  });
}
