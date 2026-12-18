import type {
  MeegoAgentConfig,
  MeegoProposalEvidence,
  MeegoProposalRecord,
  MeegoScanRunResult,
  MeegoStatusResponse,
} from "../../shared/schemas.js";
import { applyAiGeneratedTag } from "../../shared/replyTag.js";
import type { ConfigManager } from "../config.js";
import type { AITriageClient } from "../core/ai.js";
import type { EventBus } from "../core/bus.js";
import { FeishuClient } from "../core/feishu.js";
import { extractLinksFromText } from "../core/feishuUser.js";
import {
  formatResolvedLinksPromptBlock,
  selectAutoResolvableLinks,
  type LinkResolverService,
} from "../core/linkResolver.js";
import {
  BytedcliMeegoClient,
  computeMeegoSourceFingerprint,
  getSystemIdleMinutes,
  isClosedWorkItemStatus,
  type MeegoAuthStatus,
  type MeegoCommentItem,
  type MeegoProviderClient,
  type MeegoSpaceInfo,
  type MeegoWorkItemCandidate,
  type MeegoWorkItemDetail,
} from "../core/meegoClient.js";
import { extractSearchKeywords } from "../core/memory.js";
import { BasePlugin } from "../core/plugin.js";
import type { LocalProjectIndex } from "../core/projectIndex.js";
import type { ProjectInvestigator } from "../core/projectInvestigator.js";
import type { Storage } from "../storage.js";

const LAST_SCAN_AT_KV = "meego_agent_last_scan_at";
const LAST_SCAN_SUMMARY_KV = "meego_agent_last_scan_summary";
const LAST_MORNING_PUSH_DATE_KV = "meego_agent_last_morning_push_date";
const LOOP_TICK_MS = 60_000;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseClockMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = String(hhmm ?? "")
    .trim()
    .match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const h = Number.parseInt(m[1], 10);
  const min = Number.parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

function localDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function startOfLocalDayIso(d = new Date()): string {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).toISOString();
}

/**
 * Determine whether `now` falls inside the configured idle/night schedule window.
 * Supports cross-midnight windows such as 23:00 -> 07:30 as well as same-day windows.
 */
