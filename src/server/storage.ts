import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CopilotDigestState,
  CopilotDraftCounts,
  CopilotDraftRecord,
  CopilotDraftStatus,
  EventRecord,
  EventStats,
} from "../shared/schemas.js";

export class Storage {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        external_id TEXT DEFAULT '',
        source TEXT NOT NULL,
        app_bundle TEXT DEFAULT '',
        sender TEXT NOT NULL,
        subtitle TEXT DEFAULT '',
        body TEXT NOT NULL,
        masked_body TEXT DEFAULT '',
        received_at TEXT NOT NULL,
        status TEXT NOT NULL,
        urgency TEXT NOT NULL,
        reason TEXT DEFAULT '',
        ai_summary TEXT DEFAULT '',
        feishu_message_id TEXT DEFAULT '',
        error_message TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_external_id ON events(external_id);

      CREATE TABLE IF NOT EXISTS copilot_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feishu_message_id TEXT NOT NULL UNIQUE,
        chat_id TEXT NOT NULL,
        chat_name TEXT DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        sender_id TEXT DEFAULT '',
        sender_name TEXT DEFAULT '',
        original_text TEXT NOT NULL,
        message_created_at TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal',
        ai_summary TEXT DEFAULT '',
        ai_reason TEXT DEFAULT '',
        suggested_reply TEXT DEFAULT '',
        edited_reply TEXT DEFAULT '',
        card_message_id TEXT DEFAULT '',
        reply_message_id TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        digest_state TEXT NOT NULL DEFAULT 'none',
        error_message TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_drafts_status ON copilot_drafts(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_copilot_drafts_card_msg ON copilot_drafts(card_message_id);

      CREATE TABLE IF NOT EXISTS copilot_seen_messages (
        feishu_message_id TEXT PRIMARY KEY,
        draft_id INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_seen_draft ON copilot_seen_messages(draft_id);
    `);

    // Idempotent schema migration for existing DBs created before digest_state existed
    const cols = this.db.prepare("PRAGMA table_info(copilot_drafts)").all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === "digest_state")) {
      this.db.exec(
        "ALTER TABLE copilot_drafts ADD COLUMN digest_state TEXT NOT NULL DEFAULT 'none';",
      );
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- KV store ----

  getKv<T = unknown>(key: string, defaultValue: T | null = null): T | null {
    const row = this.db
      .prepare("SELECT value FROM kv_store WHERE key = ?")
      .get(key) as { value: string } | undefined;
    if (!row) return defaultValue;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return row.value as unknown as T;
    }
  }

  setKv(key: string, value: unknown): void {
    const payload = JSON.stringify(value);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO kv_store (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
        `,
      )
      .run(key, payload, now);
  }

  deleteKv(key: string): void {
    this.db.prepare("DELETE FROM kv_store WHERE key = ?").run(key);
  }

  // ---- Event history & dedup ----

  hasExternalId(externalId: string): boolean {
    if (!externalId) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM events WHERE external_id = ? LIMIT 1")
      .get(externalId);
    return Boolean(row);
  }

  hasRecentDuplicate(sender: string, body: string, windowSeconds: number): boolean {
    if (windowSeconds <= 0) return false;
    const cutoff = new Date(Date.now() - windowSeconds * 1000).toISOString();
    const row = this.db
      .prepare(
        `
        SELECT 1 AS hit FROM events
        WHERE sender = ? AND body = ? AND created_at >= ?
        LIMIT 1
        `,
      )
      .get(sender, body, cutoff);
    return Boolean(row);
  }

