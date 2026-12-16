import { app, dialog, shell, type BrowserWindow } from "electron";
import updaterPkg, { type ProgressInfo, type UpdateInfo } from "electron-updater";

const { autoUpdater } = updaterPkg;

export const GITHUB_RELEASES_URL = "https://github.com/zhangga/cyberstar/releases/latest";

export type DesktopUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export interface DesktopUpdateSnapshot {
  status: DesktopUpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  progressPercent: number;
  error: string | null;
}

export class DesktopUpdater {
  private status: DesktopUpdateStatus = "idle";
  private latestVersion: string | null = null;
  private progressPercent = 0;
  private error: string | null = null;
  private manualCheckInFlight = false;
  private promptedVersion: string | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;

  constructor(
    private readonly opts: {
      currentVersion: string;
      getParentWindow: () => BrowserWindow | null;
      onStateChange: () => void;
      onBeforeInstall: () => void;
    },
  ) {}

  getSnapshot(): DesktopUpdateSnapshot {
    return {
      status: this.status,
      currentVersion: this.opts.currentVersion,
      latestVersion: this.latestVersion,
      progressPercent: this.progressPercent,
      error: this.error,
    };
  }

  getMenuLabel(): string {
    switch (this.status) {
      case "checking":
        return "正在检查更新...";
      case "downloading":
        return `下载更新中 v${this.latestVersion ?? ""} (${this.progressPercent}%)...`;
      case "downloaded":
        return `重启并安装新版本 v${this.latestVersion ?? ""}`;
      case "available":
        return `发现新版本 v${this.latestVersion ?? ""}（点击更新）`;
      default:
        return "检查更新...";
    }
  }

