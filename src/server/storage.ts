import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AiCommandChangedFile,
  AiCommandCommitMode,
  AiCommandCounts,
  AiCommandEngine,
  AiCommandRecord,
  AiCommandSourceChannel,
  AiCommandStatus,
  AiCommandVcsType,
  ContactProfileRecord,
  CopilotChatType,
  CopilotDigestState,
  CopilotDraftCounts,
  CopilotDraftRecord,
  CopilotDraftStatus,
  EventRecord,
  EventStats,
  LocalProjectRecord,
  MemoryCategory,
  MemoryRecord,
  MemorySourceType,
  MemoryStats,
  MemoryStatus,
  ProjectFileEntry,
  ReplySampleRecord,
  Urgency,
} from "../shared/schemas.js";

import {
  extractIndexTokens,
  nextLexPrefix,
  parseSearchQuery,
} from "./core/textSearch.js";

function escapeSqlLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const MEMORY_SEARCH_INDEX_VERSION = "v1";

export class Storage {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // Ignore permission adjustment failure on restricted filesystems
      }
    }
    this.initSchema();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore if SQLite already auto-rolled back
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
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
      CREATE INDEX IF NOT EXISTS idx_events_status_id ON events(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_events_sender_created ON events(sender, created_at DESC);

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
        suggested_reaction TEXT DEFAULT '',
        edited_reply TEXT DEFAULT '',
        card_message_id TEXT DEFAULT '',
        reply_message_id TEXT DEFAULT '',
        reaction_sent TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        digest_state TEXT NOT NULL DEFAULT 'none',
        error_message TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_drafts_status ON copilot_drafts(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_copilot_drafts_card_msg ON copilot_drafts(card_message_id);
      CREATE INDEX IF NOT EXISTS idx_copilot_drafts_chat ON copilot_drafts(chat_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_copilot_drafts_updated ON copilot_drafts(updated_at);

      CREATE TABLE IF NOT EXISTS copilot_seen_messages (
        feishu_message_id TEXT PRIMARY KEY,
        draft_id INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_seen_draft ON copilot_seen_messages(draft_id);
      CREATE INDEX IF NOT EXISTS idx_copilot_seen_created ON copilot_seen_messages(created_at);

      CREATE TABLE IF NOT EXISTS copilot_recalled_reactions (
        reaction_id TEXT PRIMARY KEY,
        feishu_message_id TEXT NOT NULL,
        draft_id INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_recalled_msg ON copilot_recalled_reactions(feishu_message_id);
      CREATE INDEX IF NOT EXISTS idx_copilot_recalled_created ON copilot_recalled_reactions(created_at);

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL DEFAULT 'fact',
        title TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        contact_name TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL DEFAULT '',
        chat_name TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT NOT NULL DEFAULT '',
        due_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        importance TEXT NOT NULL DEFAULT 'normal',
        tags TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_status_cat ON memories(status, category, id DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_chat_contact ON memories(chat_id, contact_name);
      CREATE INDEX IF NOT EXISTS idx_memories_source_ref ON memories(source_ref);
      CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_search_tokens (
        token TEXT NOT NULL,
        memory_id INTEGER NOT NULL,
        weight INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (token, memory_id),
        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_memory_search_tokens_mem ON memory_search_tokens(memory_id);

      CREATE TABLE IF NOT EXISTS reply_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL DEFAULT '',
        chat_name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        contact_name TEXT NOT NULL DEFAULT '',
        incoming_text TEXT NOT NULL DEFAULT '',
        ai_draft TEXT NOT NULL DEFAULT '',
        final_reply TEXT NOT NULL,
        was_edited INTEGER NOT NULL DEFAULT 0,
        draft_id INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reply_samples_chat ON reply_samples(chat_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_contact ON reply_samples(contact_name, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_draft ON reply_samples(draft_id);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_type_edited ON reply_samples(chat_type, was_edited DESC, id DESC);

      CREATE TABLE IF NOT EXISTS contact_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL DEFAULT '',
        contact_name TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        relationship TEXT NOT NULL DEFAULT '',
        tone_preference TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        sample_count INTEGER NOT NULL DEFAULT 0,
        last_interaction_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(chat_id, contact_name)
      );
      CREATE INDEX IF NOT EXISTS idx_contact_profiles_recent ON contact_profiles(last_interaction_at DESC);
      CREATE INDEX IF NOT EXISTS idx_contact_profiles_name ON contact_profiles(contact_name, updated_at DESC);

      CREATE TABLE IF NOT EXISTS local_projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        tech_stack TEXT NOT NULL DEFAULT '[]',
        git_branch TEXT NOT NULL DEFAULT '',
        aliases TEXT NOT NULL DEFAULT '[]',
        bound_chats TEXT NOT NULL DEFAULT '[]',
        file_count INTEGER NOT NULL DEFAULT 0,
        last_indexed_at TEXT DEFAULT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        rel_path TEXT NOT NULL,
        ext TEXT NOT NULL DEFAULT '',
        headings TEXT NOT NULL DEFAULT '[]',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        UNIQUE(project_id, rel_path)
      );
      CREATE INDEX IF NOT EXISTS idx_project_files_proj ON project_files(project_id);

      CREATE TABLE IF NOT EXISTS ai_commands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feishu_message_id TEXT NOT NULL UNIQUE,
        source_channel TEXT NOT NULL DEFAULT 'polling',
        chat_id TEXT NOT NULL DEFAULT '',
        chat_name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        is_bot_dm INTEGER NOT NULL DEFAULT 0,
        parent_message_id TEXT NOT NULL DEFAULT '',
        linked_draft_id INTEGER NOT NULL DEFAULT 0,
        linked_chat_id TEXT NOT NULL DEFAULT '',
        linked_chat_name TEXT NOT NULL DEFAULT '',
        linked_chat_type TEXT NOT NULL DEFAULT 'p2p',
        linked_sender_name TEXT NOT NULL DEFAULT '',
        raw_text TEXT NOT NULL,
        instruction TEXT NOT NULL,
        engine TEXT NOT NULL DEFAULT 'codex_cli',
        commit_mode TEXT NOT NULL DEFAULT 'confirm_before_commit',
        direct_commit_requested INTEGER NOT NULL DEFAULT 0,
        project_id INTEGER NOT NULL DEFAULT 0,
        project_name TEXT NOT NULL DEFAULT '',
        project_root_path TEXT NOT NULL DEFAULT '',
        vcs_type TEXT NOT NULL DEFAULT 'none',
        vcs_branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        summary TEXT NOT NULL DEFAULT '',
        analysis TEXT NOT NULL DEFAULT '',
        verification TEXT NOT NULL DEFAULT '',
        commit_message TEXT NOT NULL DEFAULT '',
        suggested_chat_reply TEXT NOT NULL DEFAULT '',
        changed_files TEXT NOT NULL DEFAULT '[]',
        diff_preview TEXT NOT NULL DEFAULT '',
        commit_hash TEXT NOT NULL DEFAULT '',
        pushed INTEGER NOT NULL DEFAULT 0,
        reply_sent INTEGER NOT NULL DEFAULT 0,
        card_message_id TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_commands_status ON ai_commands(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_ai_commands_card_msg ON ai_commands(card_message_id);
      CREATE INDEX IF NOT EXISTS idx_ai_commands_created ON ai_commands(id DESC);
    `);

    // Idempotent schema migrations for existing DBs
    const cols = this.db.prepare("PRAGMA table_info(copilot_drafts)").all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === "digest_state")) {
      this.db.exec(
        "ALTER TABLE copilot_drafts ADD COLUMN digest_state TEXT NOT NULL DEFAULT 'none';",
      );
    }
    if (!cols.some((c) => c.name === "suggested_reaction")) {
      this.db.exec(
        "ALTER TABLE copilot_drafts ADD COLUMN suggested_reaction TEXT NOT NULL DEFAULT '';",
      );
    }
    if (!cols.some((c) => c.name === "reaction_sent")) {
      this.db.exec(
        "ALTER TABLE copilot_drafts ADD COLUMN reaction_sent TEXT NOT NULL DEFAULT '';",
      );
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_copilot_drafts_digest ON copilot_drafts(status, digest_state, id ASC);",
    );

    this.ensureMemorySearchIndexBackfilled();
  }

  checkpointWal(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Non-fatal if another reader holds a lock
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
        WHERE sender = ? AND body = ? AND status != 'filtered' AND created_at >= ?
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
        "(sender LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR ai_summary LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\')",
      );
      const like = `%${escapeSqlLike(opts.search.trim())}%`;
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

  /**
   * Prune old event rows by age (`retentionDays`) and row cap (`maxRows`)
   * so long-running daemon databases never grow without bound.
   */
  pruneOldEvents(opts: { maxRows?: number; retentionDays?: number } = {}): number {
    const maxRows = Math.max(100, Math.floor(opts.maxRows ?? 5000));
    const retentionDays = Math.max(1, Math.floor(opts.retentionDays ?? 30));
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();

    return this.transaction(() => {
      let deleted = 0;
      const ageRes = this.db
        .prepare("DELETE FROM events WHERE created_at < ?")
        .run(cutoffIso);
      deleted += Number(ageRes.changes ?? 0);

      const threshold = this.db
        .prepare("SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?")
        .get(maxRows - 1) as { id?: number } | undefined;
      if (threshold?.id !== undefined) {
        const capRes = this.db
          .prepare("DELETE FROM events WHERE id < ?")
          .run(Number(threshold.id));
        deleted += Number(capRes.changes ?? 0);
      }
      return deleted;
    });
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
      suggestedReaction: String(r.suggested_reaction ?? ""),
      editedReply: String(r.edited_reply ?? ""),
      cardMessageId: String(r.card_message_id ?? ""),
      replyMessageId: String(r.reply_message_id ?? ""),
      reactionSent: String(r.reaction_sent ?? ""),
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
    const cleanIds = messageIds.filter(Boolean);
    if (cleanIds.length === 0) return;
    this.transaction(() => {
      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `
        INSERT OR IGNORE INTO copilot_seen_messages (feishu_message_id, draft_id, created_at)
        VALUES (?, ?, ?)
        `,
      );
      for (const mid of cleanIds) {
        stmt.run(mid, draftId, now);
      }
    });
  }

  insertCopilotDraft(
    draft: Omit<
      CopilotDraftRecord,
      "id" | "digestState" | "suggestedReaction" | "reactionSent"
    > & {
      digestState?: CopilotDigestState;
      suggestedReaction?: string;
      reactionSent?: string;
    },
  ): CopilotDraftRecord {
    const digestState: CopilotDigestState = draft.digestState ?? "none";
    const suggestedReaction = draft.suggestedReaction ?? "";
    const reactionSent = draft.reactionSent ?? "";
    const res = this.db
      .prepare(
        `
        INSERT INTO copilot_drafts (
          feishu_message_id, chat_id, chat_name, chat_type, sender_id, sender_name,
          original_text, message_created_at, urgency, ai_summary, ai_reason,
          suggested_reply, suggested_reaction, edited_reply, card_message_id, reply_message_id, reaction_sent,
          status, digest_state, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        suggestedReaction,
        draft.editedReply,
        draft.cardMessageId,
        draft.replyMessageId,
        reactionSent,
        draft.status,
        digestState,
        draft.errorMessage,
        draft.createdAt,
        draft.updatedAt,
      );
    return {
      ...draft,
      digestState,
      suggestedReaction,
      reactionSent,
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

  getCopilotDraftByMessageId(feishuMessageId: string): CopilotDraftRecord | null {
    if (!feishuMessageId) return null;
    const row = this.db
      .prepare("SELECT * FROM copilot_drafts WHERE feishu_message_id = ? LIMIT 1")
      .get(feishuMessageId) as Record<string, unknown> | undefined;
    return row ? this.mapCopilotDraftRow(row) : null;
  }

  hasRecalledReaction(reactionId: string): boolean {
    if (!reactionId) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM copilot_recalled_reactions WHERE reaction_id = ? LIMIT 1")
      .get(reactionId);
    return Boolean(row);
  }

  markReactionRecalled(reactionId: string, feishuMessageId: string, draftId: number): void {
    if (!reactionId) return;
    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO copilot_recalled_reactions (reaction_id, feishu_message_id, draft_id, created_at)
        VALUES (?, ?, ?, ?)
        `,
      )
      .run(reactionId, feishuMessageId, draftId, new Date().toISOString());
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
        | "suggestedReaction"
        | "editedReply"
        | "cardMessageId"
        | "replyMessageId"
        | "reactionSent"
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
          suggested_reaction = ?,
          edited_reply = ?,
          card_message_id = ?,
          reply_message_id = ?,
          reaction_sent = ?,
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
        next.suggestedReaction,
        next.editedReply,
        next.cardMessageId,
        next.replyMessageId,
        next.reactionSent,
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
    opts: { limit?: number; status?: string; search?: string; chatId?: string } = {},
  ): CopilotDraftRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.chatId && opts.chatId.trim()) {
      clauses.push("chat_id = ?");
      params.push(opts.chatId.trim());
    }
    if (opts.search && opts.search.trim()) {
      clauses.push(
        "(chat_name LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\' OR original_text LIKE ? ESCAPE '\\' OR ai_summary LIKE ? ESCAPE '\\' OR suggested_reply LIKE ? ESCAPE '\\')",
      );
      const like = `%${escapeSqlLike(opts.search.trim())}%`;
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
    return this.transaction(() => {
      this.db.prepare("DELETE FROM copilot_seen_messages").run();
      this.db.prepare("DELETE FROM copilot_recalled_reactions").run();
      const res = this.db.prepare("DELETE FROM copilot_drafts").run();
      return Number(res.changes ?? 0);
    });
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
    const effectiveSeenHours = Math.max(retentionHours, seenRetentionHours);
    const seenCutoffIso = new Date(nowMs - effectiveSeenHours * 3600_000).toISOString();

    return this.transaction(() => {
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

      const seenRes = this.db
        .prepare("DELETE FROM copilot_seen_messages WHERE created_at < ?")
        .run(seenCutoffIso);

      this.db
        .prepare("DELETE FROM copilot_recalled_reactions WHERE created_at < ?")
        .run(seenCutoffIso);

      return {
        deletedDrafts: Number(delRes.changes ?? 0),
        prunedSeen: Number(seenRes.changes ?? 0),
      };
    });
  }

  // ---- Digital Memory Core (memories / reply_samples / contact_profiles) ----

  private mapMemoryRow(r: Record<string, unknown>): MemoryRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(r.tags ?? "[]"));
      if (Array.isArray(parsed)) {
        tags = parsed.map((t) => String(t).trim()).filter(Boolean);
      }
    } catch {
      tags = [];
    }
    return {
      id: Number(r.id),
      category: String(r.category ?? "fact") as MemoryCategory,
      title: String(r.title ?? ""),
      content: String(r.content ?? ""),
      contactName: String(r.contact_name ?? ""),
      chatId: String(r.chat_id ?? ""),
      chatName: String(r.chat_name ?? ""),
      sourceType: String(r.source_type ?? "manual") as MemorySourceType,
      sourceRef: String(r.source_ref ?? ""),
      dueText: String(r.due_text ?? ""),
      status: String(r.status ?? "open") as MemoryStatus,
      importance: String(r.importance ?? "normal") as Urgency,
      tags,
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  hasMemoryBySourceRef(sourceRef: string): boolean {
    if (!sourceRef) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM memories WHERE source_ref = ? LIMIT 1")
      .get(sourceRef);
    return Boolean(row);
  }

  hasMemoryBySourceRefPrefix(prefix: string): boolean {
    if (!prefix) return false;
    const like = `${escapeSqlLike(prefix)}%`;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM memories WHERE source_ref LIKE ? ESCAPE '\\' LIMIT 1")
      .get(like);
    return Boolean(row);
  }

  private syncMemorySearchTokens(
    rec: Pick<
      MemoryRecord,
      "id" | "title" | "content" | "contactName" | "chatName" | "dueText" | "tags"
    >,
  ): void {
    this.db.prepare("DELETE FROM memory_search_tokens WHERE memory_id = ?").run(rec.id);
    const tokens = extractIndexTokens([
      { text: rec.title, weight: 6 },
      { text: rec.tags.join(" "), weight: 5 },
      { text: `${rec.contactName} ${rec.chatName}`, weight: 4 },
      { text: rec.dueText, weight: 3 },
      { text: rec.content, weight: 2 },
    ]);
    if (tokens.size === 0) return;
    const insertStmt = this.db.prepare(
      "INSERT OR REPLACE INTO memory_search_tokens (token, memory_id, weight) VALUES (?, ?, ?)",
    );
    for (const [token, weight] of tokens) {
      insertStmt.run(token, rec.id, weight);
    }
  }

  private ensureMemorySearchIndexBackfilled(): void {
    const ver = this.getKv<string>("memory_search_index_version");
    if (ver === MEMORY_SEARCH_INDEX_VERSION) return;
    this.rebuildMemorySearchIndex();
  }

  rebuildMemorySearchIndex(): number {
    return this.transaction(() => {
      this.db.exec("DELETE FROM memory_search_tokens");
      const rows = this.db
        .prepare("SELECT * FROM memories")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        this.syncMemorySearchTokens(this.mapMemoryRow(row));
      }
      this.setKv("memory_search_index_version", MEMORY_SEARCH_INDEX_VERSION);
      return rows.length;
    });
  }

  private searchMemoryTokenScores(
    exactTokens: string[],
    prefixTerms: string[],
  ): Map<number, number> {
    const scores = new Map<number, number>();
    if (exactTokens.length === 0 && prefixTerms.length === 0) return scores;

    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM memories")
      .get() as { cnt?: number } | undefined;
    const totalDocs = Math.max(1, Number(totalRow?.cnt ?? 1));

    const exactStmt = this.db.prepare(
      "SELECT memory_id, weight FROM memory_search_tokens WHERE token = ? LIMIT 500",
    );
    for (const token of exactTokens) {
      const hits = exactStmt.all(token) as Array<{ memory_id: number; weight: number }>;
      if (hits.length === 0) continue;
      const idf = Math.log(1 + totalDocs / (1 + hits.length));
      for (const h of hits) {
        const id = Number(h.memory_id);
        scores.set(id, (scores.get(id) ?? 0) + Number(h.weight) * idf);
      }
    }

    const prefixStmt = this.db.prepare(
      `
      SELECT memory_id, MAX(weight) AS weight
      FROM memory_search_tokens
      WHERE token >= ? AND token < ?
      GROUP BY memory_id
      LIMIT 500
      `,
    );
    for (const prefix of prefixTerms) {
      const hits = prefixStmt.all(prefix, nextLexPrefix(prefix)) as Array<{
        memory_id: number;
        weight: number;
      }>;
      if (hits.length === 0) continue;
      const idf = Math.log(1 + totalDocs / (1 + hits.length));
      for (const h of hits) {
        const id = Number(h.memory_id);
        scores.set(id, (scores.get(id) ?? 0) + Number(h.weight) * idf);
      }
    }

    return scores;
  }

  insertMemory(
    input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> & {
      createdAt?: string;
      updatedAt?: string;
    },
  ): MemoryRecord {
    const now = new Date().toISOString();
    const createdAt = input.createdAt || now;
    const updatedAt = input.updatedAt || now;
    const cleanTags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `
          INSERT INTO memories (
            category, title, content, contact_name, chat_id, chat_name,
            source_type, source_ref, due_text, status, importance, tags,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          input.category,
          input.title.trim(),
          input.content.trim(),
          input.contactName.trim(),
          input.chatId.trim(),
          input.chatName.trim(),
          input.sourceType,
          input.sourceRef.trim(),
          input.dueText.trim(),
          input.status,
          input.importance,
          JSON.stringify(cleanTags),
          createdAt,
          updatedAt,
        );
      const record: MemoryRecord = {
        ...input,
        title: input.title.trim(),
        content: input.content.trim(),
        contactName: input.contactName.trim(),
        chatId: input.chatId.trim(),
        chatName: input.chatName.trim(),
        sourceRef: input.sourceRef.trim(),
        dueText: input.dueText.trim(),
        tags: cleanTags,
        createdAt,
        updatedAt,
        id: Number(res.lastInsertRowid ?? 0),
      };
      this.syncMemorySearchTokens(record);
      return record;
    });
  }

  getMemory(id: number): MemoryRecord | null {
    const row = this.db
      .prepare("SELECT * FROM memories WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMemoryRow(row) : null;
  }

  updateMemory(
    id: number,
    patch: Partial<
      Pick<
        MemoryRecord,
        | "category"
        | "title"
        | "content"
        | "contactName"
        | "chatName"
        | "dueText"
        | "status"
        | "importance"
        | "tags"
      >
    >,
  ): MemoryRecord | null {
    const existing = this.getMemory(id);
    if (!existing) return null;
    const updatedAt = new Date().toISOString();
    const next: MemoryRecord = {
      ...existing,
      ...patch,
      tags: patch.tags
        ? Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean)))
        : existing.tags,
      updatedAt,
    };
    this.transaction(() => {
      this.db
        .prepare(
          `
          UPDATE memories SET
            category = ?,
            title = ?,
            content = ?,
            contact_name = ?,
            chat_name = ?,
            due_text = ?,
            status = ?,
            importance = ?,
            tags = ?,
            updated_at = ?
          WHERE id = ?
          `,
        )
        .run(
          next.category,
          next.title,
          next.content,
          next.contactName,
          next.chatName,
          next.dueText,
          next.status,
          next.importance,
          JSON.stringify(next.tags),
          next.updatedAt,
          id,
        );
      this.syncMemorySearchTokens(next);
    });
    return next;
  }

  deleteMemory(id: number): boolean {
    const res = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listMemories(
    opts: {
      category?: string;
      status?: string;
      contactName?: string;
      chatId?: string;
      search?: string;
      limit?: number;
      orderByImportance?: boolean;
    } = {},
  ): MemoryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.category && opts.category !== "all") {
      clauses.push("category = ?");
      params.push(opts.category);
    }
    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.chatId?.trim()) {
      clauses.push("chat_id = ?");
      params.push(opts.chatId.trim());
    }
    if (opts.contactName?.trim()) {
      clauses.push("contact_name LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(opts.contactName.trim())}%`);
    }

    const parsedQuery = parseSearchQuery(opts.search ?? "");
    const terms = parsedQuery.rawTerms;
    const limit = Math.max(1, Math.min(opts.limit ?? 80, 300));
    const orderSql = opts.orderByImportance
      ? "CASE importance WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC, id DESC"
      : "id DESC";

    let records: MemoryRecord[];
    let tokenScores: Map<number, number> | null = null;

    if (terms.length > 0 && parsedQuery.canUseIndex) {
      tokenScores = this.searchMemoryTokenScores(
        parsedQuery.exactTokens,
        parsedQuery.prefixTerms,
      );
      if (tokenScores.size === 0) return [];
      const candidateIds = Array.from(tokenScores.entries())
        .sort((a, b) => b[1] - a[1] || b[0] - a[0])
        .slice(0, 300)
        .map(([id]) => id);
      const placeholders = candidateIds.map(() => "?").join(", ");
      const indexedClauses = [...clauses, `id IN (${placeholders})`];
      const indexedParams = [...params, ...candidateIds];
      const where = `WHERE ${indexedClauses.join(" AND ")}`;
      const rows = this.db
        .prepare(`SELECT * FROM memories ${where}`)
        .all(...indexedParams) as Array<Record<string, unknown>>;
      const lowerTerms = terms.map((t) => t.toLowerCase());
      // Verify exact multi-term AND substring match to prevent bigram collision false positives
      records = rows
        .map((r) => this.mapMemoryRow(r))
        .filter((rec) => {
          const hay =
            `${rec.title}\n${rec.content}\n${rec.contactName}\n${rec.chatName}\n${rec.tags.join(" ")}\n${rec.dueText}`.toLowerCase();
          return lowerTerms.every((t) => hay.includes(t));
        });
    } else {
      if (terms.length > 0) {
        const termClauses: string[] = [];
        for (const term of terms) {
          const like = `%${escapeSqlLike(term)}%`;
          termClauses.push(
            "(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR contact_name LIKE ? ESCAPE '\\' OR chat_name LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR due_text LIKE ? ESCAPE '\\')",
          );
          params.push(like, like, like, like, like, like);
        }
        clauses.push(`(${termClauses.join(" AND ")})`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(limit);
      const rows = this.db
        .prepare(`SELECT * FROM memories ${where} ORDER BY ${orderSql} LIMIT ?`)
        .all(...params) as Array<Record<string, unknown>>;
      records = rows.map((r) => this.mapMemoryRow(r));
    }

    if (terms.length === 0) return records;

    // Relevance-score multi-term matches combining IDF token score + field hits
    const lowerTerms = terms.map((t) => t.toLowerCase());
    return records
      .map((rec) => {
        let score = tokenScores ? (tokenScores.get(rec.id) ?? 0) : 0;
        const titleL = rec.title.toLowerCase();
        const contentL = rec.content.toLowerCase();
        const contactL = rec.contactName.toLowerCase();
        const tagsL = rec.tags.join(" ").toLowerCase();
        for (const t of lowerTerms) {
          if (titleL.includes(t)) score += 6;
          if (tagsL.includes(t)) score += 4;
          if (contactL.includes(t)) score += 3;
          if (contentL.includes(t)) score += 2;
        }
        if (rec.status === "open" && rec.category === "commitment") score += 2;
        if (rec.importance === "high") score += 1;
        return { rec, score };
      })
      .sort((a, b) => b.score - a.score || b.rec.id - a.rec.id)
      .slice(0, limit)
      .map((x) => x.rec);
  }

  recallMemoriesForContext(opts: {
    chatId?: string;
    contactName?: string;
    chatName?: string;
    keywords?: string[];
    limit?: number;
  }): MemoryRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 5, 20));
    const chatId = (opts.chatId ?? "").trim();
    const contactName = (opts.contactName ?? "").trim();
    const chatName = (opts.chatName ?? "").trim();
    const contactL = contactName.toLowerCase();
    const chatNameL = chatName.toLowerCase();
    const kws = (opts.keywords ?? [])
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k.length >= 2)
      .slice(0, 10);

    // Gather candidates from targeted SQL queries (only active status = 'open', avoiding done/archived
    // AND eliminating the 200-row recency cliff so older global preferences & facts stay recallable).
    const poolById = new Map<number, MemoryRecord>();
    const addRows = (rows: Array<Record<string, unknown>>) => {
      for (const row of rows) {
        const rec = this.mapMemoryRow(row);
        if (!poolById.has(rec.id)) poolById.set(rec.id, rec);
      }
    };

    // 1) All active global preferences (never lost regardless of total memory count)
    addRows(
      this.db
        .prepare(
          `
          SELECT * FROM memories
          WHERE status = 'open' AND category = 'preference' AND contact_name = '' AND chat_id = ''
          ORDER BY id DESC
          LIMIT 50
          `,
        )
        .all() as Array<Record<string, unknown>>,
    );

    // 2) Active memories bound to this chat / contact / chat name
    const ctxClauses: string[] = [];
    const ctxParams: string[] = [];
    if (chatId) {
      ctxClauses.push("chat_id = ?");
      ctxParams.push(chatId);
    }
    if (contactName) {
      ctxClauses.push("LOWER(contact_name) = ?");
      ctxParams.push(contactL);
      if (contactName.length >= 2) {
        ctxClauses.push("contact_name LIKE ? ESCAPE '\\'");
        ctxParams.push(`%${escapeSqlLike(contactName)}%`);
      }
    }
    if (chatName) {
      ctxClauses.push("LOWER(chat_name) = ?");
      ctxParams.push(chatNameL);
    }
    if (ctxClauses.length > 0) {
      addRows(
        this.db
          .prepare(
            `SELECT * FROM memories WHERE status = 'open' AND (${ctxClauses.join(" OR ")}) ORDER BY id DESC LIMIT 80`,
          )
          .all(...ctxParams) as Array<Record<string, unknown>>,
      );
    }

    // 3) Keyword-matched active memories across entire history via B-tree inverted index (IDF/BM25 ranked)
    let recallTokenScores: Map<number, number> | null = null;
    if (kws.length > 0) {
      const parsedKw = parseSearchQuery(kws.join(" "), 10);
      if (parsedKw.exactTokens.length > 0 || parsedKw.prefixTerms.length > 0) {
        recallTokenScores = this.searchMemoryTokenScores(
          parsedKw.exactTokens,
          parsedKw.prefixTerms,
        );
        const candidateIds = Array.from(recallTokenScores.entries())
          .sort((a, b) => b[1] - a[1] || b[0] - a[0])
          .slice(0, 80)
          .map(([id]) => id);
        if (candidateIds.length > 0) {
          const placeholders = candidateIds.map(() => "?").join(", ");
          addRows(
            this.db
              .prepare(
                `SELECT * FROM memories WHERE status = 'open' AND id IN (${placeholders})`,
              )
              .all(...candidateIds) as Array<Record<string, unknown>>,
          );
        }
      } else {
        const kwClauses: string[] = [];
        const kwParams: string[] = [];
        for (const kw of kws.slice(0, 6)) {
          const like = `%${escapeSqlLike(kw)}%`;
          kwClauses.push(
            "(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')",
          );
          kwParams.push(like, like, like);
        }
        addRows(
          this.db
            .prepare(
              `SELECT * FROM memories WHERE status = 'open' AND (${kwClauses.join(" OR ")}) ORDER BY id DESC LIMIT 80`,
            )
            .all(...kwParams) as Array<Record<string, unknown>>,
        );
      }
    }

    // 4) Recent active memories fallback pool
    addRows(
      this.db
        .prepare("SELECT * FROM memories WHERE status = 'open' ORDER BY id DESC LIMIT 120")
        .all() as Array<Record<string, unknown>>,
    );

    const scored: Array<{ rec: MemoryRecord; score: number }> = [];
    for (const rec of poolById.values()) {
      let score = 0;
      if (chatId && rec.chatId && rec.chatId === chatId) score += 10;
      if (contactL && rec.contactName.toLowerCase() === contactL) score += 9;
      else if (contactL.length >= 2 && rec.contactName.toLowerCase().includes(contactL)) score += 5;
      if (chatNameL && rec.chatName.toLowerCase() === chatNameL) score += 6;
      if (rec.category === "preference" && !rec.contactName && !rec.chatId) score += 4;

      const haystack = `${rec.title} ${rec.content} ${rec.tags.join(" ")}`.toLowerCase();
      let kwHits = 0;
      for (const kw of kws) {
        if (haystack.includes(kw)) {
          score += 3;
          kwHits += 1;
        }
      }
      if (kwHits > 0 && recallTokenScores) {
        score += Math.min(12, (recallTokenScores.get(rec.id) ?? 0) * 0.6);
      }

      if (score <= 0) continue;
      if (rec.status === "open" && rec.category === "commitment") score += 3;
      if (rec.importance === "high") score += 2;
      scored.push({ rec, score });
    }

    return scored
      .sort((a, b) => b.score - a.score || b.rec.id - a.rec.id)
      .slice(0, limit)
      .map((s) => s.rec);
  }

  // ---- Reply Style Samples ----

  private mapReplySampleRow(r: Record<string, unknown>): ReplySampleRecord {
    return {
      id: Number(r.id),
      chatId: String(r.chat_id ?? ""),
      chatName: String(r.chat_name ?? ""),
      chatType: (String(r.chat_type ?? "p2p") === "group" ? "group" : "p2p") as CopilotChatType,
      contactName: String(r.contact_name ?? ""),
      incomingText: String(r.incoming_text ?? ""),
      aiDraft: String(r.ai_draft ?? ""),
      finalReply: String(r.final_reply ?? ""),
      wasEdited: Number(r.was_edited ?? 0) === 1,
      draftId: Number(r.draft_id ?? 0),
      createdAt: String(r.created_at ?? ""),
    };
  }

  hasReplySampleByDraftId(draftId: number): boolean {
    if (!draftId || draftId <= 0) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM reply_samples WHERE draft_id = ? LIMIT 1")
      .get(draftId);
    return Boolean(row);
  }

  insertReplySample(
    sample: Omit<ReplySampleRecord, "id" | "createdAt"> & { createdAt?: string },
  ): ReplySampleRecord {
    const createdAt = sample.createdAt || new Date().toISOString();
    const res = this.db
      .prepare(
        `
        INSERT INTO reply_samples (
          chat_id, chat_name, chat_type, contact_name,
          incoming_text, ai_draft, final_reply, was_edited, draft_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        sample.chatId.trim(),
        sample.chatName.trim(),
        sample.chatType,
        sample.contactName.trim(),
        sample.incomingText.trim(),
        sample.aiDraft.trim(),
        sample.finalReply.trim(),
        sample.wasEdited ? 1 : 0,
        sample.draftId || 0,
        createdAt,
      );
    return {
      ...sample,
      createdAt,
      id: Number(res.lastInsertRowid ?? 0),
    };
  }

  listReplySamples(opts: { limit?: number; contactName?: string } = {}): ReplySampleRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const q = opts.contactName?.trim();
    const rows = q
      ? (this.db
          .prepare(
            `
            SELECT * FROM reply_samples
            WHERE contact_name LIKE ? ESCAPE '\\'
               OR chat_name LIKE ? ESCAPE '\\'
               OR incoming_text LIKE ? ESCAPE '\\'
               OR final_reply LIKE ? ESCAPE '\\'
            ORDER BY id DESC LIMIT ?
            `,
          )
          .all(
            `%${escapeSqlLike(q)}%`,
            `%${escapeSqlLike(q)}%`,
            `%${escapeSqlLike(q)}%`,
            `%${escapeSqlLike(q)}%`,
            limit,
          ) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM reply_samples ORDER BY id DESC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapReplySampleRow(r));
  }

  findReplySamplesForContext(opts: {
    chatId?: string;
    contactName?: string;
    chatType?: CopilotChatType;
    limit?: number;
  }): ReplySampleRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 4, 10));
    const picked: ReplySampleRecord[] = [];
    const seen = new Set<number>();

    const pushRows = (rows: Array<Record<string, unknown>>) => {
      for (const r of rows) {
        const mapped = this.mapReplySampleRow(r);
        if (seen.has(mapped.id)) continue;
        seen.add(mapped.id);
        picked.push(mapped);
        if (picked.length >= limit) break;
      }
    };

    if (opts.chatId?.trim()) {
      pushRows(
        this.db
          .prepare(
            "SELECT * FROM reply_samples WHERE chat_id = ? ORDER BY was_edited DESC, id DESC LIMIT ?",
          )
          .all(opts.chatId.trim(), limit) as Array<Record<string, unknown>>,
      );
    }
    if (picked.length < limit && opts.contactName?.trim()) {
      pushRows(
        this.db
          .prepare(
            "SELECT * FROM reply_samples WHERE contact_name = ? ORDER BY was_edited DESC, id DESC LIMIT ?",
          )
          .all(opts.contactName.trim(), limit) as Array<Record<string, unknown>>,
      );
    }
    if (picked.length < limit && opts.chatType) {
      pushRows(
        this.db
          .prepare(
            "SELECT * FROM reply_samples WHERE chat_type = ? ORDER BY was_edited DESC, id DESC LIMIT ?",
          )
          .all(opts.chatType, limit) as Array<Record<string, unknown>>,
      );
    }
    if (picked.length < limit) {
      pushRows(
        this.db
          .prepare("SELECT * FROM reply_samples ORDER BY was_edited DESC, id DESC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>,
      );
    }
    return picked;
  }

  deleteReplySample(id: number): boolean {
    const res = this.db.prepare("DELETE FROM reply_samples WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Contact Profiles ----

  private mapContactProfileRow(r: Record<string, unknown>): ContactProfileRecord {
    return {
      id: Number(r.id),
      chatId: String(r.chat_id ?? ""),
      contactName: String(r.contact_name ?? ""),
      chatType: (String(r.chat_type ?? "p2p") === "group" ? "group" : "p2p") as CopilotChatType,
      relationship: String(r.relationship ?? ""),
      tonePreference: String(r.tone_preference ?? ""),
      notes: String(r.notes ?? ""),
      sampleCount: Number(r.sample_count ?? 0),
      lastInteractionAt: String(r.last_interaction_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  upsertContactProfile(input: {
    chatId?: string;
    contactName: string;
    chatType?: CopilotChatType;
    relationship?: string;
    tonePreference?: string;
    notes?: string;
    incrementSamples?: number;
    lastInteractionAt?: string;
  }): ContactProfileRecord {
    const chatId = (input.chatId ?? "").trim();
    const contactName = input.contactName.trim();
    const chatType: CopilotChatType = input.chatType === "group" ? "group" : "p2p";
    const now = new Date().toISOString();
    const lastInteractionAt = input.lastInteractionAt || now;
    const inc = input.incrementSamples ?? 0;

    let existing = this.db
      .prepare("SELECT * FROM contact_profiles WHERE chat_id = ? AND contact_name = ? LIMIT 1")
      .get(chatId, contactName) as Record<string, unknown> | undefined;

    // Adopt manually-created profile (`chat_id = ''`) when a real reply arrives with a concrete `chatId`,
    // so auto-created blank rows NEVER shadow user-configured persona preferences!
    let adoptedChatId = chatId;
    if (!existing && chatId) {
      existing = this.db
        .prepare("SELECT * FROM contact_profiles WHERE chat_id = '' AND contact_name = ? LIMIT 1")
        .get(contactName) as Record<string, unknown> | undefined;
    } else if (!existing && !chatId) {
      // If user edits/creates a profile by name in UI and a chat-bound row already exists, enrich it directly
      const byName = this.db
        .prepare("SELECT * FROM contact_profiles WHERE contact_name = ? ORDER BY updated_at DESC LIMIT 1")
        .get(contactName) as Record<string, unknown> | undefined;
      if (byName) {
        existing = byName;
        adoptedChatId = String(byName.chat_id ?? "");
      }
    }

    if (existing) {
      const cur = this.mapContactProfileRow(existing);
      const nextChatId = adoptedChatId || cur.chatId;
      const nextRel = input.relationship !== undefined ? input.relationship.trim() : cur.relationship;
      const nextTone =
        input.tonePreference !== undefined ? input.tonePreference.trim() : cur.tonePreference;
      const nextNotes = input.notes !== undefined ? input.notes.trim() : cur.notes;
      const nextSamples = Math.max(0, cur.sampleCount + inc);
      this.db
        .prepare(
          `
          UPDATE contact_profiles SET
            chat_id = ?,
            chat_type = ?,
            relationship = ?,
            tone_preference = ?,
            notes = ?,
            sample_count = ?,
            last_interaction_at = ?,
            updated_at = ?
          WHERE id = ?
          `,
        )
        .run(
          nextChatId,
          chatType,
          nextRel,
          nextTone,
          nextNotes,
          nextSamples,
          lastInteractionAt,
          now,
          cur.id,
        );
      return {
        ...cur,
        chatId: nextChatId,
        chatType,
        relationship: nextRel,
        tonePreference: nextTone,
        notes: nextNotes,
        sampleCount: nextSamples,
        lastInteractionAt,
        updatedAt: now,
      };
    }

    const res = this.db
      .prepare(
        `
        INSERT INTO contact_profiles (
          chat_id, contact_name, chat_type, relationship, tone_preference,
          notes, sample_count, last_interaction_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        chatId,
        contactName,
        chatType,
        (input.relationship ?? "").trim(),
        (input.tonePreference ?? "").trim(),
        (input.notes ?? "").trim(),
        Math.max(0, inc),
        lastInteractionAt,
        now,
      );
    return {
      id: Number(res.lastInsertRowid ?? 0),
      chatId,
      contactName,
      chatType,
      relationship: (input.relationship ?? "").trim(),
      tonePreference: (input.tonePreference ?? "").trim(),
      notes: (input.notes ?? "").trim(),
      sampleCount: Math.max(0, inc),
      lastInteractionAt,
      updatedAt: now,
    };
  }

  getContactProfile(id: number): ContactProfileRecord | null {
    const row = this.db
      .prepare("SELECT * FROM contact_profiles WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapContactProfileRow(row) : null;
  }

  findContactProfile(opts: { chatId?: string; contactName?: string }): ContactProfileRecord | null {
    const byChatRow = opts.chatId?.trim()
      ? (this.db
          .prepare("SELECT * FROM contact_profiles WHERE chat_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(opts.chatId.trim()) as Record<string, unknown> | undefined)
      : undefined;
    const byNameRow = opts.contactName?.trim()
      ? (this.db
          .prepare(
            "SELECT * FROM contact_profiles WHERE contact_name = ? ORDER BY updated_at DESC LIMIT 1",
          )
          .get(opts.contactName.trim()) as Record<string, unknown> | undefined)
      : undefined;

    const byChat = byChatRow ? this.mapContactProfileRow(byChatRow) : null;
    const byName = byNameRow ? this.mapContactProfileRow(byNameRow) : null;

    if (byChat && byName && byChat.id !== byName.id) {
      return {
        ...byChat,
        relationship: byChat.relationship || byName.relationship,
        tonePreference: byChat.tonePreference || byName.tonePreference,
        notes: byChat.notes || byName.notes,
      };
    }
    return byChat ?? byName;
  }

  listContactProfiles(opts: { limit?: number; search?: string } = {}): ContactProfileRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 300));
    if (opts.search?.trim()) {
      const like = `%${escapeSqlLike(opts.search.trim())}%`;
      const rows = this.db
        .prepare(
          `
          SELECT * FROM contact_profiles
          WHERE contact_name LIKE ? ESCAPE '\\' OR relationship LIKE ? ESCAPE '\\' OR tone_preference LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\'
          ORDER BY sample_count DESC, last_interaction_at DESC
          LIMIT ?
          `,
        )
        .all(like, like, like, like, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapContactProfileRow(r));
    }
    const rows = this.db
      .prepare(
        "SELECT * FROM contact_profiles ORDER BY sample_count DESC, last_interaction_at DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapContactProfileRow(r));
  }

  updateContactProfile(
    id: number,
    patch: Partial<Pick<ContactProfileRecord, "contactName" | "chatType" | "relationship" | "tonePreference" | "notes">>,
  ): ContactProfileRecord | null {
    const cur = this.getContactProfile(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const next: ContactProfileRecord = {
      ...cur,
      ...(patch.contactName !== undefined ? { contactName: patch.contactName.trim() } : {}),
      ...(patch.chatType !== undefined ? { chatType: patch.chatType } : {}),
      ...(patch.relationship !== undefined ? { relationship: patch.relationship.trim() } : {}),
      ...(patch.tonePreference !== undefined ? { tonePreference: patch.tonePreference.trim() } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes.trim() } : {}),
      updatedAt: now,
    };
    this.db
      .prepare(
        `
        UPDATE contact_profiles SET
          contact_name = ?,
          chat_type = ?,
          relationship = ?,
          tone_preference = ?,
          notes = ?,
          updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        next.contactName,
        next.chatType,
        next.relationship,
        next.tonePreference,
        next.notes,
        next.updatedAt,
        id,
      );
    return next;
  }

  deleteContactProfile(id: number): boolean {
    const res = this.db.prepare("DELETE FROM contact_profiles WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  getMemoryStats(): MemoryStats {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const todayIso = startOfDay.toISOString();

    const totalMem = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM memories").get() as { cnt?: number }
    )?.cnt ?? 0;
    const openComm = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE category = 'commitment' AND status = 'open'")
        .get() as { cnt?: number }
    )?.cnt ?? 0;
    const doneComm = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE category = 'commitment' AND status = 'done'")
        .get() as { cnt?: number }
    )?.cnt ?? 0;
    const totalContacts = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM contact_profiles").get() as { cnt?: number }
    )?.cnt ?? 0;
    const totalSamples = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM reply_samples").get() as { cnt?: number }
    )?.cnt ?? 0;
    const totalProjects = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM local_projects").get() as { cnt?: number }
    )?.cnt ?? 0;
    const todayMem = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE created_at >= ?")
        .get(todayIso) as { cnt?: number }
    )?.cnt ?? 0;
    const todaySamples = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM reply_samples WHERE created_at >= ?")
        .get(todayIso) as { cnt?: number }
    )?.cnt ?? 0;
    const lastRecapDate = this.getKv<string>("memory_last_recap_date", null);

    return {
      totalMemories: Number(totalMem),
      openCommitments: Number(openComm),
      doneCommitments: Number(doneComm),
      totalContacts: Number(totalContacts),
      totalSamples: Number(totalSamples),
      totalProjects: Number(totalProjects),
      todayMemories: Number(todayMem),
      todaySamples: Number(todaySamples),
      lastRecapDate,
    };
  }

  // ---- Local Projects & File Index ----

  private parseStringList(raw: unknown): string[] {
    try {
      const parsed = JSON.parse(String(raw ?? "[]"));
      return Array.isArray(parsed)
        ? Array.from(new Set(parsed.map((s) => String(s).trim()).filter(Boolean)))
        : [];
    } catch {
      return [];
    }
  }

  private mapLocalProjectRow(r: Record<string, unknown>): LocalProjectRecord {
    return {
      id: Number(r.id),
      name: String(r.name ?? ""),
      rootPath: String(r.root_path ?? ""),
      description: String(r.description ?? ""),
      techStack: this.parseStringList(r.tech_stack),
      gitBranch: String(r.git_branch ?? ""),
      aliases: this.parseStringList(r.aliases),
      boundChats: this.parseStringList(r.bound_chats),
      fileCount: Number(r.file_count ?? 0),
      lastIndexedAt: r.last_indexed_at ? String(r.last_indexed_at) : null,
      enabled: Number(r.enabled ?? 1) === 1,
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  upsertLocalProject(input: {
    name: string;
    rootPath: string;
    description?: string;
    techStack?: string[];
    gitBranch?: string;
    aliases?: string[];
    boundChats?: string[];
    enabled?: boolean;
  }): LocalProjectRecord {
    const normalizedRoot = path.resolve(input.rootPath.trim());
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM local_projects WHERE root_path = ? LIMIT 1")
      .get(normalizedRoot) as Record<string, unknown> | undefined;

    if (existing) {
      const cur = this.mapLocalProjectRow(existing);
      const next: LocalProjectRecord = {
        ...cur,
        name: input.name.trim() || cur.name,
        description: input.description !== undefined ? input.description.trim() : cur.description,
        techStack: input.techStack !== undefined ? input.techStack : cur.techStack,
        gitBranch: input.gitBranch !== undefined ? input.gitBranch.trim() : cur.gitBranch,
        aliases: input.aliases !== undefined ? input.aliases : cur.aliases,
        boundChats: input.boundChats !== undefined ? input.boundChats : cur.boundChats,
        enabled: input.enabled !== undefined ? input.enabled : cur.enabled,
        updatedAt: now,
      };
      this.db
        .prepare(
          `
          UPDATE local_projects SET
            name = ?, description = ?, tech_stack = ?, git_branch = ?,
            aliases = ?, bound_chats = ?, enabled = ?, updated_at = ?
          WHERE id = ?
          `,
        )
        .run(
          next.name,
          next.description,
          JSON.stringify(next.techStack),
          next.gitBranch,
          JSON.stringify(next.aliases),
          JSON.stringify(next.boundChats),
          next.enabled ? 1 : 0,
          now,
          cur.id,
        );
      return next;
    }

    const techStack = Array.from(new Set((input.techStack ?? []).map((s) => s.trim()).filter(Boolean)));
    const aliases = Array.from(new Set((input.aliases ?? []).map((s) => s.trim()).filter(Boolean)));
    const boundChats = Array.from(new Set((input.boundChats ?? []).map((s) => s.trim()).filter(Boolean)));
    const enabled = input.enabled !== false;

    const res = this.db
      .prepare(
        `
        INSERT INTO local_projects (
          name, root_path, description, tech_stack, git_branch,
          aliases, bound_chats, file_count, last_indexed_at, enabled,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)
        `,
      )
      .run(
        input.name.trim(),
        normalizedRoot,
        (input.description ?? "").trim(),
        JSON.stringify(techStack),
        (input.gitBranch ?? "").trim(),
        JSON.stringify(aliases),
        JSON.stringify(boundChats),
        enabled ? 1 : 0,
        now,
        now,
      );

    return {
      id: Number(res.lastInsertRowid ?? 0),
      name: input.name.trim(),
      rootPath: normalizedRoot,
      description: (input.description ?? "").trim(),
      techStack,
      gitBranch: (input.gitBranch ?? "").trim(),
      aliases,
      boundChats,
      fileCount: 0,
      lastIndexedAt: null,
      enabled,
      createdAt: now,
      updatedAt: now,
    };
  }

  getLocalProject(id: number): LocalProjectRecord | null {
    const row = this.db
      .prepare("SELECT * FROM local_projects WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapLocalProjectRow(row) : null;
  }

  listLocalProjects(opts: { enabledOnly?: boolean } = {}): LocalProjectRecord[] {
    const sql = opts.enabledOnly
      ? "SELECT * FROM local_projects WHERE enabled = 1 ORDER BY id DESC"
      : "SELECT * FROM local_projects ORDER BY id DESC";
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLocalProjectRow(r));
  }

  updateLocalProject(
    id: number,
    patch: Partial<
      Pick<
        LocalProjectRecord,
        | "name"
        | "description"
        | "techStack"
        | "gitBranch"
        | "aliases"
        | "boundChats"
        | "fileCount"
        | "lastIndexedAt"
        | "enabled"
      >
    >,
  ): LocalProjectRecord | null {
    const cur = this.getLocalProject(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const next: LocalProjectRecord = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
      ...(patch.techStack !== undefined ? { techStack: patch.techStack } : {}),
      ...(patch.gitBranch !== undefined ? { gitBranch: patch.gitBranch.trim() } : {}),
      ...(patch.aliases !== undefined ? { aliases: patch.aliases } : {}),
      ...(patch.boundChats !== undefined ? { boundChats: patch.boundChats } : {}),
      ...(patch.fileCount !== undefined ? { fileCount: patch.fileCount } : {}),
      ...(patch.lastIndexedAt !== undefined ? { lastIndexedAt: patch.lastIndexedAt } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: now,
    };
    this.db
      .prepare(
        `
        UPDATE local_projects SET
          name = ?, description = ?, tech_stack = ?, git_branch = ?,
          aliases = ?, bound_chats = ?, file_count = ?, last_indexed_at = ?,
          enabled = ?, updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        next.name,
        next.description,
        JSON.stringify(next.techStack),
        next.gitBranch,
        JSON.stringify(next.aliases),
        JSON.stringify(next.boundChats),
        next.fileCount,
        next.lastIndexedAt,
        next.enabled ? 1 : 0,
        now,
        id,
      );
    return next;
  }

  deleteLocalProject(id: number): boolean {
    return this.transaction(() => {
      this.db.prepare("DELETE FROM project_files WHERE project_id = ?").run(id);
      const res = this.db.prepare("DELETE FROM local_projects WHERE id = ?").run(id);
      return Number(res.changes ?? 0) > 0;
    });
  }

  replaceProjectFiles(
    projectId: number,
    files: Array<{
      relPath: string;
      ext: string;
      headings: string[];
      sizeBytes: number;
      mtimeMs: number;
    }>,
  ): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM project_files WHERE project_id = ?").run(projectId);
      const stmt = this.db.prepare(
        `
        INSERT OR REPLACE INTO project_files (project_id, rel_path, ext, headings, size_bytes, mtime_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        `,
      );
      for (const f of files) {
        stmt.run(
          projectId,
          f.relPath,
          f.ext,
          JSON.stringify(f.headings.slice(0, 16)),
          f.sizeBytes,
          f.mtimeMs,
        );
      }
    });
  }

  listProjectFiles(projectId: number, limit = 2500): ProjectFileEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM project_files WHERE project_id = ? LIMIT ?")
      .all(projectId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      projectId: Number(r.project_id),
      relPath: String(r.rel_path ?? ""),
      ext: String(r.ext ?? ""),
      headings: this.parseStringList(r.headings),
      sizeBytes: Number(r.size_bytes ?? 0),
      mtimeMs: Number(r.mtime_ms ?? 0),
    }));
  }

  getTodayCopilotActivity(): { sentToday: number; draftsToday: number; pendingTotal: number } {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const todayIso = startOfDay.toISOString();

    const sentToday = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM copilot_drafts WHERE status = 'sent' AND updated_at >= ?")
        .get(todayIso) as { cnt?: number }
    )?.cnt ?? 0;
    const draftsToday = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM copilot_drafts WHERE created_at >= ?")
        .get(todayIso) as { cnt?: number }
    )?.cnt ?? 0;
    const pendingTotal = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM copilot_drafts WHERE status IN ('pending', 'sending')")
        .get() as { cnt?: number }
    )?.cnt ?? 0;

    return {
      sentToday: Number(sentToday),
      draftsToday: Number(draftsToday),
      pendingTotal: Number(pendingTotal),
    };
  }

  // ---- /ai Chat Commands ----

  private mapAiCommandRow(r: Record<string, unknown>): AiCommandRecord {
    let changedFiles: AiCommandChangedFile[] = [];
    try {
      const parsed = JSON.parse(String(r.changed_files ?? "[]"));
      if (Array.isArray(parsed)) {
        changedFiles = parsed
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => ({
            status: String(item.status ?? "M"),
            relPath: String(item.relPath ?? ""),
            ...(item.wasPreExistingDirty ? { wasPreExistingDirty: true } : {}),
          }))
          .filter((item) => Boolean(item.relPath));
      }
    } catch {
      changedFiles = [];
    }

    return {
      id: Number(r.id),
      feishuMessageId: String(r.feishu_message_id ?? ""),
      sourceChannel: String(r.source_channel ?? "polling") as AiCommandSourceChannel,
      chatId: String(r.chat_id ?? ""),
      chatName: String(r.chat_name ?? ""),
      chatType: String(r.chat_type ?? "p2p") === "group" ? "group" : "p2p",
      isBotDm: Boolean(Number(r.is_bot_dm ?? 0)),
      parentMessageId: String(r.parent_message_id ?? ""),
      linkedDraftId: Number(r.linked_draft_id ?? 0),
      linkedChatId: String(r.linked_chat_id ?? ""),
      linkedChatName: String(r.linked_chat_name ?? ""),
      linkedChatType: String(r.linked_chat_type ?? "p2p") === "group" ? "group" : "p2p",
      linkedSenderName: String(r.linked_sender_name ?? ""),
      rawText: String(r.raw_text ?? ""),
      instruction: String(r.instruction ?? ""),
      engine: String(r.engine ?? "codex_cli") as AiCommandEngine,
      commitMode: String(r.commit_mode ?? "confirm_before_commit") as AiCommandCommitMode,
      directCommitRequested: Boolean(Number(r.direct_commit_requested ?? 0)),
      projectId: Number(r.project_id ?? 0),
      projectName: String(r.project_name ?? ""),
      projectRootPath: String(r.project_root_path ?? ""),
      vcsType: String(r.vcs_type ?? "none") as AiCommandVcsType,
      vcsBranch: String(r.vcs_branch ?? ""),
      status: String(r.status ?? "queued") as AiCommandStatus,
      summary: String(r.summary ?? ""),
      analysis: String(r.analysis ?? ""),
      verification: String(r.verification ?? ""),
      commitMessage: String(r.commit_message ?? ""),
      suggestedChatReply: String(r.suggested_chat_reply ?? ""),
      changedFiles,
      diffPreview: String(r.diff_preview ?? ""),
      commitHash: String(r.commit_hash ?? ""),
      pushed: Boolean(Number(r.pushed ?? 0)),
      replySent: Boolean(Number(r.reply_sent ?? 0)),
      cardMessageId: String(r.card_message_id ?? ""),
      errorMessage: String(r.error_message ?? ""),
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  hasAiCommandByMessageId(feishuMessageId: string): boolean {
    if (!feishuMessageId) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM ai_commands WHERE feishu_message_id = ? LIMIT 1")
      .get(feishuMessageId);
    return Boolean(row);
  }

  insertAiCommand(
    input: Omit<AiCommandRecord, "id" | "createdAt" | "updatedAt"> & {
      createdAt?: string;
      updatedAt?: string;
    },
  ): AiCommandRecord {
    const now = new Date().toISOString();
    const createdAt = input.createdAt || now;
    const updatedAt = input.updatedAt || now;
    const res = this.db
      .prepare(
        `
        INSERT INTO ai_commands (
          feishu_message_id, source_channel, chat_id, chat_name, chat_type, is_bot_dm,
          parent_message_id, linked_draft_id, linked_chat_id, linked_chat_name, linked_chat_type, linked_sender_name,
          raw_text, instruction, engine, commit_mode, direct_commit_requested,
          project_id, project_name, project_root_path, vcs_type, vcs_branch,
          status, summary, analysis, verification, commit_message, suggested_chat_reply,
          changed_files, diff_preview, commit_hash, pushed, reply_sent, card_message_id,
          error_message, duration_ms, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        `,
      )
      .run(
        input.feishuMessageId,
        input.sourceChannel,
        input.chatId,
        input.chatName,
        input.chatType,
        input.isBotDm ? 1 : 0,
        input.parentMessageId,
        input.linkedDraftId,
        input.linkedChatId,
        input.linkedChatName,
        input.linkedChatType,
        input.linkedSenderName,
        input.rawText,
        input.instruction,
        input.engine,
        input.commitMode,
        input.directCommitRequested ? 1 : 0,
        input.projectId,
        input.projectName,
        input.projectRootPath,
        input.vcsType,
        input.vcsBranch,
        input.status,
        input.summary,
        input.analysis,
        input.verification,
        input.commitMessage,
        input.suggestedChatReply,
        JSON.stringify(input.changedFiles ?? []),
        input.diffPreview,
        input.commitHash,
        input.pushed ? 1 : 0,
        input.replySent ? 1 : 0,
        input.cardMessageId,
        input.errorMessage,
        input.durationMs,
        createdAt,
        updatedAt,
      );
    return {
      ...input,
      id: Number(res.lastInsertRowid ?? 0),
      createdAt,
      updatedAt,
    };
  }

  getAiCommand(id: number): AiCommandRecord | null {
    const row = this.db
      .prepare("SELECT * FROM ai_commands WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAiCommandRow(row) : null;
  }

  getAiCommandByCardMessageId(cardMessageId: string): AiCommandRecord | null {
    if (!cardMessageId) return null;
    const row = this.db
      .prepare("SELECT * FROM ai_commands WHERE card_message_id = ? LIMIT 1")
      .get(cardMessageId) as Record<string, unknown> | undefined;
    return row ? this.mapAiCommandRow(row) : null;
  }

  updateAiCommand(
    id: number,
    patch: Partial<
      Pick<
        AiCommandRecord,
        | "engine"
        | "commitMode"
        | "projectId"
        | "projectName"
        | "projectRootPath"
        | "vcsType"
        | "vcsBranch"
        | "status"
        | "summary"
        | "analysis"
        | "verification"
        | "commitMessage"
        | "suggestedChatReply"
        | "changedFiles"
        | "diffPreview"
        | "commitHash"
        | "pushed"
        | "replySent"
        | "cardMessageId"
        | "errorMessage"
        | "durationMs"
      >
    >,
  ): AiCommandRecord | null {
    const cur = this.getAiCommand(id);
    if (!cur) return null;
    const updatedAt = new Date().toISOString();
    const next: AiCommandRecord = {
      ...cur,
      ...patch,
      updatedAt,
    };
    this.db
      .prepare(
        `
        UPDATE ai_commands SET
          engine = ?,
          commit_mode = ?,
          project_id = ?,
          project_name = ?,
          project_root_path = ?,
          vcs_type = ?,
          vcs_branch = ?,
          status = ?,
          summary = ?,
          analysis = ?,
          verification = ?,
          commit_message = ?,
          suggested_chat_reply = ?,
          changed_files = ?,
          diff_preview = ?,
          commit_hash = ?,
          pushed = ?,
          reply_sent = ?,
          card_message_id = ?,
          error_message = ?,
          duration_ms = ?,
          updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        next.engine,
        next.commitMode,
        next.projectId,
        next.projectName,
        next.projectRootPath,
        next.vcsType,
        next.vcsBranch,
        next.status,
        next.summary,
        next.analysis,
        next.verification,
        next.commitMessage,
        next.suggestedChatReply,
        JSON.stringify(next.changedFiles ?? []),
        next.diffPreview,
        next.commitHash,
        next.pushed ? 1 : 0,
        next.replySent ? 1 : 0,
        next.cardMessageId,
        next.errorMessage,
        next.durationMs,
        updatedAt,
        id,
      );
    return next;
  }

  listAiCommands(
    opts: { limit?: number; status?: string; search?: string } = {},
  ): AiCommandRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.search && opts.search.trim()) {
      clauses.push(
        "(instruction LIKE ? ESCAPE '\\' OR project_name LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR analysis LIKE ? ESCAPE '\\' OR commit_message LIKE ? ESCAPE '\\' OR linked_chat_name LIKE ? ESCAPE '\\')",
      );
      const like = `%${escapeSqlLike(opts.search.trim())}%`;
      params.push(like, like, like, like, like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM ai_commands ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAiCommandRow(r));
  }

  getAiCommandCounts(): AiCommandCounts {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM ai_commands GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const map = Object.fromEntries(rows.map((r) => [r.status, Number(r.cnt)]));
    const running = (map.queued ?? 0) + (map.running ?? 0) + (map.committing ?? 0);
    const awaitingConfirm = map.awaiting_confirm ?? 0;
    const committed = map.committed ?? 0;
    const completed = (map.completed ?? 0) + (map.reverted ?? 0);
    const failed = (map.failed ?? 0) + (map.cancelled ?? 0);
    return {
      total: running + awaitingConfirm + committed + completed + failed,
      running,
      awaitingConfirm,
      committed,
      completed,
      failed,
    };
  }

  clearAiCommands(): number {
    const res = this.db.prepare("DELETE FROM ai_commands").run();
    return Number(res.changes ?? 0);
  }

  exportMemoryBackupData(): {
    memories: Array<Omit<MemoryRecord, "id">>;
    contactProfiles: Array<Omit<ContactProfileRecord, "id">>;
    replySamples: Array<Omit<ReplySampleRecord, "id">>;
  } {
    const memRows = this.db
      .prepare("SELECT * FROM memories ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;
    const contactRows = this.db
      .prepare("SELECT * FROM contact_profiles ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;
    const sampleRows = this.db
      .prepare("SELECT * FROM reply_samples ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;

    return {
      memories: memRows.map((r) => {
        const { id: _id, ...rest } = this.mapMemoryRow(r);
        return rest;
      }),
      contactProfiles: contactRows.map((r) => {
        const { id: _id, ...rest } = this.mapContactProfileRow(r);
        return rest;
      }),
      replySamples: sampleRows.map((r) => {
        const { id: _id, ...rest } = this.mapReplySampleRow(r);
        return rest;
      }),
    };
  }

  importMemoryBackupData(
    input: {
      memories?: Array<Partial<Omit<MemoryRecord, "id">>>;
      contactProfiles?: Array<Partial<Omit<ContactProfileRecord, "id">>>;
      replySamples?: Array<Partial<Omit<ReplySampleRecord, "id">>>;
    },
    mode: "merge" | "replace" = "merge",
  ): {
    importedMemories: number;
    importedContacts: number;
    importedSamples: number;
  } {
    const res = this.transaction(() => {
      if (mode === "replace") {
        this.db.exec("DELETE FROM memories; DELETE FROM contact_profiles; DELETE FROM reply_samples;");
      }

      let importedMemories = 0;
      const existingMemKeys = new Set<string>();
      if (mode === "merge") {
        const curRows = this.db
          .prepare("SELECT category, title, contact_name, created_at FROM memories")
          .all() as Array<Record<string, unknown>>;
        for (const r of curRows) {
          existingMemKeys.add(
            `${r.category ?? ""}|${r.title ?? ""}|${r.contact_name ?? ""}|${r.created_at ?? ""}`,
          );
        }
      }

      const memInsert = this.db.prepare(
        `
        INSERT INTO memories (
          category, title, content, contact_name, chat_id, chat_name,
          source_type, source_ref, due_text, status, importance, tags,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const m of (input.memories ?? []).slice(0, 5000)) {
        const title = String(m.title ?? "").trim();
        if (!title) continue;
        const category =
          m.category === "commitment" ||
          m.category === "fact" ||
          m.category === "preference" ||
          m.category === "contact_note"
            ? m.category
            : "fact";
        const contactName = String(m.contactName ?? "").trim();
        const now = new Date().toISOString();
        const createdAt = String(m.createdAt || now);
        const updatedAt = String(m.updatedAt || createdAt);
        const key = `${category}|${title}|${contactName}|${createdAt}`;
        if (mode === "merge" && existingMemKeys.has(key)) continue;
        existingMemKeys.add(key);

        const status =
          m.status === "open" || m.status === "done" || m.status === "archived"
            ? m.status
            : "open";
        const importance =
          m.importance === "high" || m.importance === "normal" || m.importance === "low"
            ? m.importance
            : "normal";
        const sourceType =
          m.sourceType === "copilot_sent" ||
          m.sourceType === "copilot_incoming" ||
          m.sourceType === "manual"
            ? m.sourceType
            : "manual";
        const cleanTags = Array.isArray(m.tags)
          ? Array.from(new Set(m.tags.map((t) => String(t).trim()).filter(Boolean)))
          : [];

        memInsert.run(
          category,
          title,
          String(m.content ?? "").trim(),
          contactName,
          String(m.chatId ?? "").trim(),
          String(m.chatName ?? "").trim(),
          sourceType,
          String(m.sourceRef ?? "").trim(),
          String(m.dueText ?? "").trim(),
          status,
          importance,
          JSON.stringify(cleanTags),
          createdAt,
          updatedAt,
        );
        importedMemories += 1;
      }

      let importedContacts = 0;
      const contactUpsert = this.db.prepare(
        `
        INSERT INTO contact_profiles (
          chat_id, contact_name, chat_type, relationship, tone_preference, notes,
          sample_count, last_interaction_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, contact_name) DO UPDATE SET
          chat_type = excluded.chat_type,
          relationship = CASE WHEN excluded.relationship != '' THEN excluded.relationship ELSE contact_profiles.relationship END,
          tone_preference = CASE WHEN excluded.tone_preference != '' THEN excluded.tone_preference ELSE contact_profiles.tone_preference END,
          notes = CASE WHEN excluded.notes != '' THEN excluded.notes ELSE contact_profiles.notes END,
          sample_count = MAX(contact_profiles.sample_count, excluded.sample_count),
          last_interaction_at = MAX(contact_profiles.last_interaction_at, excluded.last_interaction_at),
          updated_at = excluded.updated_at
        `,
      );
      for (const c of (input.contactProfiles ?? []).slice(0, 2000)) {
        const contactName = String(c.contactName ?? "").trim();
        if (!contactName) continue;
        const now = new Date().toISOString();
        contactUpsert.run(
          String(c.chatId ?? "").trim(),
          contactName,
          c.chatType === "group" ? "group" : "p2p",
          String(c.relationship ?? "").trim(),
          String(c.tonePreference ?? "").trim(),
          String(c.notes ?? "").trim(),
          Math.max(0, Math.floor(Number(c.sampleCount ?? 0) || 0)),
          String(c.lastInteractionAt || now),
          String(c.updatedAt || now),
        );
        importedContacts += 1;
      }

      let importedSamples = 0;
      const existingSampleKeys = new Set<string>();
      if (mode === "merge") {
        const curSamples = this.db
          .prepare("SELECT contact_name, final_reply, created_at FROM reply_samples")
          .all() as Array<Record<string, unknown>>;
        for (const s of curSamples) {
          existingSampleKeys.add(
            `${s.contact_name ?? ""}|${s.final_reply ?? ""}|${s.created_at ?? ""}`,
          );
        }
      }
      const sampleInsert = this.db.prepare(
        `
        INSERT INTO reply_samples (
          chat_id, chat_name, chat_type, contact_name,
          incoming_text, ai_draft, final_reply, was_edited, draft_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const s of (input.replySamples ?? []).slice(0, 5000)) {
        const finalReply = String(s.finalReply ?? "").trim();
        if (!finalReply) continue;
        const contactName = String(s.contactName ?? "").trim();
        const createdAt = String(s.createdAt || new Date().toISOString());
        const key = `${contactName}|${finalReply}|${createdAt}`;
        if (mode === "merge" && existingSampleKeys.has(key)) continue;
        existingSampleKeys.add(key);

        sampleInsert.run(
          String(s.chatId ?? "").trim(),
          String(s.chatName ?? "").trim(),
          s.chatType === "group" ? "group" : "p2p",
          contactName,
          String(s.incomingText ?? "").trim(),
          String(s.aiDraft ?? "").trim(),
          finalReply,
          s.wasEdited ? 1 : 0,
          Math.max(0, Math.floor(Number(s.draftId ?? 0) || 0)),
          createdAt,
        );
        importedSamples += 1;
      }

      return { importedMemories, importedContacts, importedSamples };
    });

    this.rebuildMemorySearchIndex();
    return res;
  }

  /**
   * Prune old terminal `/ai` command records (preserving queued/running/awaiting_confirm/committing).
   */
  pruneOldAiCommands(opts: { maxRows?: number; retentionDays?: number } = {}): number {
    const maxRows = Math.max(50, Math.floor(opts.maxRows ?? 500));
    const retentionDays = Math.max(1, Math.floor(opts.retentionDays ?? 60));
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const terminalFilter = "status IN ('committed', 'completed', 'reverted', 'cancelled', 'failed')";

    return this.transaction(() => {
      let deleted = 0;
      const ageRes = this.db
        .prepare(`DELETE FROM ai_commands WHERE ${terminalFilter} AND updated_at < ?`)
        .run(cutoffIso);
      deleted += Number(ageRes.changes ?? 0);

      const threshold = this.db
        .prepare(
          `SELECT id FROM ai_commands WHERE ${terminalFilter} ORDER BY id DESC LIMIT 1 OFFSET ?`,
        )
        .get(maxRows - 1) as { id?: number } | undefined;
      if (threshold?.id !== undefined) {
        const capRes = this.db
          .prepare(`DELETE FROM ai_commands WHERE ${terminalFilter} AND id < ?`)
          .run(Number(threshold.id));
        deleted += Number(capRes.changes ?? 0);
      }
      return deleted;
    });
  }
}
