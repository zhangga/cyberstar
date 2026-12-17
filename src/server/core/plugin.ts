import type { PluginInfo, PluginMaturity, PluginState } from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import type { Storage } from "../storage.js";
import type { EventBus } from "./bus.js";

export function currentPlatformName(): "darwin" | "windows" | "linux" {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export abstract class BasePlugin {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly description: string;
  readonly platforms: string[] = ["darwin", "windows", "linux"];
  readonly maturity: PluginMaturity = "active";

  state: PluginState = "stopped";
  statusMessage = "";
  lastHeartbeat: string | null = null;
  lastError: string | null = null;
  stats: Record<string, unknown> = {};

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(
    protected readonly configManager: ConfigManager,
    protected readonly storage: Storage,
    protected readonly bus: EventBus,
  ) {}

  abstract isEnabled(): boolean;
  abstract setEnabled(enabled: boolean): void;
  protected abstract runLoop(signal: AbortSignal): Promise<void>;

  isAvailable(): boolean {
    return true;
  }

  supportsCurrentPlatform(): boolean {
    return this.platforms.includes(currentPlatformName());
  }

  protected touchHeartbeat(): void {
    this.lastHeartbeat = new Date().toISOString();
  }

  private runLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.catch(() => {}).then(fn);
    this.lifecycleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async start(): Promise<void> {
    return this.runLifecycle(async () => {
      if (this.maturity === "planned") {
        this.state = "planned";
        if (!this.statusMessage) {
          this.statusMessage = "扩展骨架已就绪，下一阶段接入";
        }
        return;
      }

      if (!this.isEnabled()) {
        this.state = "stopped";
        this.statusMessage = "已关闭";
        return;
      }

      if (!this.supportsCurrentPlatform()) {
        this.state = "standby";
        this.statusMessage = `当前系统为 ${currentPlatformName()}，该插件仅在 ${this.platforms.join(", ")} 主动运行`;
        return;
      }

      if (this.running) return;
      this.running = true;
      this.lastError = null;
      this.state = "running";
      this.statusMessage = "运行中";
      const controller = new AbortController();
      this.abortController = controller;
      const signal = controller.signal;

      this.loopPromise = (async () => {
        try {
          await this.runLoop(signal);
        } catch (err) {
          if (!signal.aborted && this.abortController === controller) {
            this.state = "error";
            this.lastError = err instanceof Error ? err.message : String(err);
            this.statusMessage = `运行异常：${this.lastError}`;
          }
        } finally {
          if (this.abortController === controller) {
            this.running = false;
            if (this.state === "running") {
              this.state = "stopped";
            }
          }
        }
      })();
    });
  }

  async stop(): Promise<void> {
    return this.runLifecycle(async () => {
      const controller = this.abortController;
      controller?.abort();
      if (this.loopPromise) {
        await this.loopPromise.catch(() => {});
        if (this.abortController === controller) {
          this.loopPromise = null;
        }
      }
      if (this.abortController === controller) {
        this.running = false;
        this.abortController = null;
      }
      if (this.maturity === "planned") {
        this.state = "planned";
      } else {
        this.state = "stopped";
        this.statusMessage = "已停止";
      }
    });
  }

  info(): PluginInfo {
    return {
      id: this.id,
      name: this.name,
      description: this.description,
      platforms: [...this.platforms],
      maturity: this.maturity,
      enabled: this.isEnabled(),
      state: this.state,
      statusMessage: this.statusMessage,
      lastHeartbeat: this.lastHeartbeat,
      lastError: this.lastError,
      stats: { ...this.stats },
    };
  }
}

export class PluginManager {
  private readonly plugins = new Map<string, BasePlugin>();

  register(plugin: BasePlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  get(pluginId: string): BasePlugin | undefined {
    const plugin = this.plugins.get(pluginId);
    return plugin?.isAvailable() ? plugin : undefined;
  }

  listInfo(): PluginInfo[] {
    return Array.from(this.plugins.values()).filter((p) => p.isAvailable()).map((p) => p.info());
  }

  async startAll(): Promise<void> {
    for (const plugin of this.plugins.values()) {
      if (plugin.isAvailable()) await plugin.start();
    }
  }

  async stopAll(): Promise<void> {
    for (const plugin of this.plugins.values()) {
      await plugin.stop();
    }
  }

  async toggle(pluginId: string, enabled: boolean): Promise<PluginInfo> {
    const plugin = this.get(pluginId);
    if (!plugin) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    plugin.setEnabled(enabled);
    if (enabled) {
      await plugin.start();
    } else {
      await plugin.stop();
    }
    return plugin.info();
  }

  async restart(pluginId: string): Promise<PluginInfo> {
    const plugin = this.get(pluginId);
    if (!plugin) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    await plugin.stop();
    if (plugin.isEnabled()) {
      await plugin.start();
    }
    return plugin.info();
  }
}