  private emit(): void {
    this.opts.onStateChange();
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = {
      info: (...args: unknown[]) => console.log("[Updater]", ...args),
      warn: (...args: unknown[]) => console.warn("[Updater]", ...args),
      error: (...args: unknown[]) => console.error("[Updater]", ...args),
      debug: () => {},
    };

    autoUpdater.on("checking-for-update", () => {
      this.status = "checking";
      this.error = null;
      this.emit();
    });

    autoUpdater.on("update-available", (info: UpdateInfo) => {
      const manual = this.manualCheckInFlight;
      this.manualCheckInFlight = false;
      this.status = "available";
      this.latestVersion = info.version;
      this.error = null;
      this.emit();

      if (manual || this.promptedVersion !== info.version) {
        this.promptedVersion = info.version;
        void this.promptUpdateAvailable(info.version);
      }
    });

    autoUpdater.on("update-not-available", () => {
      const manual = this.manualCheckInFlight;
      this.manualCheckInFlight = false;
      this.status = "idle";
      this.error = null;
      this.emit();

      if (manual) {
        void this.showMessageBox({
          type: "info",
          title: "检查更新",
          message: `当前已是最新版本 (v${this.opts.currentVersion})`,
          buttons: ["确定"],
        });
      }
    });

    autoUpdater.on("download-progress", (progress: ProgressInfo) => {
      this.status = "downloading";
      this.progressPercent = Math.max(0, Math.min(100, Math.round(progress.percent)));
      this.emit();
    });

    autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      this.status = "downloaded";
      this.latestVersion = info.version;
      this.progressPercent = 100;
      this.error = null;
      this.emit();
      void this.promptInstallDownloaded(info.version);
    });

    autoUpdater.on("error", (err: Error) => {
      const manual = this.manualCheckInFlight;
      this.manualCheckInFlight = false;
      const msg = err?.message || String(err);
      console.error("[Updater] error:", msg);

      // Keep tray clean on silent background check failures (e.g. offline/firewall)
      this.status = manual ? "error" : "idle";
      this.error = msg;
      this.emit();

      if (manual) {
        void this.showMessageBox({
          type: "warning",
          title: "更新检查失败",
          message: "暂时无法完成自动更新检查",
          detail: `${msg}\n\n你也可以直接前往 GitHub Releases 页面下载最新版安装包。`,
          buttons: ["打开 Releases 页面", "关闭"],
          defaultId: 0,
          cancelId: 1,
        }).then((res) => {
          if (res.response === 0) {
            void shell.openExternal(GITHUB_RELEASES_URL);
          }
        });
      }
    });
  }

  private async showMessageBox(
    options: Electron.MessageBoxOptions,
  ): Promise<Electron.MessageBoxReturnValue> {
    const win = this.opts.getParentWindow();
    if (win && !win.isDestroyed() && win.isVisible()) {
      return dialog.showMessageBox(win, options);
    }
    return dialog.showMessageBox(options);
  }

  private async promptUpdateAvailable(version: string): Promise<void> {
    const res = await this.showMessageBox({
      type: "info",
      title: "发现 CyberStar 新版本",
      message: `检测到新版本 v${version}（当前 v${this.opts.currentVersion}）`,
      detail:
        process.platform === "darwin"
          ? "macOS 若未配置开发者签名，自动安装可能被系统拦截；如遇失败可点击「打开 Releases 页面」下载新版 .dmg 覆盖安装（用户记忆与配置不会丢失）。"
          : "点击「立即下载更新」将在后台下载安装包，完成后提示重启升级（用户记忆与配置不会丢失）。",
      buttons: ["立即下载更新", "打开 Releases 页面", "稍后再说"],
      defaultId: 0,
      cancelId: 2,
    });

    if (res.response === 0) {
      this.status = "downloading";
      this.progressPercent = 0;
      this.emit();
      try {
        await autoUpdater.downloadUpdate();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.status = "available";
        this.error = msg;
        this.emit();
        const fallback = await this.showMessageBox({
          type: "warning",
          title: "自动下载更新失败",
          message: `无法在应用内下载 v${version}`,
          detail: `${msg}\n\n请前往 GitHub Releases 页面手动下载覆盖安装。`,
          buttons: ["打开 Releases 页面", "关闭"],
          defaultId: 0,
          cancelId: 1,
        });
        if (fallback.response === 0) {
          void shell.openExternal(GITHUB_RELEASES_URL);
        }
      }
    } else if (res.response === 1) {
      void shell.openExternal(GITHUB_RELEASES_URL);
    }
  }

  private async promptInstallDownloaded(version: string): Promise<void> {
    const res = await this.showMessageBox({
      type: "info",
      title: "新版本已就绪",
      message: `CyberStar v${version} 已下载完成`,
      detail: "是否立即重启应用完成升级？（你的本地记忆、配置与登录状态会自动保留）",
      buttons: ["立即重启安装", "稍后退出时安装"],
      defaultId: 0,
      cancelId: 1,
    });
    if (res.response === 0) {
      this.installDownloadedUpdate();
    }
  }

  installDownloadedUpdate(): void {
    if (this.status !== "downloaded") return;
    this.opts.onBeforeInstall();
    autoUpdater.quitAndInstall(false, true);
  }

  startSchedule(opts: { disabled?: boolean } = {}): void {
    if (opts.disabled || !app.isPackaged) return;
    this.ensureInitialized();

    // First silent background check 15s after launch
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.checkForUpdates(false);
    }, 15_000);
    this.startupTimer.unref?.();

    // Periodic silent check every 6 hours
    this.periodicTimer = setInterval(() => {
      void this.checkForUpdates(false);
    }, 6 * 60 * 60_000);
    this.periodicTimer.unref?.();
  }

  async checkForUpdates(manual: boolean): Promise<void> {
    if (!app.isPackaged) {
      if (manual) {
        const res = await this.showMessageBox({
          type: "info",
          title: "检查更新",
          message: `当前处于 Electron 开发模式 (v${this.opts.currentVersion})`,
          detail: "应用内自动更新仅在安装的正式桌面版中启用；你也可以直接前往 GitHub Releases 查看发布版本。",
          buttons: ["打开 Releases 页面", "确定"],
          defaultId: 1,
          cancelId: 1,
        });
        if (res.response === 0) {
          void shell.openExternal(GITHUB_RELEASES_URL);
        }
      }
      return;
    }

    if (this.status === "checking" || this.status === "downloading") {
      return;
    }
    this.ensureInitialized();
    this.manualCheckInFlight = manual;
    try {
      await autoUpdater.checkForUpdates();
    } catch {
      // Handled by autoUpdater "error" event listener
    }
  }

  handleMenuClick(): void {
    if (this.status === "downloaded") {
      this.installDownloadedUpdate();
      return;
    }
    if (this.status === "available" && this.latestVersion) {
      void this.promptUpdateAvailable(this.latestVersion);
      return;
    }
    if (this.status === "checking" || this.status === "downloading") {
      return;
    }
    void this.checkForUpdates(true);
  }

  dispose(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }
}