export function isInsideMeegoScheduleWindow(
  windowStart: string,
  windowEnd: string,
  now: Date = new Date(),
): boolean {
  const startMin = parseClockMinutes(windowStart, 23 * 60);
  const endMin = parseClockMinutes(windowEnd, 7 * 60 + 30);
  if (startMin === endMin) return true;
  const curMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

export function isMorningDeliverTimeReached(
  morningDeliverTime: string,
  now: Date = new Date(),
): boolean {
  const targetMin = parseClockMinutes(morningDeliverTime, 9 * 60);
  const curMin = now.getHours() * 60 + now.getMinutes();
  return curMin >= targetMin;
}

function formatCommentLine(c: MeegoCommentItem): string {
  const who = c.authorName || c.authorKey || "同事";
  const when = c.createdAt ? ` (${c.createdAt.slice(0, 16)})` : "";
  return `- ${who}${when}: ${c.content.replace(/\s+/g, " ").slice(0, 260)}`;
}

function isLatestCommentBySelf(
  comments: MeegoCommentItem[],
  auth: Pick<MeegoAuthStatus, "userKey" | "userName">,
): boolean {
  if (comments.length === 0) return false;
  const last = comments[comments.length - 1];
  if (auth.userKey && last.authorKey && last.authorKey === auth.userKey) {
    return true;
  }
  if (auth.userName && last.authorName && last.authorName.trim() === auth.userName.trim()) {
    return true;
  }
  return false;
}

function priorityScoreForCandidate(c: MeegoWorkItemCandidate): number {
  let score = 0;
  if (c.relation === "both") score += 300;
  else if (c.relation === "assigned") score += 200;
  else score += 100;

  const t = `${c.workItemType} ${c.workItemTypeName}`.toLowerCase();
  if (t.includes("issue") || t.includes("缺陷") || t.includes("bug")) score += 40;
  else if (t.includes("story") || t.includes("需求")) score += 20;

  if (c.updatedAt) {
    const ms = Date.parse(c.updatedAt.replace(" ", "T"));
    if (Number.isFinite(ms)) {
      score += Math.min(30, Math.max(0, Math.floor((ms - (Date.now() - 30 * 86_400_000)) / 86_400_000)));
    }
  }
  return score;
}

export interface MeegoCardActionContext {
  actionKind: string;
  actionValue: Record<string, unknown>;
  formValue: Record<string, unknown>;
  cardMessageId: string;
}

export class MeegoAgentPlugin extends BasePlugin {
  readonly id = "meego_agent";
  readonly name = "Meego 主动式分析 Agent";
  readonly description =
    "空闲/夜间自动巡检指派给你与你关注的 Meego 工单，结合本机工程与关联链接做只读分析并生成带证据的评论草稿，晨间或即时通过飞书卡片一键确认追加到评论。";
  override readonly platforms = ["darwin", "windows", "linux"];
  override readonly maturity = "active" as const;

  readonly client: MeegoProviderClient;
  private readonly idleMinutesProvider: () => Promise<number | null>;
  private readonly nowProvider: () => Date;

  private scanInFlight: Promise<MeegoScanRunResult> | null = null;
  private lastIdleMinutes: number | null = null;

  constructor(
    configManager: ConfigManager,
    storage: Storage,
    bus: EventBus,
    private readonly feishu: FeishuClient,
    private readonly ai: AITriageClient,
    private readonly projects: LocalProjectIndex,
    private readonly investigator: ProjectInvestigator,
    private readonly linkResolver: LinkResolverService,
    opts: {
      client?: MeegoProviderClient;
      idleMinutesProvider?: () => Promise<number | null>;
      nowProvider?: () => Date;
    } = {},
  ) {
    super(configManager, storage, bus);
    this.client = opts.client ?? new BytedcliMeegoClient(() => {
      // Recheck at dispatch, including retries after an extension was switched off.
      this.requireExtension();
      return this.getCfg();
    });
    this.idleMinutesProvider = opts.idleMinutesProvider ?? getSystemIdleMinutes;
    this.nowProvider = opts.nowProvider ?? (() => new Date());
  }

  private getCfg(): MeegoAgentConfig {
    return this.configManager.config.meegoAgent;
  }

  private getConsoleUrl(): string {
    const srv = this.configManager.config.server;
    const host = srv.host === "0.0.0.0" ? "127.0.0.1" : srv.host || "127.0.0.1";
    return `http://${host}:${srv.port}/plugins`;
  }

  override isAvailable(): boolean {
    return this.configManager.config.extensions.bytedance;
  }

  private requireExtension(): void {
    if (!this.isAvailable()) throw new Error("企业扩展未开启");
  }

  override isEnabled(): boolean {
    return this.isAvailable() && this.getCfg().enabled;
  }

  override setEnabled(enabled: boolean): void {
    this.requireExtension();
    this.configManager.updateFromPatch({ meegoAgent: { enabled } });
  }

  async getStatus(opts: { refreshAuth?: boolean } = {}): Promise<MeegoStatusResponse> {
    const cfg = this.getCfg();
    const auth = this.isAvailable() && (cfg.enabled || opts.refreshAuth)
      ? await this.client.checkStatus({ forceRefresh: opts.refreshAuth })
      : null;
    const now = this.nowProvider();
    const inScheduleWindow = isInsideMeegoScheduleWindow(cfg.windowStart, cfg.windowEnd, now);
    const counts = this.storage.getMeegoProposalCounts();
    const todayAnalyzed = this.storage.countMeegoProposalsSince(startOfLocalDayIso(now));
    const lastRunAt = this.storage.getKv<string>(LAST_SCAN_AT_KV) ?? null;
    const lastRunSummary = this.storage.getKv<string>(LAST_SCAN_SUMMARY_KV) ?? "";

    return {
      plugin: this.info(),
      authChecked: auth !== null,
      cliAvailable: auth?.cliAvailable ?? false,
      authenticated: auth?.authenticated ?? false,
      authMessage: auth?.message ?? "未检查登录状态",
      endpoint: auth?.endpoint ?? "",
      userName: auth?.userName ?? "",
      userKey: auth?.userKey ?? "",
      inScheduleWindow,
      systemIdleMinutes: this.lastIdleMinutes,
      running: Boolean(this.scanInFlight),
      lastRunAt,
      lastRunSummary,
      todayAnalyzed,
      counts,
    };
  }

  private refreshPluginStats(): void {
    const counts = this.storage.getMeegoProposalCounts();
    const cfg = this.getCfg();
    const now = this.nowProvider();
    this.stats = {
      pending: counts.pending,
      published: counts.published,
      skipped: counts.skipped,
      todayAnalyzed: this.storage.countMeegoProposalsSince(startOfLocalDayIso(now)),
      maxDailyAnalyses: cfg.maxDailyAnalyses,
      maxItemsPerRun: cfg.maxItemsPerRun,
      inScheduleWindow: isInsideMeegoScheduleWindow(cfg.windowStart, cfg.windowEnd, now),
      systemIdleMinutes: this.lastIdleMinutes,
      lastRunAt: this.storage.getKv<string>(LAST_SCAN_AT_KV) ?? null,
    };
  }

  private buildProposalCard(proposal: MeegoProposalRecord): Record<string, unknown> {
    const cfg = this.getCfg();
    return FeishuClient.buildMeegoProposalCard(proposal, {
      consoleUrl: this.getConsoleUrl(),
      appendAiGeneratedTag: cfg.appendAiGeneratedTag,
      aiGeneratedTagText: cfg.aiGeneratedTagText,
    });
  }

  /**
   * Collect assigned (`todo list`) + watched (`watchers` MQL) Meego work items with deduplication.
   */
  private async collectCandidates(
    cfg: MeegoAgentConfig,
    auth: MeegoAuthStatus,
  ): Promise<{
    candidates: MeegoWorkItemCandidate[];
    scannedAssigned: number;
    scannedWatched: number;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const merged = new Map<string, MeegoWorkItemCandidate>();
    let scannedAssigned = 0;
    let scannedWatched = 0;
    let consecutiveErrors = 0;

    let assignedItems: MeegoWorkItemCandidate[] = [];
    if (cfg.includeAssigned) {
      try {
        assignedItems = await this.client.listMyTodos({
          scope: cfg.todoScope,
          action: "todo",
          maxPages: 2,
        });
        scannedAssigned = assignedItems.length;
        for (const item of assignedItems) {
          if (isClosedWorkItemStatus(item.workItemStatus)) continue;
          const key = `${item.projectKey}:${item.workItemId}`;
          merged.set(key, { ...item, relation: "assigned" });
        }
      } catch (err) {
        consecutiveErrors += 1;
        warnings.push(`拉取指派待办失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (cfg.includeWatched && auth.userKey && consecutiveErrors < 2) {
      const targetSpaces = new Map<string, MeegoSpaceInfo>();

      // Seed space registry from assigned todos first (zero extra API calls)
      for (const item of assignedItems) {
        if (item.projectKey && item.projectName && !targetSpaces.has(item.projectKey)) {
          targetSpaces.set(item.projectKey, {
            projectKey: item.projectKey,
            projectName: item.projectName,
            simpleName: "",
          });
        }
      }

      if (cfg.projectKeys.length > 0) {
        const explicitSpaces = new Map<string, MeegoSpaceInfo>();
        for (const rawKey of cfg.projectKeys.slice(0, 6)) {
          const clean = rawKey.trim();
          if (!clean) continue;
          const matchedFromTodo = Array.from(targetSpaces.values()).find(
            (s) =>
              s.projectKey.toLowerCase() === clean.toLowerCase() ||
              s.projectName.toLowerCase() === clean.toLowerCase(),
          );
          if (matchedFromTodo) {
            explicitSpaces.set(matchedFromTodo.projectKey, matchedFromTodo);
            continue;
          }
          const found = await this.client.searchProject(clean);
          if (found) {
            explicitSpaces.set(found.projectKey, found);
          } else {
            warnings.push(`未找到配置的 Meego 空间：${clean}`);
          }
        }
        targetSpaces.clear();
        for (const [k, v] of explicitSpaces.entries()) targetSpaces.set(k, v);
      } else if (targetSpaces.size === 0) {
        // Fallback: inspect recent completed todos to infer active spaces when current todos are empty
        try {
          const recentDone = await this.client.listMyTodos({
            scope: "all",
            action: "done",
            maxPages: 1,
          });
          for (const item of recentDone) {
            if (item.projectKey && item.projectName && !targetSpaces.has(item.projectKey)) {
              targetSpaces.set(item.projectKey, {
                projectKey: item.projectKey,
                projectName: item.projectName,
                simpleName: "",
              });
            }
          }
        } catch {
          // Non-fatal space discovery fallback
        }
      }

      const wantedTypes = (
        cfg.workItemTypes.length > 0 ? cfg.workItemTypes : ["issue", "story"]
      ).map((t) => t.trim().toLowerCase());

      for (const space of Array.from(targetSpaces.values()).slice(0, 5)) {
        if (consecutiveErrors >= 2) break;
        try {
          const allTypes = await this.client.listWorkItemTypes(space.projectKey);
          const matchedTypes = allTypes.filter((t) => {
            if (t.disabled) return false;
            return (
              wantedTypes.includes(t.typeKey.toLowerCase()) ||
              wantedTypes.includes(t.apiName.toLowerCase()) ||
              wantedTypes.includes(t.name.toLowerCase())
            );
          });
          for (const wiType of matchedTypes.slice(0, 4)) {
            if (consecutiveErrors >= 2) break;
            try {
              const watched = await this.client.listWatchedWorkItems({
                projectKey: space.projectKey,
                projectName: space.projectName,
                typeKey: wiType.typeKey,
                typeName: wiType.name,
                userKey: auth.userKey,
                lookbackDays: cfg.watchedLookbackDays,
                limit: 25,
              });
              consecutiveErrors = 0;
              scannedWatched += watched.length;
              for (const w of watched) {
                const key = `${w.projectKey}:${w.workItemId}`;
                const existing = merged.get(key);
                if (existing) {
                  existing.relation = "both";
                  if (!existing.updatedAt && w.updatedAt) existing.updatedAt = w.updatedAt;
                  if (!existing.workItemStatus && w.workItemStatus) {
                    existing.workItemStatus = w.workItemStatus;
                  }
                } else {
                  merged.set(key, { ...w, relation: "watched" });
                }
              }
            } catch (err) {
              consecutiveErrors += 1;
              warnings.push(
                `拉取关注单（${space.projectName}/${wiType.name}）失败：${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        } catch (err) {
          consecutiveErrors += 1;
          warnings.push(
            `读取空间 ${space.projectName} 类型列表失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const candidates = Array.from(merged.values()).sort(
      (a, b) => priorityScoreForCandidate(b) - priorityScoreForCandidate(a),
    );
    return { candidates, scannedAssigned, scannedWatched, warnings };
  }

  /**
   * Execute a full read-only scan + two-stage analysis run.
   * Safe to invoke manually from Web UI/API or automatically inside the idle/night window.
   */
  async runScan(opts: {
    dryRun?: boolean;
    notifyNow?: boolean;
    forceReanalyze?: boolean;
    maxItemsOverride?: number;
    trigger?: "manual" | "scheduled";
  } = {}): Promise<MeegoScanRunResult> {
    this.requireExtension();
    if (this.scanInFlight) {
      return this.scanInFlight;
    }

    const runPromise = this.executeScanInternal(opts).finally(() => {
      this.scanInFlight = null;
      this.refreshPluginStats();
    });
    this.scanInFlight = runPromise;
    return runPromise;
  }

  private async executeScanInternal(opts: {
    dryRun?: boolean;
    notifyNow?: boolean;
    forceReanalyze?: boolean;
    maxItemsOverride?: number;
    trigger?: "manual" | "scheduled";
  }): Promise<MeegoScanRunResult> {
    const cfg = this.getCfg();
    const dryRun = Boolean(opts.dryRun);
    const now = this.nowProvider();
    const maxItems = Math.min(
      20,
      Math.max(1, Math.floor(opts.maxItemsOverride ?? cfg.maxItemsPerRun)),
    );
    const maxCandidates = Math.min(100, Math.max(1, Math.floor(cfg.maxCandidatesPerRun)));
    const maxDeepInvestigations = Math.min(
      20,
      Math.max(0, Math.floor(cfg.maxDeepInvestigationsPerRun)),
    );

    if (!cfg.includeAssigned && !cfg.includeWatched) {
      return {
        ok: false,
        dryRun,
        scannedAssigned: 0,
        scannedWatched: 0,
        candidatesTotal: 0,
        inspectedCount: 0,
        analyzedCount: 0,
        deepInvestigatedCount: 0,
        proposalsCreated: 0,
        skippedCount: 0,
        notifiedCount: 0,
        proposals: [],
        message: "请至少开启「指派给我的」或「关注人包含我」中的一项扫描范围",
        error: "未启用任何 Meego 扫描范围",
      };
    }

    const initialCounts = this.storage.getMeegoProposalCounts();
    const todayAnalyzedStart = this.storage.countMeegoProposalsSince(startOfLocalDayIso(now));

    if (!dryRun && initialCounts.pending >= cfg.maxPendingProposals) {
      const msg = `待确认提案队列已达上限（${initialCounts.pending}/${cfg.maxPendingProposals}），已暂停新分析，请先审批或忽略部分提案`;
      this.statusMessage = msg;
      this.storage.setKv(LAST_SCAN_SUMMARY_KV, msg);
      return {
        ok: true,
        dryRun,
        scannedAssigned: 0,
        scannedWatched: 0,
        candidatesTotal: 0,
        inspectedCount: 0,
        analyzedCount: 0,
        deepInvestigatedCount: 0,
        proposalsCreated: 0,
        skippedCount: 0,
        notifiedCount: 0,
        stoppedReason: "max_pending_proposals",
        proposals: [],
        message: msg,
      };
    }

    if (!dryRun && todayAnalyzedStart >= cfg.maxDailyAnalyses) {
      const msg = `今日已分析 ${todayAnalyzedStart}/${cfg.maxDailyAnalyses} 单，达到每日分析上限，明日自动恢复`;
      this.statusMessage = msg;
      this.storage.setKv(LAST_SCAN_SUMMARY_KV, msg);
      return {
        ok: true,
        dryRun,
        scannedAssigned: 0,
        scannedWatched: 0,
        candidatesTotal: 0,
        inspectedCount: 0,
        analyzedCount: 0,
        deepInvestigatedCount: 0,
        proposalsCreated: 0,
        skippedCount: 0,
        notifiedCount: 0,
        stoppedReason: "max_daily_analyses",
        proposals: [],
        message: msg,
      };
    }

    const auth = await this.client.checkStatus({ forceRefresh: opts.trigger === "manual" });
    this.requireExtension();
    if (!auth.cliAvailable || !auth.authenticated) {
      const msg = auth.message || "Meego 认证未就绪";
      this.statusMessage = msg;
      this.storage.setKv(LAST_SCAN_SUMMARY_KV, msg);
      return {
        ok: false,
        dryRun,
        scannedAssigned: 0,
        scannedWatched: 0,
        candidatesTotal: 0,
        inspectedCount: 0,
        analyzedCount: 0,
        deepInvestigatedCount: 0,
        proposalsCreated: 0,
        skippedCount: 0,
        notifiedCount: 0,
        proposals: [],
        message: msg,
        error: msg,
      };
    }

    const { candidates, scannedAssigned, scannedWatched, warnings } = await this.collectCandidates(
      cfg,
      auth,
    );

    let inspectedCount = 0;
    let analyzedCount = 0;
    let deepInvestigatedCount = 0;
    let proposalsCreated = 0;
    let skippedCount = 0;
    let notifiedCount = 0;
    let stoppedReason: string | undefined;
    const createdProposals: MeegoProposalRecord[] = [];
    let consecutiveFetchErrors = 0;

    for (const candidate of candidates) {
      this.requireExtension();
      if (!dryRun && todayAnalyzedStart + analyzedCount >= cfg.maxDailyAnalyses) {
        stoppedReason = "max_daily_analyses";
        break;
      }
      if (!dryRun && initialCounts.pending + proposalsCreated >= cfg.maxPendingProposals) {
        stoppedReason = "max_pending_proposals";
        break;
      }
      if (analyzedCount >= maxItems) {
        stoppedReason = "max_items_per_run";
        break;
      }
      if (inspectedCount >= maxCandidates) {
        stoppedReason = "max_candidates_per_run";
        break;
      }
      if (consecutiveFetchErrors >= 2) {
        stoppedReason = "circuit_breaker";
        warnings.push("连续拉取 Meego 详情失败达到 2 次，已触发熔断提前结束本轮巡检");
        break;
      }

      inspectedCount += 1;
      let detail: MeegoWorkItemDetail;
      let comments: MeegoCommentItem[];
      try {
        detail = await this.client.getWorkItemDetail(
          candidate.projectKey,
          candidate.workItemId,
          candidate,
        );
        comments = await this.client.listComments(candidate.projectKey, candidate.workItemId, 1);
        consecutiveFetchErrors = 0;
      } catch (err) {
        consecutiveFetchErrors += 1;
        warnings.push(
          `读取工单 #${candidate.workItemId} 失败：${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      if (isClosedWorkItemStatus(detail.workItemStatus)) {
        skippedCount += 1;
        continue;
      }

      const fingerprint = computeMeegoSourceFingerprint(detail, comments);
      const latestExisting = this.storage.getLatestMeegoProposalForWorkItem(
        detail.projectKey,
        detail.workItemId,
      );

      // Idempotent dedup: skip unchanged work items unless explicitly forced or previously failed
      if (!opts.forceReanalyze && latestExisting && latestExisting.status !== "failed") {
        if (latestExisting.sourceFingerprint === fingerprint) {
          skippedCount += 1;
          continue;
        }
        const ageHours =
          (Date.now() - Date.parse(latestExisting.updatedAt || latestExisting.createdAt)) /
          3_600_000;
        if (
          (latestExisting.status === "published" || latestExisting.status === "dismissed") &&
          Number.isFinite(ageHours) &&
          ageHours < cfg.cooldownHoursPerItem
        ) {
          skippedCount += 1;
          continue;
        }
      }

      // Skip if user already authored the latest comment and no one followed up
      if (!opts.forceReanalyze && isLatestCommentBySelf(comments, auth)) {
        skippedCount += 1;
        continue;
      }

      const itemStartedAt = Date.now();
      analyzedCount += 1;

      const commentLines = comments.map(formatCommentLine);
      const fullQueryText = [
        detail.workItemName,
        detail.description.slice(0, 1500),
        commentLines.slice(-4).join("\n"),
      ]
        .filter(Boolean)
        .join("\n");

      const matchedProjects = this.projects.matchProjectsForMessage({
        chatName: detail.projectName,
        senderName: detail.createBy,
        messageText: fullQueryText,
        limit: 2,
      });

      // Stage 1: Cheap pre-screening
      this.requireExtension();
      const screening = await this.ai.screenMeegoWorkItem({
        projectName: detail.projectName,
        workItemId: detail.workItemId,
        workItemTypeName: detail.workItemTypeName,
        workItemName: detail.workItemName,
        workItemStatus: detail.workItemStatus,
        relation: candidate.relation,
        nodeNames: candidate.nodeNames,
        priority: detail.priority,
        description: detail.description,
        recentComments: commentLines,
        myUserName: auth.userName,
        matchedProjectNames: matchedProjects.map((m) => m.project.name),
      });
      this.requireExtension();

      if (!screening.shouldAnalyze) {
        skippedCount += 1;
        if (!dryRun) {
          this.storage.insertMeegoProposal({
            projectKey: detail.projectKey,
            projectName: detail.projectName,
            projectSimpleName: detail.projectSimpleName,
            workItemId: detail.workItemId,
            workItemType: detail.workItemType,
            workItemTypeName: detail.workItemTypeName,
            workItemName: detail.workItemName,
            workItemStatus: detail.workItemStatus,
            workItemUrl: detail.workItemUrl,
            relation: candidate.relation,
            nodeNames: candidate.nodeNames,
            priority: detail.priority,
            sourceFingerprint: fingerprint,
            confidence: "low",
            hasClearConclusion: false,
            riskFlags: screening.riskFlags,
            summary: screening.reason || "一阶段预筛跳过（无需自动评论）",
            analysis: screening.reason || "",
            evidences: [],
            suggestedComment: "",
            editedComment: "",
            status: "skipped",
            cardMessageId: "",
            publishedCommentId: "",
            publishedAt: null,
            notifiedAt: null,
            engineUsed: this.configManager.config.ai.provider,
            durationMs: Date.now() - itemStartedAt,
            errorMessage: "",
          });
        }
        continue;
      }

      // Stage 2: Read-only deep investigation (codebase + links + memory)
      let investigationContext = "";
      let engineUsed: string = this.configManager.config.ai.provider;
      const hardEvidences: MeegoProposalEvidence[] = [];

      if (
        cfg.enableProjectInvestigation &&
        screening.needsCodeInvestigation &&
        matchedProjects.length > 0 &&
        deepInvestigatedCount < maxDeepInvestigations
      ) {
        deepInvestigatedCount += 1;
        try {
          const inv = await this.investigator.investigate({
            question: `Meego ${detail.workItemTypeName} #${detail.workItemId}：${detail.workItemName}\n\n${detail.description.slice(0, 1800)}\n\n最近评论：\n${commentLines.slice(-4).join("\n")}`,
            chatName: `Meego/${detail.projectName}`,
            senderName: detail.createBy || "Meego",
            projectIds: matchedProjects.map((m) => m.project.id),
            engine: "auto",
            maxSteps: 6,
          });
          if (inv.ok && (inv.summary || inv.analysis)) {
            if (inv.engineUsed) engineUsed = `${engineUsed}+${inv.engineUsed}`;
            const locLines = inv.locations
              .slice(0, 6)
              .map((l) => `- [${l.project}] ${l.relPath}:${l.line} — ${l.reason}`);
            investigationContext = [
              `核心结论：${inv.summary}`,
              `详细分析：\n${inv.analysis}`,
              ...(locLines.length > 0 ? [`关键代码位置：\n${locLines.join("\n")}`] : []),
            ].join("\n\n");
            for (const loc of inv.locations.slice(0, 4)) {
              hardEvidences.push({
                kind: "code",
                summary: loc.reason || "命中相关代码位置",
                ref: `${loc.project}/${loc.relPath}:${loc.line}`,
              });
            }
          }
        } catch {
          // Non-fatal codebase investigation error
        }
      }

      let resolvedLinksContext = "";
      this.requireExtension();
      if (cfg.enableLinkResolution && screening.needsLinkResolution) {
        try {
          const rawLinks = extractLinksFromText(
            `${detail.descriptionRaw}\n${detail.description}\n${commentLines.slice(-4).join("\n")}`,
          ).filter((ref) => !ref.url.includes(detail.workItemId));
          const targetLinks = selectAutoResolvableLinks(
            rawLinks,
            this.configManager.config.feishuCopilot.linkResolverDomains,
            2,
            this.configManager.config.extensions,
          );
          if (targetLinks.length > 0) {
            const batch = await this.linkResolver.resolveLinks({
              links: targetLinks,
              chatName: `Meego/${detail.projectName}`,
              senderName: detail.createBy || "Meego",
              messageSnippet: detail.workItemName,
            });
            resolvedLinksContext = formatResolvedLinksPromptBlock(batch.results);
            for (const r of batch.results) {
              if (r.ok && (r.title || r.summary)) {
                hardEvidences.push({
                  kind: "doc",
                  summary: (r.summary || r.title).slice(0, 140),
                  ref: r.title || r.url,
                });
              }
            }
          }
        } catch {
          // Non-fatal link resolution error
        }
      }

      this.requireExtension();
      let memoryContext = "";
      if (this.configManager.config.memory.enabled) {
        const memParts: string[] = [];
        const combinedText = `${detail.workItemName}\n${detail.description.slice(0, 600)}\n${commentLines.slice(-4).join("\n")}`;
        const keywords = extractSearchKeywords(
          `${detail.workItemName} ${detail.description.slice(0, 400)}`,
        );
        if (keywords.length > 0) {
          const recalled = this.storage.recallMemoriesForContext({
            chatName: detail.projectName,
            messageText: combinedText,
            keywords,
            limit: 3,
          });
          if (recalled.length > 0) {
            memParts.push(
              recalled
                .map((m) => `- [${m.category}] ${m.title}：${m.content.slice(0, 140)}`)
                .join("\n"),
            );
          }
        }
        const jargonHits = this.storage.recallRelevantJargonFromProfiles(combinedText, {
          limit: 4,
        });
        if (jargonHits.length > 0) {
          memParts.push(`团队术语参考：${jargonHits.join("；")}`);
        }
        memoryContext = memParts.join("\n");
      }

      let synthesis: Awaited<ReturnType<AITriageClient["analyzeMeegoWorkItem"]>>;
      try {
        synthesis = await this.ai.analyzeMeegoWorkItem({
          projectName: detail.projectName,
          workItemId: detail.workItemId,
          workItemTypeName: detail.workItemTypeName,
          workItemName: detail.workItemName,
          workItemStatus: detail.workItemStatus,
          relation: candidate.relation,
          nodeNames: candidate.nodeNames,
          priority: detail.priority,
          roleSummary: detail.roleSummary,
          description: detail.description,
          recentComments: commentLines,
          myUserName: auth.userName,
          investigationContext,
          resolvedLinksContext,
          memoryContext,
          extraGuidance: cfg.extraGuidance,
        });
      } catch (err) {
        this.requireExtension();
        const errMsg = err instanceof Error ? err.message : String(err);
        warnings.push(`分析工单 #${detail.workItemId} 失败：${errMsg}`);
        if (!dryRun) {
          this.storage.insertMeegoProposal({
            projectKey: detail.projectKey,
            projectName: detail.projectName,
            projectSimpleName: detail.projectSimpleName,
            workItemId: detail.workItemId,
            workItemType: detail.workItemType,
            workItemTypeName: detail.workItemTypeName,
            workItemName: detail.workItemName,
            workItemStatus: detail.workItemStatus,
            workItemUrl: detail.workItemUrl,
            relation: candidate.relation,
            nodeNames: candidate.nodeNames,
            priority: detail.priority,
            sourceFingerprint: fingerprint,
            confidence: "low",
            hasClearConclusion: false,
            riskFlags: screening.riskFlags,
            summary: "AI 分析调用失败",
            analysis: "",
            evidences: hardEvidences,
            suggestedComment: "",
            editedComment: "",
            status: "failed",
            cardMessageId: "",
            publishedCommentId: "",
            publishedAt: null,
            notifiedAt: null,
            engineUsed,
            durationMs: Date.now() - itemStartedAt,
            errorMessage: errMsg.slice(0, 300),
          });
        }
        continue;
      }

      // A local model may return after the user has switched the extension off.
      this.requireExtension();
      // Merge hard verified evidences with AI-reported evidences (dedup by ref/summary)
      const mergedEvidences: MeegoProposalEvidence[] = [...synthesis.evidences];
      for (const he of hardEvidences) {
        if (
          !mergedEvidences.some(
            (e) => (he.ref && e.ref === he.ref) || e.summary === he.summary,
          )
        ) {
          mergedEvidences.push(he);
        }
      }

      const mergedRiskFlags = Array.from(
        new Set([...screening.riskFlags, ...synthesis.riskFlags]),
      ).slice(0, 6);

      const hasClear = synthesis.hasClearConclusion && Boolean(synthesis.suggestedComment.trim());
      const finalConfidence =
        synthesis.confidence === "high" && mergedEvidences.length === 0
          ? "medium"
          : synthesis.confidence;
      const finalStatus = hasClear ? "pending" : "skipped";

      if (dryRun) {
        const previewRecord: MeegoProposalRecord = {
          id: 0,
          projectKey: detail.projectKey,
          projectName: detail.projectName,
          projectSimpleName: detail.projectSimpleName,
          workItemId: detail.workItemId,
          workItemType: detail.workItemType,
          workItemTypeName: detail.workItemTypeName,
          workItemName: detail.workItemName,
          workItemStatus: detail.workItemStatus,
          workItemUrl: detail.workItemUrl,
          relation: candidate.relation,
          nodeNames: candidate.nodeNames,
          priority: detail.priority,
          sourceFingerprint: fingerprint,
          confidence: finalConfidence,
          hasClearConclusion: hasClear,
          riskFlags: mergedRiskFlags,
          summary: synthesis.summary,
          analysis: synthesis.analysis,
          evidences: mergedEvidences.slice(0, 8),
          suggestedComment: synthesis.suggestedComment,
          editedComment: "",
          status: finalStatus,
          cardMessageId: "",
          publishedCommentId: "",
          publishedAt: null,
          notifiedAt: null,
          engineUsed,
          durationMs: Date.now() - itemStartedAt,
          errorMessage: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (hasClear) proposalsCreated += 1;
        else skippedCount += 1;
        createdProposals.push(previewRecord);
        continue;
      }

      const saved = this.storage.insertMeegoProposal({
        projectKey: detail.projectKey,
        projectName: detail.projectName,
        projectSimpleName: detail.projectSimpleName,
        workItemId: detail.workItemId,
        workItemType: detail.workItemType,
        workItemTypeName: detail.workItemTypeName,
        workItemName: detail.workItemName,
        workItemStatus: detail.workItemStatus,
        workItemUrl: detail.workItemUrl,
        relation: candidate.relation,
        nodeNames: candidate.nodeNames,
        priority: detail.priority,
        sourceFingerprint: fingerprint,
        confidence: finalConfidence,
        hasClearConclusion: hasClear,
        riskFlags: mergedRiskFlags,
        summary: synthesis.summary,
        analysis: synthesis.analysis,
        evidences: mergedEvidences.slice(0, 8),
        suggestedComment: synthesis.suggestedComment,
        editedComment: "",
        status: finalStatus,
        cardMessageId: "",
        publishedCommentId: "",
        publishedAt: null,
        notifiedAt: null,
        engineUsed,
        durationMs: Date.now() - itemStartedAt,
        errorMessage: "",
      });

      if (hasClear) {
        proposalsCreated += 1;
        createdProposals.push(saved);

        const shouldPushImmediately =
          Boolean(opts.notifyNow) ||
          cfg.notifyMode === "immediate" ||
          (cfg.notifyMode === "both" && saved.confidence === "high");

        if (shouldPushImmediately) {
          const sent = await this.notifyProposal(saved.id);
          if (sent.ok) notifiedCount += 1;
        }
      } else {
        skippedCount += 1;
      }

      this.bus.emit({ type: "meego", data: { action: "analyzed", proposal: saved } });
    }

    this.requireExtension();
    const nowIso = this.nowProvider().toISOString();
    const stopLabelMap: Record<string, string> = {
      max_items_per_run: `达到单轮分析上限 ${maxItems}`,
      max_daily_analyses: `达到每日分析上限 ${cfg.maxDailyAnalyses}`,
      max_candidates_per_run: `达到单轮核对上限 ${maxCandidates}`,
      max_pending_proposals: `达到待确认队列上限 ${cfg.maxPendingProposals}`,
      circuit_breaker: "触发连续异常熔断",
    };
    const stopSuffix = stoppedReason ? `，${stopLabelMap[stoppedReason] ?? stoppedReason}` : "";
    const warnSuffix = warnings.length > 0 ? `（提醒：${warnings[0].slice(0, 80)}）` : "";
    const message =
      `巡检完成${dryRun ? "（演练）" : ""}：指派 ${scannedAssigned} 单 + 关注 ${scannedWatched} 单 → 核对 ${inspectedCount}/${candidates.length} 单，分析 ${analyzedCount} 单（代码深查 ${deepInvestigatedCount} 单），生成待确认评论 ${proposalsCreated} 条，跳过 ${skippedCount} 条${notifiedCount > 0 ? `，已推飞书卡 ${notifiedCount} 张` : ""}${stopSuffix}${warnSuffix}`;

    if (!dryRun) {
      this.storage.setKv(LAST_SCAN_AT_KV, nowIso);
      this.storage.setKv(LAST_SCAN_SUMMARY_KV, message);
      this.statusMessage = message;
      this.touchHeartbeat();
      this.bus.emit({ type: "meego", data: { action: "scan_completed", message } });
    }

    return {
      ok: true,
      dryRun,
      scannedAssigned,
      scannedWatched,
      candidatesTotal: candidates.length,
      inspectedCount,
      analyzedCount,
      deepInvestigatedCount,
      proposalsCreated,
      skippedCount,
      notifiedCount,
      ...(stoppedReason ? { stoppedReason } : {}),
      proposals: createdProposals,
      message,
    };
  }

  /**
   * Push a single pending Meego comment proposal as a Feishu interactive confirmation card.
   */
  async notifyProposal(
    proposalId: number,
  ): Promise<{ ok: boolean; cardMessageId: string; error?: string }> {
    this.requireExtension();
    const proposal = this.storage.getMeegoProposalById(proposalId);
    if (!proposal) {
      return { ok: false, cardMessageId: "", error: `未找到提案 #${proposalId}` };
    }
    if (!this.feishu.canSend()) {
      return { ok: false, cardMessageId: "", error: "飞书机器人推送未配置完整" };
    }
    try {
      const card = this.buildProposalCard(proposal);
      const cardMessageId = await this.feishu.sendCard(card);
      const updated = this.storage.updateMeegoProposal(proposal.id, {
        cardMessageId,
        notifiedAt: new Date().toISOString(),
      });
      this.bus.emit({ type: "meego", data: { action: "notified", proposal: updated } });
      return { ok: true, cardMessageId };
    } catch (err) {
      return {
        ok: false,
        cardMessageId: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Deliver all unnotified pending proposals (e.g. morning summary + interactive confirm cards).
   */
  async deliverPendingDigest(opts: { limit?: number } = {}): Promise<{
    ok: boolean;
    delivered: number;
    digestCardMessageId: string;
    message: string;
    error?: string;
  }> {
    this.requireExtension();
    if (!this.feishu.canSend()) {
      return {
        ok: false,
        delivered: 0,
        digestCardMessageId: "",
        message: "飞书机器人推送未配置完整",
        error: "飞书机器人推送未配置完整",
      };
    }
    const maxDeliver = Math.min(
      20,
      Math.max(1, Math.floor(opts.limit ?? this.getCfg().maxCardsPerDeliver)),
    );
    const items = this.storage.listUnnotifiedPendingMeegoProposals(maxDeliver);
    if (items.length === 0) {
      return {
        ok: true,
        delivered: 0,
        digestCardMessageId: "",
        message: "当前没有未推送的待确认 Meego 评论提案",
      };
    }

    let digestCardMessageId = "";
    if (items.length > 1) {
      try {
        const digestCard = FeishuClient.buildMeegoDigestCard(items, {
          consoleUrl: this.getConsoleUrl(),
        });
        digestCardMessageId = await this.feishu.sendCard(digestCard);
      } catch {
        // Continue delivering individual interactive confirmation cards
      }
    }

    let delivered = 0;
    for (const item of items) {
      const res = await this.notifyProposal(item.id);
      if (res.ok) delivered += 1;
    }

    this.storage.setKv(LAST_MORNING_PUSH_DATE_KV, localDateKey(this.nowProvider()));
    return {
      ok: true,
      delivered,
      digestCardMessageId,
      message: `已向飞书推送 ${delivered} 条待确认 Meego 评论卡片`,
    };
  }

  /**
   * Confirm and publish a proposal's comment to Meego via deterministic `bytedcli meego comment create`.
   */
  async publishProposal(
    proposalId: number,
    customCommentText?: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<{
    ok: boolean;
    proposal: MeegoProposalRecord | null;
    commentId: string;
    finalComment: string;
    error?: string;
  }> {
    this.requireExtension();
    const existing = this.storage.getMeegoProposalById(proposalId);
    if (!existing) {
      return {
        ok: false,
        proposal: null,
        commentId: "",
        finalComment: "",
        error: `未找到 Meego 提案 #${proposalId}`,
      };
    }
    if (existing.status === "published" && !opts.dryRun) {
      return {
        ok: true,
        proposal: existing,
        commentId: existing.publishedCommentId,
        finalComment: existing.editedComment || existing.suggestedComment,
      };
    }

    const rawComment = (
      customCommentText !== undefined
        ? customCommentText
        : existing.editedComment || existing.suggestedComment
    ).trim();
    if (!rawComment) {
      return {
        ok: false,
        proposal: existing,
        commentId: "",
        finalComment: "",
        error: "评论内容不能为空",
      };
    }

    const cfg = this.getCfg();
    const finalComment = applyAiGeneratedTag(rawComment, {
      enabled: cfg.appendAiGeneratedTag,
      tagText: cfg.aiGeneratedTagText,
    });

    if (opts.dryRun) {
      const preview = await this.client.postComment({
        projectKey: existing.projectKey,
        workItemId: existing.workItemId,
        content: finalComment,
        commentId: existing.publishedCommentId || undefined,
        dryRun: true,
      });
      return {
        ok: preview.ok,
        proposal: existing,
        commentId: preview.commentId,
        finalComment,
        ...(preview.error ? { error: preview.error } : {}),
      };
    }

    const claimed = this.storage.claimMeegoProposalForPublish(proposalId);
    if (!claimed) {
      const latest = this.storage.getMeegoProposalById(proposalId);
      return {
        ok: false,
        proposal: latest,
        commentId: latest?.publishedCommentId ?? "",
        finalComment,
        error: `提案 #${proposalId} 当前状态为 ${latest?.status ?? "unknown"}，不可重复发布`,
      };
    }

    const postRes = await this.client.postComment({
      projectKey: existing.projectKey,
      workItemId: existing.workItemId,
      content: finalComment,
      commentId: existing.publishedCommentId || undefined,
      dryRun: false,
    });

    if (!postRes.ok) {
      const failed = this.storage.updateMeegoProposal(proposalId, {
        status: "failed",
        editedComment: rawComment,
        errorMessage: (postRes.error || "写入 Meego 评论失败").slice(0, 300),
      });
      if (failed?.cardMessageId && this.feishu.canSend()) {
        await this.feishu.patchCard(failed.cardMessageId, this.buildProposalCard(failed)).catch(() => {});
      }
      this.bus.emit({ type: "meego", data: { action: "publish_failed", proposal: failed } });
      return {
        ok: false,
        proposal: failed,
        commentId: "",
        finalComment,
        error: postRes.error || "写入 Meego 评论失败",
      };
    }

    const published = this.storage.updateMeegoProposal(proposalId, {
      status: "published",
      editedComment: rawComment,
      publishedCommentId: postRes.commentId || existing.publishedCommentId,
      publishedAt: new Date().toISOString(),
      errorMessage: "",
    });

    // Record published conclusion into Digital Memory so Feishu Copilot knows about it in chats
    if (published && this.configManager.config.memory.enabled) {
      try {
        this.storage.insertMemory({
          category: "fact",
          title: `Meego #${published.workItemId} ${published.workItemName}`.slice(0, 80),
          content: `${published.summary}\n评论结论：${rawComment.slice(0, 260)}`,
          contactName: "",
          chatId: "",
          chatName: published.projectName || "Meego",
          sourceType: "manual",
          sourceRef: `meego:${published.projectKey}:${published.workItemId}`,
          dueText: "",
          status: "open",
          importance: published.confidence === "high" ? "high" : "normal",
          tags: ["Meego", published.workItemTypeName || published.workItemType].filter(Boolean),
        });
      } catch {
        // Non-fatal memory sync
      }
    }

    if (published?.cardMessageId && this.feishu.canSend()) {
      await this.feishu
        .patchCard(published.cardMessageId, this.buildProposalCard(published))
        .catch(() => {});
    }
    this.refreshPluginStats();
    this.bus.emit({ type: "meego", data: { action: "published", proposal: published } });
    return {
      ok: true,
      proposal: published,
      commentId: postRes.commentId,
      finalComment,
    };
  }

  /**
   * Dismiss a proposal without posting anything to Meego.
   */
  async dismissProposal(proposalId: number): Promise<MeegoProposalRecord | null> {
    this.requireExtension();
    const existing = this.storage.getMeegoProposalById(proposalId);
    if (!existing) return null;
    const updated = this.storage.updateMeegoProposal(proposalId, {
      status: "dismissed",
      errorMessage: "",
    });
    if (updated?.cardMessageId && this.feishu.canSend()) {
      await this.feishu
        .patchCard(updated.cardMessageId, this.buildProposalCard(updated))
        .catch(() => {});
    }
    this.refreshPluginStats();
    this.bus.emit({ type: "meego", data: { action: "dismissed", proposal: updated } });
    return updated;
  }

  /**
   * Handle Feishu Card JSON 2.0 callback actions prefixed with `meego_`.
   * Invoked by FeishuCopilotPlugin's owner-verified card callback router.
   */
  async handleCardAction(ctx: MeegoCardActionContext): Promise<Record<string, unknown>> {
    if (!this.isAvailable()) {
      return { toast: { type: "warning", content: "企业扩展已关闭，未处理此提案" } };
    }
    const rawId = Number(ctx.actionValue.proposalId ?? 0);
    const byCard = ctx.cardMessageId
      ? this.storage.getMeegoProposalByCardMessageId(ctx.cardMessageId)
      : null;
    const proposal =
      (Number.isFinite(rawId) && rawId > 0 ? this.storage.getMeegoProposalById(rawId) : null) ??
      byCard;

    if (!proposal) {
      return {
        toast: { type: "error", content: "未找到对应的 Meego 评论提案（可能已被清理）" },
      };
    }

    // Card-message binding guard (matches FeishuCopilotPlugin fail-closed convention)
    if (proposal.cardMessageId && ctx.cardMessageId && proposal.cardMessageId !== ctx.cardMessageId) {
      return {
        toast: { type: "warning", content: "卡片标识与该 Meego 提案不匹配，已拒绝操作" },
      };
    }

    if (ctx.actionKind === "meego_dismiss") {
      const updated = (await this.dismissProposal(proposal.id)) ?? proposal;
      return {
        toast: { type: "info", content: `已忽略 Meego #${proposal.workItemId} 的评论草稿` },
        card: {
          type: "raw",
          data: this.buildProposalCard(updated),
        },
      };
    }

    if (ctx.actionKind === "meego_publish") {
      const editedText =
        typeof ctx.formValue.meego_comment === "string"
          ? ctx.formValue.meego_comment
          : undefined;
      const res = await this.publishProposal(proposal.id, editedText);
      const latest = res.proposal ?? this.storage.getMeegoProposalById(proposal.id) ?? proposal;
      if (!res.ok) {
        return {
          toast: { type: "error", content: `发布失败：${(res.error || "未知错误").slice(0, 80)}` },
          card: {
            type: "raw",
            data: this.buildProposalCard(latest),
          },
        };
      }
      return {
        toast: {
          type: "success",
          content: `✅ 已追加评论到 Meego #${latest.workItemId}`,
        },
        card: {
          type: "raw",
          data: this.buildProposalCard(latest),
        },
      };
    }

    return {
      toast: { type: "warning", content: `未知的 Meego 卡片动作：${ctx.actionKind}` },
    };
  }

  protected override async runLoop(signal: AbortSignal): Promise<void> {
    this.touchHeartbeat();
    this.refreshPluginStats();

    while (!signal.aborted && this.isEnabled()) {
      const cfg = this.getCfg();
      const now = this.nowProvider();
      this.touchHeartbeat();

      try {
        // 1. Morning digest delivery for overnight pending proposals
        if (
          (cfg.notifyMode === "morning_digest" || cfg.notifyMode === "both") &&
          isMorningDeliverTimeReached(cfg.morningDeliverTime, now) &&
          this.feishu.canSend()
        ) {
          const pendingUnnotified = this.storage.listUnnotifiedPendingMeegoProposals(
            cfg.maxCardsPerDeliver,
          );
          if (pendingUnnotified.length > 0) {
            await this.deliverPendingDigest({ limit: cfg.maxCardsPerDeliver });
          }
        }

        // 2. Idle / nighttime proactive scan
        if (cfg.scheduleMode === "idle_window") {
          const inWindow = isInsideMeegoScheduleWindow(cfg.windowStart, cfg.windowEnd, now);
          if (inWindow) {
            const lastScanIso = this.storage.getKv<string>(LAST_SCAN_AT_KV);
            const elapsedMinutes = lastScanIso
              ? (now.getTime() - Date.parse(lastScanIso)) / 60_000
              : Number.POSITIVE_INFINITY;

            if (!Number.isFinite(elapsedMinutes) || elapsedMinutes >= cfg.checkIntervalMinutes) {
              let idleReady = true;
              if (cfg.requireSystemIdle) {
                this.lastIdleMinutes = await this.idleMinutesProvider();
                if (this.lastIdleMinutes !== null && this.lastIdleMinutes < cfg.minIdleMinutes) {
                  idleReady = false;
                  this.statusMessage = `夜间窗口内，桌面活跃中（空闲 ${this.lastIdleMinutes}m < ${cfg.minIdleMinutes}m），暂缓巡检`;
                }
              }
              if (idleReady && !signal.aborted && this.isEnabled()) {
                await this.runScan({ dryRun: false, trigger: "scheduled" });
              }
            } else {
              const remain = Math.max(1, Math.ceil(cfg.checkIntervalMinutes - elapsedMinutes));
              this.statusMessage = `空闲巡检窗口内，约 ${remain} 分钟后进行下一轮检查`;
            }
          } else {
            const counts = this.storage.getMeegoProposalCounts();
            this.statusMessage = `待机中（巡检窗口 ${cfg.windowStart}–${cfg.windowEnd} · 待确认提案 ${counts.pending} 条）`;
          }
        } else {
          const counts = this.storage.getMeegoProposalCounts();
          this.statusMessage = `手动模式待机中（待确认提案 ${counts.pending} 条）`;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.statusMessage = `巡检循环异常：${msg.slice(0, 120)}`;
      }

      this.refreshPluginStats();
      await sleepWithAbort(LOOP_TICK_MS, signal);
    }
  }
}
