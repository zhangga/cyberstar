import path from "node:path";
import { ConfigManager, loadDotenv, resolveDataDir } from "./config.js";
import { AITriageClient } from "./core/ai.js";
import { EventBus } from "./core/bus.js";
import { FeishuClient } from "./core/feishu.js";
import { FeishuUserClient } from "./core/feishuUser.js";
import { FeishuWebSender } from "./core/feishuWebSender.js";
import { LinkResolverService } from "./core/linkResolver.js";
import { MemoryCore } from "./core/memory.js";
import { PluginManager } from "./core/plugin.js";
import { ProfileDistiller } from "./core/profileDistiller.js";
import { LocalProjectIndex } from "./core/projectIndex.js";
import { ProjectInvestigator } from "./core/projectInvestigator.js";
import { AiCommandRunner } from "./core/aiCommandRunner.js";
import { NOOP_SECRET_CIPHER, type SecretCipher } from "./core/secretStore.js";
import { resolveLogPath, rotateLogFile } from "./core/serviceManager.js";
import { FeishuCopilotPlugin } from "./plugins/feishuCopilot.js";
import { MacWeChatWatcherPlugin } from "./plugins/macWechat.js";
import { MeegoAgentPlugin } from "./plugins/meegoAgent.js";
import { Storage } from "./storage.js";

export const CYBERSTAR_VERSION = "0.1.0";

export class CyberStarRuntime {
  readonly dataDir: string;
  readonly secretCipher: SecretCipher;
  readonly storage: Storage;
  readonly configManager: ConfigManager;
  readonly feishu: FeishuClient;
  readonly feishuUser: FeishuUserClient;
  readonly feishuWebSender: FeishuWebSender;
  readonly ai: AITriageClient;
  readonly bus: EventBus;
  readonly projects: LocalProjectIndex;
  readonly investigator: ProjectInvestigator;
  readonly linkResolver: LinkResolverService;
  readonly aiCommands: AiCommandRunner;
  readonly memory: MemoryCore;
  readonly profileDistiller: ProfileDistiller;
  readonly plugins: PluginManager;
  readonly copilot: FeishuCopilotPlugin;
  readonly meegoAgent: MeegoAgentPlugin;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private briefingTimer: ReturnType<typeof setInterval> | null = null;
  private briefingRun?: Promise<void>;
  private gitTimer?: ReturnType<typeof setInterval>;
  private gitRun?: Promise<void>;

  constructor(opts: { dataDir?: string; loadEnv?: boolean; secretCipher?: SecretCipher } = {}) {
    const shouldLoadEnv = opts.loadEnv ?? !process.env.VITEST;
    if (shouldLoadEnv) {
      loadDotenv(path.resolve(process.cwd(), ".env"));
    }
    this.dataDir = resolveDataDir(opts.dataDir);
    this.secretCipher = opts.secretCipher ?? NOOP_SECRET_CIPHER;
    this.storage = new Storage(path.join(this.dataDir, "cyberstar.db"));
    this.configManager = new ConfigManager(this.storage, this.secretCipher);
    this.feishu = new FeishuClient(() => this.configManager.config.feishu);
    this.feishuUser = new FeishuUserClient(
      () => this.configManager.config.feishu,
      this.storage,
      this.secretCipher,
    );
    this.feishuWebSender = new FeishuWebSender(
      this.dataDir,
      () => this.configManager.config.feishuCopilot,
      () => this.configManager.config.feishu.domain,
    );
    this.ai = new AITriageClient(() => this.configManager.config.ai);
    this.bus = new EventBus(this.configManager, this.storage, this.feishu, this.ai);
    this.bus.subscribe(({ type, data }) => {
      const config = this.configManager.config;
      if (!config.memory.enabled || !data || typeof data !== "object") return;
      const { command, proposal, action } = data as {
        command?: import("../shared/schemas.js").AiCommandRecord;
        proposal?: import("../shared/schemas.js").MeegoProposalRecord;
        action?: string;
      };
      if ((type === "ai_command" && command && config.ui.mode === "developer" && this.storage.matters.observeCommand(command)) ||
          (type === "meego" && config.extensions.bytedance && action === "analyzed" && proposal && this.storage.matters.observeProposal(proposal))) {
        this.bus.emit({ type: "memory", data: { event: "matter_progress" } });
      }
    });
    this.projects = new LocalProjectIndex(this.storage, this.bus, () => this.configManager.config.memory.enabled);
    this.investigator = new ProjectInvestigator(this.configManager, this.storage, this.projects);
    this.linkResolver = new LinkResolverService(
      () => this.configManager.config.ai,
      () => this.configManager.config.aiCommand,
      this.storage,
      () => this.configManager.config.extensions,
    );
    this.aiCommands = new AiCommandRunner(
      this.configManager,
      this.storage,
      this.bus,
      this.feishu,
      this.projects,
    );
    this.aiCommands.setUserIdentityProvider(() => {
      const auth = this.feishuUser.getSafeStatus();
      return {
        userName: auth.userName,
        openId: auth.openId,
        email: auth.email,
      };
    });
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
      this.linkResolver,
      this.projects,
    );

    this.profileDistiller = new ProfileDistiller(
      this.configManager,
      this.storage,
      this.ai,
      this.feishuUser,
      this.bus,
      this.projects,
      () => this.copilot.resolveBotOpenIdSafe(),
    );
    this.copilot.setProfileDistiller(this.profileDistiller);

