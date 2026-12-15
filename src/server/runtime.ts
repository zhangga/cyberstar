import path from "node:path";
import { ConfigManager, loadDotenv, resolveDataDir } from "./config.js";
import { AITriageClient } from "./core/ai.js";
import { EventBus } from "./core/bus.js";
import { FeishuClient } from "./core/feishu.js";
import { PluginManager } from "./core/plugin.js";
import { AttendanceGuardPlugin } from "./plugins/attendanceGuard.js";
import { FeishuCopilotPlugin } from "./plugins/feishuCopilot.js";
import { MacWeChatWatcherPlugin } from "./plugins/macWechat.js";
import { Storage } from "./storage.js";

export const CYBERSTAR_VERSION = "0.1.0";

export class CyberStarRuntime {
  readonly dataDir: string;
  readonly storage: Storage;
  readonly configManager: ConfigManager;
  readonly feishu: FeishuClient;
  readonly ai: AITriageClient;
  readonly bus: EventBus;
  readonly plugins: PluginManager;

  constructor(opts: { dataDir?: string } = {}) {
    loadDotenv(path.resolve(process.cwd(), ".env"));
    this.dataDir = resolveDataDir(opts.dataDir);
    this.storage = new Storage(path.join(this.dataDir, "cyberstar.db"));
    this.configManager = new ConfigManager(this.storage);
    this.feishu = new FeishuClient(() => this.configManager.config.feishu);
    this.ai = new AITriageClient(() => this.configManager.config.ai);
    this.bus = new EventBus(this.configManager, this.storage, this.feishu, this.ai);
    this.plugins = new PluginManager();

    this.plugins.register(
      new MacWeChatWatcherPlugin(this.configManager, this.storage, this.bus),
    );
    this.plugins.register(
      new FeishuCopilotPlugin(this.configManager, this.storage, this.bus),
    );
    this.plugins.register(
      new AttendanceGuardPlugin(this.configManager, this.storage, this.bus),
    );
  }

  async start(): Promise<void> {
    await this.plugins.startAll();
  }

  async stop(): Promise<void> {
    await this.plugins.stopAll();
    this.storage.close();
  }
}
