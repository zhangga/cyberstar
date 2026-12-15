import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EventRecord, EventStats } from "../shared/schemas.js";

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
    `);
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
}