  insertEvent(record: Omit<EventRecord, "id">): EventRecord {
    const res = this.db
      .prepare(
        `
        INSERT INTO events (
          external_id, source, app_bundle, sender, subtitle, body,
          masked_body, received_at, status, urgency, reason,
          ai_summary, feishu_message_id, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        record.externalId,
        record.source,
        record.appBundle,
        record.sender,
        record.subtitle,
        record.body,
        record.maskedBody,
        record.receivedAt,
        record.status,
        record.urgency,
        record.reason,
        record.aiSummary,
        record.feishuMessageId,
        record.errorMessage,
        record.createdAt,
      );
    return {
      ...record,
      id: Number(res.lastInsertRowid ?? 0),
    };
  }

  listEvents(opts: { limit?: number; status?: string; search?: string } = {}): EventRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.search && opts.search.trim()) {
      clauses.push(
        "(sender LIKE ? OR body LIKE ? OR ai_summary LIKE ? OR reason LIKE ?)",
      );
      const like = `%${opts.search.trim()}%`;
      params.push(like, like, like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      externalId: String(r.external_id ?? ""),
      source: String(r.source ?? ""),
      appBundle: String(r.app_bundle ?? ""),
      sender: String(r.sender ?? ""),
      subtitle: String(r.subtitle ?? ""),
      body: String(r.body ?? ""),
      maskedBody: String(r.masked_body ?? ""),
      receivedAt: String(r.received_at ?? ""),
      status: String(r.status) as EventRecord["status"],
      urgency: String(r.urgency) as EventRecord["urgency"],
      reason: String(r.reason ?? ""),
      aiSummary: String(r.ai_summary ?? ""),
      feishuMessageId: String(r.feishu_message_id ?? ""),
      errorMessage: String(r.error_message ?? ""),
      createdAt: String(r.created_at ?? ""),
    }));
  }

  getStats(): EventStats {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const todayIso = startOfDay.toISOString();

    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM events")
      .get() as { cnt: number };
    const allRows = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM events GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const todayRows = this.db
      .prepare(
        "SELECT status, COUNT(*) AS cnt FROM events WHERE created_at >= ? GROUP BY status",
      )
      .all(todayIso) as Array<{ status: string; cnt: number }>;

    const allMap = Object.fromEntries(allRows.map((r) => [r.status, Number(r.cnt)]));
    const todayMap = Object.fromEntries(todayRows.map((r) => [r.status, Number(r.cnt)]));
    const todayTotal = Object.values(todayMap).reduce((sum, n) => sum + n, 0);

    return {
      total: Number(totalRow?.cnt ?? 0),
      forwarded: allMap.forwarded ?? 0,
      filtered: allMap.filtered ?? 0,
      failed: allMap.failed ?? 0,
      todayTotal,
      todayForwarded: todayMap.forwarded ?? 0,
      todayFiltered: todayMap.filtered ?? 0,
      todayFailed: todayMap.failed ?? 0,
    };
  }

  clearEvents(): number {
    const res = this.db.prepare("DELETE FROM events").run();
    return Number(res.changes ?? 0);
  }

  // ---- Copilot drafts ----

  private mapCopilotDraftRow(r: Record<string, unknown>): CopilotDraftRecord {
    return {
      id: Number(r.id),
      feishuMessageId: String(r.feishu_message_id ?? ""),
      chatId: String(r.chat_id ?? ""),
      chatName: String(r.chat_name ?? ""),
      chatType: (String(r.chat_type ?? "p2p") === "group" ? "group" : "p2p"),
      senderId: String(r.sender_id ?? ""),
      senderName: String(r.sender_name ?? ""),
      originalText: String(r.original_text ?? ""),
      messageCreatedAt: String(r.message_created_at ?? ""),
      urgency: String(r.urgency ?? "normal") as CopilotDraftRecord["urgency"],
      aiSummary: String(r.ai_summary ?? ""),
      aiReason: String(r.ai_reason ?? ""),
      suggestedReply: String(r.suggested_reply ?? ""),
      editedReply: String(r.edited_reply ?? ""),
      cardMessageId: String(r.card_message_id ?? ""),
      replyMessageId: String(r.reply_message_id ?? ""),
      status: String(r.status ?? "pending") as CopilotDraftStatus,
      digestState: (String(r.digest_state ?? "none") as CopilotDigestState),
      errorMessage: String(r.error_message ?? ""),
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  hasCopilotDraftByMessageId(feishuMessageId: string): boolean {
    if (!feishuMessageId) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM copilot_drafts WHERE feishu_message_id = ? LIMIT 1")
      .get(feishuMessageId);
    if (row) return true;
    const seen = this.db
      .prepare("SELECT 1 AS hit FROM copilot_seen_messages WHERE feishu_message_id = ? LIMIT 1")
      .get(feishuMessageId);
    return Boolean(seen);
  }

  markCopilotMessagesSeen(messageIds: string[], draftId: number): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `
      INSERT OR IGNORE INTO copilot_seen_messages (feishu_message_id, draft_id, created_at)
      VALUES (?, ?, ?)
      `,
    );
    for (const mid of messageIds) {
      if (mid) stmt.run(mid, draftId, now);
    }
  }

  insertCopilotDraft(
    draft: Omit<CopilotDraftRecord, "id" | "digestState"> & { digestState?: CopilotDigestState },
  ): CopilotDraftRecord {
    const digestState: CopilotDigestState = draft.digestState ?? "none";
    const res = this.db
      .prepare(
        `
        INSERT INTO copilot_drafts (
          feishu_message_id, chat_id, chat_name, chat_type, sender_id, sender_name,
          original_text, message_created_at, urgency, ai_summary, ai_reason,
          suggested_reply, edited_reply, card_message_id, reply_message_id,
          status, digest_state, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        draft.feishuMessageId,
        draft.chatId,
        draft.chatName,
        draft.chatType,
        draft.senderId,
        draft.senderName,
        draft.originalText,
        draft.messageCreatedAt,
        draft.urgency,
        draft.aiSummary,
        draft.aiReason,
        draft.suggestedReply,
        draft.editedReply,
        draft.cardMessageId,
        draft.replyMessageId,
        draft.status,
        digestState,
        draft.errorMessage,
        draft.createdAt,
        draft.updatedAt,
      );
    return {
      ...draft,
      digestState,
      id: Number(res.lastInsertRowid ?? 0),
    };
  }

  getCopilotDraft(id: number): CopilotDraftRecord | null {
    const row = this.db
      .prepare("SELECT * FROM copilot_drafts WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCopilotDraftRow(row) : null;
  }

  getCopilotDraftByCardMessageId(cardMessageId: string): CopilotDraftRecord | null {
    if (!cardMessageId) return null;
    const row = this.db
      .prepare("SELECT * FROM copilot_drafts WHERE card_message_id = ? LIMIT 1")
      .get(cardMessageId) as Record<string, unknown> | undefined;
    return row ? this.mapCopilotDraftRow(row) : null;
  }

  updateCopilotDraft(
    id: number,
    patch: Partial<
      Pick<
        CopilotDraftRecord,
        | "urgency"
        | "aiSummary"
        | "aiReason"
        | "suggestedReply"
        | "editedReply"
        | "cardMessageId"
        | "replyMessageId"
        | "status"
        | "digestState"
        | "errorMessage"
      >
    >,
  ): CopilotDraftRecord | null {
    const existing = this.getCopilotDraft(id);
    if (!existing) return null;

    const updatedAt = new Date().toISOString();
    const next: CopilotDraftRecord = {
      ...existing,
      ...patch,
      updatedAt,
    };

    this.db
      .prepare(
        `
        UPDATE copilot_drafts SET
          urgency = ?,
          ai_summary = ?,
          ai_reason = ?,
          suggested_reply = ?,
          edited_reply = ?,
          card_message_id = ?,
          reply_message_id = ?,
          status = ?,
          digest_state = ?,
          error_message = ?,
          updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        next.urgency,
        next.aiSummary,
        next.aiReason,
        next.suggestedReply,
        next.editedReply,
        next.cardMessageId,
        next.replyMessageId,
        next.status,
        next.digestState,
        next.errorMessage,
        next.updatedAt,
        id,
      );

    return next;
  }

  listQueuedDigestDrafts(limit = 30): CopilotDraftRecord[] {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM copilot_drafts
        WHERE status = 'pending' AND digest_state = 'queued'
        ORDER BY id ASC
        LIMIT ?
        `,
      )
      .all(Math.max(1, Math.min(limit, 100))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCopilotDraftRow(r));
  }

  listCopilotDrafts(
    opts: { limit?: number; status?: string; search?: string } = {},
  ): CopilotDraftRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.search && opts.search.trim()) {
      clauses.push(
        "(chat_name LIKE ? OR sender_name LIKE ? OR original_text LIKE ? OR ai_summary LIKE ? OR suggested_reply LIKE ?)",
      );
      const like = `%${opts.search.trim()}%`;
      params.push(like, like, like, like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM copilot_drafts ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapCopilotDraftRow(r));
  }

  getCopilotDraftCounts(): CopilotDraftCounts {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM copilot_drafts GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const map = Object.fromEntries(rows.map((r) => [r.status, Number(r.cnt)]));
    const pending = (map.pending ?? 0) + (map.sending ?? 0);
    const sent = map.sent ?? 0;
    const dismissed = map.dismissed ?? 0;
    const failed = map.failed ?? 0;
    const digestRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM copilot_drafts WHERE status = 'pending' AND digest_state = 'queued'",
      )
      .get() as { cnt?: number };
    return {
      total: pending + sent + dismissed + failed,
      pending,
      sent,
      dismissed,
      failed,
      digestQueued: Number(digestRow?.cnt ?? 0),
    };
  }

