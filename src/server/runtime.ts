import path from "node:path";
import { ConfigManager, loadDotenv, resolveDataDir } from "./config.js";
import { AITriageClient } from "./core/ai.js";
import { EventBus } from "./core/bus.js";
import { FeishuClient } from "./core/feishu.js";
import { FeishuUserClient } from "./core/feishuUser.js";
import { FeishuWebSender } from "./core/feishuWebSender.js";
import { MemoryCore } from "./core/memory.js";
import { PluginManager } from "./core/plugin.js";
import { LocalProjectIndex } from "./core/projectIndex.js";
import { ProjectInvestigator } from "./core/projectInvestigator.js";
import { AiCommandRunner } from "./core/aiCommandRunner.js";
import { FeishuCopilotPlugin } from "./plugins/feishuCopilot.js";
import { MacWeChatWatcherPlugin } from "./plugins/macWechat.js";
import { Storage } from "./storage.js";

export const CYBERSTAR_VERSION = "0.1.0";

export class CyberStarRuntime {
  readonly dataDir: string;
  readonly storage: Storage;
  readonly configManager: ConfigManager;
  readonly feishu: FeishuClient;
  readonly feishuUser: FeishuUserClient;
  readonly feishuWebSender: FeishuWebSender;
  readonly ai: AITriageClient;
  readonly bus: EventBus;
  readonly projects: LocalProjectIndex;
  readonly investigator: ProjectInvestigator;
  readonly aiCommands: AiCommandRunner;
  readonly memory: MemoryCore;
  readonly plugins: PluginManager;
  readonly copilot: FeishuCopilotPlugin;

  constructor(opts: { dataDir?: string; loadEnv?: boolean } = {}) {
    const shouldLoadEnv = opts.loadEnv ?? !process.env.VITEST;
    if (shouldLoadEnv) {
      loadDotenv(path.resolve(process.cwd(), ".env"));
    }
    this.dataDir = resolveDataDir(opts.dataDir);
    this.storage = new Storage(path.join(this.dataDir, "cyberstar.db"));
    this.configManager = new ConfigManager(this.storage);
    this.feishu = new FeishuClient(() => this.configManager.config.feishu);
    this.feishuUser = new FeishuUserClient(() => this.configManager.config.feishu, this.storage);
    this.feishuWebSender = new FeishuWebSender(
      this.dataDir,
      () => this.configManager.config.feishuCopilot,
      () => this.configManager.config.feishu.domain,
    );
    this.ai = new AITriageClient(() => this.configManager.config.ai);
    this.bus = new EventBus(this.configManager, this.storage, this.feishu, this.ai);
    this.projects = new LocalProjectIndex(this.storage, this.bus);
    this.investigator = new ProjectInvestigator(this.configManager, this.storage, this.projects);
    this.aiCommands = new AiCommandRunner(
      this.configManager,
      this.storage,
      this.bus,
      this.feishu,
      this.projects,
    );
    this.memory = new MemoryCore(
      this.configManager,
      this.storage,
      this.ai,
      this.feishu,
      this.bus,
      this.projects,
    );
    this.plugins = new PluginManager();

    this.copilot = new FeishuCopilotPlugin(
      this.configManager,
      this.storage,
      this.bus,
      this.feishu,
      this.feishuUser,
      this.feishuWebSender,
      this.ai,
      this.memory,
      this.investigator,
      this.aiCommands,
    );

    this.plugins.register(
      new MacWeChatWatcherPlugin(this.configManager, this.storage, this.bus),
    );
    this.plugins.register(this.copilot);
  }

  async start(): Promise<void> {
    await this.plugins.startAll();
  }

  async stop(): Promise<void> {
    await this.plugins.stopAll();
    await this.aiCommands.shutdown();
    await this.copilot.shutdown();
    this.storage.close();
  }
}
