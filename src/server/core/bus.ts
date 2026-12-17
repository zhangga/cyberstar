import type { EventRecord, NotificationEvent } from "../../shared/schemas.js";
import type { ConfigManager } from "../config.js";
import type { Storage } from "../storage.js";
import type { AITriageClient } from "./ai.js";
import type { FeishuClient } from "./feishu.js";
import { buildDisplayBody, evaluateRules } from "./filters.js";

export type StreamMessage = {
  type: "event" | "status" | "copilot" | "memory" | "ai_command" | "meego";
  data: unknown;
};

type Subscriber = (msg: StreamMessage) => void;

export class EventBus {
  private readonly subscribers = new Set<Subscriber>();
  private readonly inFlightDedupKeys = new Set<string>();

  constructor(
    private readonly configManager: ConfigManager,
    private readonly storage: Storage,
    private readonly feishu: FeishuClient,
    private readonly ai: AITriageClient,
  ) {}

  subscribe(listener: Subscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  emit(msg: StreamMessage): void {
    this.broadcast(msg);
  }

  private broadcast(msg: StreamMessage): void {
    for (const listener of this.subscribers) {
      try {
        listener(msg);
      } catch {
        // Ignore individual listener errors
      }
    }
  }

  async process(
    event: NotificationEvent,
    opts: { dryRun?: boolean; skipDedup?: boolean } = {},
  ): Promise<EventRecord> {
    const filters = this.configManager.config.filters;
    const nowIso = new Date().toISOString();

    // 1. Deduplication (with in-flight lock to prevent TOCTOU double-send)
    const dedupKey = event.externalId
      ? `ext:${event.externalId}`
      : `msg:${event.sender}\0${event.body}`;
    if (!opts.skipDedup) {
      if (this.inFlightDedupKeys.has(dedupKey)) {
        return {
          id: 0,
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody: "",
          receivedAt: event.receivedAt,
          status: "filtered",
          urgency: "low",
          reason: "重复事件（并发处理中已去重）",
          aiSummary: "",
          feishuMessageId: "",
          errorMessage: "",
          createdAt: nowIso,
        };
      }
      if (event.externalId && this.storage.hasExternalId(event.externalId)) {
        return {
          id: 0,
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody: "",
          receivedAt: event.receivedAt,
          status: "filtered",
          urgency: "low",
          reason: "重复事件（externalId 已处理）",
          aiSummary: "",
          feishuMessageId: "",
          errorMessage: "",
          createdAt: nowIso,
        };
      }
      if (this.storage.hasRecentDuplicate(event.sender, event.body, filters.dedupWindowSeconds)) {
        const saved = this.storage.insertEvent({
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody: "",
          receivedAt: event.receivedAt,
          status: "filtered",
          urgency: "low",
          reason: `${filters.dedupWindowSeconds} 秒内重复消息已去重`,
          aiSummary: "",
          feishuMessageId: "",
          errorMessage: "",
          createdAt: nowIso,
        });
        this.broadcast({ type: "event", data: saved });
        return saved;
      }
      this.inFlightDedupKeys.add(dedupKey);
    }

    try {
      // 2. Deterministic rule filter
      const decision = evaluateRules(event, filters);
      let urgency = decision.urgency;
      let reason = decision.reason;
      let aiSummary = "";
      let shouldSend = decision.shouldForward;

      // 3. Optional AI triage
      if (shouldSend && !decision.bypassAi && this.ai.isReady()) {
        const aiRes = await this.ai.triage(event);
        shouldSend = aiRes.shouldNotify;
        urgency = aiRes.urgency;
        aiSummary = aiRes.summary;
        reason = aiRes.reason ? `AI 研判：${aiRes.reason}` : "AI 研判完成";
      }

      const displayBody = buildDisplayBody(event, filters, aiSummary);
      const maskedBody = filters.privacyMask ? displayBody : "";

      if (!shouldSend) {
        const saved = this.storage.insertEvent({
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody,
          receivedAt: event.receivedAt,
          status: "filtered",
          urgency,
          reason,
          aiSummary,
          feishuMessageId: "",
          errorMessage: "",
          createdAt: nowIso,
        });
        this.broadcast({ type: "event", data: saved });
        return saved;
      }

      // 4. Dry-run or actual Feishu delivery
      if (opts.dryRun) {
        const saved = this.storage.insertEvent({
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody,
          receivedAt: event.receivedAt,
          status: "dry_run",
          urgency,
          reason: `${reason}（仅演练，未实际发送飞书）`,
          aiSummary,
          feishuMessageId: "",
          errorMessage: "",
          createdAt: nowIso,
        });
        this.broadcast({ type: "event", data: saved });
        return saved;
      }

      try {
        const feishuMessageId = await this.feishu.sendNotification(event, {
          urgency,
          aiSummary,
          displayBody,
          reason,
        });
        const saved = this.storage.insertEvent({
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody,
          receivedAt: event.receivedAt,
          status: "forwarded",
          urgency,
          reason,
          aiSummary,
          feishuMessageId,
          errorMessage: "",
          createdAt: nowIso,
        });
        this.broadcast({ type: "event", data: saved });
        return saved;
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const saved = this.storage.insertEvent({
          externalId: event.externalId,
          source: event.source,
          appBundle: event.appBundle,
          sender: event.sender,
          subtitle: event.subtitle,
          body: event.body,
          maskedBody,
          receivedAt: event.receivedAt,
          status: "failed",
          urgency,
          reason,
          aiSummary,
          feishuMessageId: "",
          errorMessage,
          createdAt: nowIso,
        });
        this.broadcast({ type: "event", data: saved });
        return saved;
      }
    } finally {
      if (!opts.skipDedup) {
        this.inFlightDedupKeys.delete(dedupKey);
      }
    }
  }
}