  clearCopilotDrafts(): number {
    this.db.prepare("DELETE FROM copilot_seen_messages").run();
    const res = this.db.prepare("DELETE FROM copilot_drafts").run();
    return Number(res.changes ?? 0);
  }

  /**
   * Delete copilot drafts whose `updated_at` is older than `retentionHours`,
   * preserving their `feishu_message_id` in `copilot_seen_messages` first so
   * expired unread messages within the lookback window are never recreated.
   */
  pruneExpiredCopilotDrafts(
    retentionHours: number,
    seenRetentionHours = 168,
  ): { deletedDrafts: number; prunedSeen: number } {
    if (!Number.isFinite(retentionHours) || retentionHours <= 0) {
      return { deletedDrafts: 0, prunedSeen: 0 };
    }
    const nowMs = Date.now();
    const cutoffIso = new Date(nowMs - retentionHours * 3600_000).toISOString();

    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO copilot_seen_messages (feishu_message_id, draft_id, created_at)
        SELECT feishu_message_id, id, created_at
        FROM copilot_drafts
        WHERE updated_at < ?
        `,
      )
      .run(cutoffIso);

    const delRes = this.db
      .prepare("DELETE FROM copilot_drafts WHERE updated_at < ?")
      .run(cutoffIso);

    const effectiveSeenHours = Math.max(retentionHours, seenRetentionHours);
    const seenCutoffIso = new Date(nowMs - effectiveSeenHours * 3600_000).toISOString();
    const seenRes = this.db
      .prepare("DELETE FROM copilot_seen_messages WHERE created_at < ?")
      .run(seenCutoffIso);

    return {
      deletedDrafts: Number(delRes.changes ?? 0),
      prunedSeen: Number(seenRes.changes ?? 0),
    };
  }
}