    this.meegoAgent = new MeegoAgentPlugin(
      this.configManager,
      this.storage,
      this.bus,
      this.feishu,
      this.ai,
      this.projects,
      this.investigator,
      this.linkResolver,
    );

    this.copilot.registerCardActionHandler("meego_", (ctx) =>
      this.meegoAgent.handleCardAction(ctx),
    );

    this.plugins.register(
      new MacWeChatWatcherPlugin(this.configManager, this.storage, this.bus),
    );
    this.plugins.register(this.copilot);
    this.plugins.register(this.meegoAgent);
  }

  runMaintenance(opts: {
    logMaxBytes?: number;
    logMaxBackups?: number;
    eventsMaxRows?: number;
    eventsRetentionDays?: number;
    aiCommandsMaxRows?: number;
    aiCommandsRetentionDays?: number;
  } = {}): {
    logRotated: boolean;
    deletedDrafts: number;
    deletedEvents: number;
    deletedAiCommands: number;
  } {
    let logRotated = false;
    try {
      logRotated = rotateLogFile(resolveLogPath(this.dataDir), {
        maxBytes: opts.logMaxBytes,
        maxBackups: opts.logMaxBackups,
      }).rotated;
    } catch {
      // Non-fatal
    }

    const { deletedDrafts } = this.copilot.pruneExpiredDrafts();
    const deletedEvents = this.storage.pruneOldEvents({
      maxRows: opts.eventsMaxRows,
      retentionDays: opts.eventsRetentionDays,
    });
    const deletedAiCommands = this.storage.pruneOldAiCommands({
      maxRows: opts.aiCommandsMaxRows,
      retentionDays: opts.aiCommandsRetentionDays,
    });
    this.storage.pruneOldImageCache();
    this.storage.pruneOldLinkCache();
    if (this.meegoAgent.isAvailable()) this.storage.pruneOldMeegoProposals();
    this.storage.activity.prune();
    this.storage.checkpointWal();

    if (logRotated || deletedDrafts > 0 || deletedEvents > 0 || deletedAiCommands > 0) {
      console.log(
        `[CyberStar][maintenance] logRotated=${logRotated} deletedDrafts=${deletedDrafts} deletedEvents=${deletedEvents} deletedAiCommands=${deletedAiCommands}`,
      );
    }

    return { logRotated, deletedDrafts, deletedEvents, deletedAiCommands };
  }

  async checkMatterProjects(shouldStop = () => false): Promise<void> {
    const enabled = () => !shouldStop() && this.configManager.config.memory.enabled &&
      this.configManager.config.ui.mode === "developer";
    if (!enabled()) return;
    for (const id of this.storage.matters.watchedProjects()) {
      if (!enabled()) return;
      const project = this.storage.getLocalProject(id);
      if (!project?.enabled) continue;
      const commits = await this.projects.recentGitCommits(project);
      if (!enabled() || !this.storage.getLocalProject(id)?.enabled) continue;
      if (this.storage.matters.observeGit(project, commits)) {
        this.bus.emit({ type: "memory", data: { event: "matter_progress" } });
      }
    }
  }

  async start(): Promise<void> {
    try {
      this.runMaintenance();
    } catch {
      // Non-fatal startup maintenance error
    }
    if (!this.maintenanceTimer) {
      this.maintenanceTimer = setInterval(() => {
        try {
          this.runMaintenance();
        } catch {
          // Non-fatal periodic maintenance error
        }
      }, 60 * 60_000);
      this.maintenanceTimer.unref?.();
    }
    await this.plugins.startAll();
    if (!this.gitTimer) {
      const scan = () => {
        this.gitRun ??= this.checkMatterProjects(() => !this.gitTimer)
          .catch(() => console.warn("[CyberStar] 未能检查托管事项的本地提交，将在下次重试"))
          .finally(() => { this.gitRun = undefined; });
      };
      this.gitTimer = setInterval(scan, 5 * 60_000);
      this.gitTimer.unref?.();
      scan();
    }
    // Local commitments are useful even without a successful unread-message scan.
    if (!this.briefingTimer) {
      const tick = () => {
        const cfg = this.configManager.config.memory;
        if (this.briefingRun || !cfg.enabled || !(cfg.morningBriefingEnabled || cfg.dailyRecapEnabled) ||
            this.copilot.getFocusState().active) return;
        this.briefingRun = Promise.allSettled([
          this.memory.maybeRunScheduledMorningBriefing({
            loadTodayEvents: () => this.copilot.loadUpcomingCalendarEventsSafe(1),
            shouldDefer: () => !this.briefingTimer || this.copilot.getFocusState().active,
          }),
          this.memory.maybeRunScheduledDailyRecap(),
        ]).then(results => {
          if (results.some(result => result.status === "rejected")) console.warn("[CyberStar] 晨报或复盘推送失败，将在推送时段内重试");
        }).finally(() => { this.briefingRun = undefined; });
      };
      this.briefingTimer = setInterval(tick, 60_000);
      this.briefingTimer.unref?.();
      tick();
    }
  }

  async stop(): Promise<void> {
    if (this.gitTimer) clearInterval(this.gitTimer);
    this.gitTimer = undefined;
    await this.gitRun;
    if (this.briefingTimer) clearInterval(this.briefingTimer);
    this.briefingTimer = null;
    await this.briefingRun;
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.profileDistiller.cancelActiveJob();
    await this.plugins.stopAll();
    await this.aiCommands.shutdown();
    await this.copilot.shutdown();
    this.storage.checkpointWal();
    this.storage.close();
  }
}
