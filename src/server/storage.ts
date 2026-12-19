import type { QueueKind, WorkItem, Workbench, DueBucket, DailyPriorities } from "../shared/workbench.js";
import { getCommitmentTiming, compareCommitments } from "../shared/commitments.js";
import { MatterStore } from "./core/matters.js";
import { prioritizeDay } from "./core/dailyPriorities.js";
import { validateTerm } from "./core/knowledge.js";
import { validateProjectRule } from "./core/projectRules.js";
import { AssistantActivity } from "./core/assistantActivity.js";
import { AI_COMMAND_FILTERS } from "../shared/aiCommandFilters.js";
import { isEditedReplySample, normalizeReplyText, stripAiGeneratedTag } from "../shared/replyTag.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AiActionPlan,
  AiActionPlanChange,
  AiActionRiskLevel,
  AiCommandChangedFile,
  AiCommandCommitMode,
  AiCommandCounts,
  AiCommandEngine,
  AiCommandRecord,
  AiCommandSourceChannel,
  AiCommandStatus,
  AiCommandTaskMode,
  AiCommandVcsType,
  ContactProfileKeyMember,
  ContactProfileMeta,
  ContactProfileRecord,
  CopilotChatType,
  CopilotDigestState,
  CopilotDraftCounts,
  CopilotDraftRecord,
  CopilotDraftStatus,
  EventRecord,
  EventStats,
  LocalProjectRecord,
  MeegoConfidence,
  MeegoProposalCounts,
  MeegoProposalEvidence,
  MeegoProposalRecord,
  MeegoProposalStatus,
  MeegoRelation,
  MemoryCategory,
  MemoryRecord,
  MemorySourceType,
  MemoryStats,
  MemoryStatus,
  ProfileDistillConfidence,
  ProjectFileEntry,
  ReplySampleRecord,
  ResolvedLinkSummary,
  Urgency,
} from "../shared/schemas.js";

import {
  extractIndexTokens,
  nextLexPrefix,
  parseSearchQuery,
} from "./core/textSearch.js";

const INBOX_PRIORITY = `CASE WHEN status = 'failed' THEN 2 WHEN urgency = 'high' THEN 1
  WHEN digest_state = 'queued' OR urgency = 'low' THEN -1 ELSE 0 END DESC`;

// The workbench uses updatedAt as a revision, including for a quick undo.
function nextRevision(previous: string): string {
  return new Date(Math.max(Date.now(), (Date.parse(previous) || 0) + 1)).toISOString();
}

function startOfLocalDay(): string {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

function escapeSqlLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function emptyContactProfileMeta(): ContactProfileMeta {
  return {
    topics: [],
    jargon: [],
    recentFocus: "",
    suggestedProjects: [],
  };
}

export function normalizeContactProfileMeta(raw: unknown): ContactProfileMeta {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  const cleanList = (val: unknown, maxItems: number, maxLen: number): string[] => {
    if (!Array.isArray(val)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of val) {
      const s = String(item ?? "").replace(/\s+/g, " ").trim().slice(0, maxLen);
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= maxItems) break;
    }
    return out;
  };

  const cleanStr = (val: unknown, maxLen: number): string =>
    typeof val === "string" ? val.replace(/\s+/g, " ").trim().slice(0, maxLen) : "";

  const rawConf = typeof obj.confidence === "string" ? obj.confidence.trim().toLowerCase() : "";
  const confidence: ProfileDistillConfidence | undefined =
    rawConf === "high" || rawConf === "medium" || rawConf === "low" ? rawConf : undefined;

  const keyMembers: ContactProfileKeyMember[] = [];
  if (Array.isArray(obj.keyMembers)) {
    const seenMember = new Set<string>();
    for (const m of obj.keyMembers) {
      if (!m || typeof m !== "object") continue;
      const rec = m as Record<string, unknown>;
      const name = cleanStr(rec.name, 32);
      const role = cleanStr(rec.role, 48);
      if (!name || !role) continue;
      const key = name.toLowerCase();
      if (seenMember.has(key)) continue;
      seenMember.add(key);
      keyMembers.push({ name, role });
      if (keyMembers.length >= 8) break;
    }
  }

  const addressingStyle = cleanStr(obj.addressingStyle, 48);
  const communicationTips = cleanList(obj.communicationTips, 4, 80);
  const groupRole = cleanStr(obj.groupRole, 60);
  const myRoleInGroup = cleanStr(obj.myRoleInGroup, 60);
  const replyPolicyHint = cleanStr(obj.replyPolicyHint, 100);
  const recentFocusUpdatedAt = cleanStr(obj.recentFocusUpdatedAt, 24);

  return {
    topics: cleanList(obj.topics, 6, 36),
    jargon: cleanList(obj.jargon, 6, 60),
    recentFocus: cleanStr(obj.recentFocus, 90),
    ...(recentFocusUpdatedAt ? { recentFocusUpdatedAt } : {}),
    suggestedProjects: cleanList(obj.suggestedProjects, 3, 48),
    ...(confidence ? { confidence } : {}),
    ...(addressingStyle ? { addressingStyle } : {}),
    ...(communicationTips.length > 0 ? { communicationTips } : {}),
    ...(groupRole ? { groupRole } : {}),
    ...(myRoleInGroup ? { myRoleInGroup } : {}),
    ...(replyPolicyHint ? { replyPolicyHint } : {}),
    ...(keyMembers.length > 0 ? { keyMembers } : {}),
  };
}

const MEMORY_SEARCH_INDEX_VERSION = "v1";

interface ReplySampleQuery {
  chatId?: string;
  contactName?: string;
  chatType?: CopilotChatType;
  limit?: number;
  commandPrefix?: string;
  aiTagText?: string;
}

export function selectReplyExamples(samples: ReplySampleRecord[], maxSamples: number): ReplySampleRecord[] {
  const pairs = samples.filter(s => s.incomingText.trim());
  const standalone = samples.filter(s => !s.incomingText.trim()).slice(0, 2);
  return [...pairs, ...standalone].slice(0, Math.max(1, Math.min(maxSamples, 10)));
}

export class Storage {
  readonly dbPath: string;
  readonly activity: AssistantActivity;
  readonly matters: MatterStore;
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
    this.activity = new AssistantActivity(this.db);
    this.matters = new MatterStore(this.db, id => this.getMemory(id), nextRevision);
    this.activity.syncDeadlines(this.openCommitments(new Date(), true));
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
        resolution TEXT NOT NULL DEFAULT '',
        auto_resolve_after INTEGER NOT NULL DEFAULT 0,
        addressed INTEGER,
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

      CREATE TABLE IF NOT EXISTS feishu_image_cache (
        image_key TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_image_cache_created ON feishu_image_cache(created_at);

      CREATE TABLE IF NOT EXISTS feishu_link_cache (
        normalized_url TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL,
        key_points TEXT NOT NULL DEFAULT '[]',
        action_items TEXT NOT NULL DEFAULT '[]',
        tool_used TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_link_cache_created ON feishu_link_cache(created_at);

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
      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_terms ON memories(title COLLATE NOCASE)
        WHERE category = 'term' AND status = 'open';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_project_rules ON memories(title COLLATE NOCASE)
        WHERE category = 'project_rule' AND status = 'open';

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
        source_message_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reply_samples_chat ON reply_samples(chat_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_recency ON reply_samples(chat_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_contact ON reply_samples(contact_name, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_draft ON reply_samples(draft_id);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_type_edited ON reply_samples(chat_type, was_edited DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reply_samples_copilot ON reply_samples(chat_id)
        WHERE draft_id > 0 OR ai_draft <> '';
      CREATE TABLE IF NOT EXISTS deleted_reply_sources (
        source_message_id TEXT PRIMARY KEY
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS contact_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL DEFAULT '',
        open_id TEXT NOT NULL DEFAULT '',
        contact_name TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        relationship TEXT NOT NULL DEFAULT '',
        tone_preference TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        auto_relationship TEXT NOT NULL DEFAULT '',
        auto_tone_preference TEXT NOT NULL DEFAULT '',
        auto_summary TEXT NOT NULL DEFAULT '',
        profile_meta TEXT NOT NULL DEFAULT '{}',
        auto_distill_enabled INTEGER NOT NULL DEFAULT 1,
        pinned_for_distill INTEGER NOT NULL DEFAULT 0,
        last_distilled_at TEXT NOT NULL DEFAULT '',
        last_distilled_msg_ts INTEGER NOT NULL DEFAULT 0,
        distill_version INTEGER NOT NULL DEFAULT 0,
        distill_message_count INTEGER NOT NULL DEFAULT 0,
        distill_error TEXT NOT NULL DEFAULT '',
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
        task_mode TEXT NOT NULL DEFAULT 'code',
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
        action_plan TEXT NOT NULL DEFAULT '',
        action_executed INTEGER NOT NULL DEFAULT 0,
        action_user_note TEXT NOT NULL DEFAULT '',
        action_execution_result TEXT NOT NULL DEFAULT '',
        agent_session_id TEXT NOT NULL DEFAULT '',
        turn_count INTEGER NOT NULL DEFAULT 1,
        progress_log TEXT NOT NULL DEFAULT '',
        commit_hash TEXT NOT NULL DEFAULT '',
        pushed INTEGER NOT NULL DEFAULT 0,
        reply_sent INTEGER NOT NULL DEFAULT 0,
        reply_filled INTEGER NOT NULL DEFAULT 0,
        completed_at TEXT,
        card_message_id TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_commands_status ON ai_commands(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_ai_commands_card_msg ON ai_commands(card_message_id);
      CREATE INDEX IF NOT EXISTS idx_ai_commands_created ON ai_commands(id DESC);

      CREATE TABLE IF NOT EXISTS meego_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL,
        project_name TEXT NOT NULL DEFAULT '',
        project_simple_name TEXT NOT NULL DEFAULT '',
        work_item_id TEXT NOT NULL,
        work_item_type TEXT NOT NULL DEFAULT '',
        work_item_type_name TEXT NOT NULL DEFAULT '',
        work_item_name TEXT NOT NULL DEFAULT '',
        work_item_status TEXT NOT NULL DEFAULT '',
        work_item_url TEXT NOT NULL DEFAULT '',
        relation TEXT NOT NULL DEFAULT 'assigned',
        node_names TEXT NOT NULL DEFAULT '[]',
        priority TEXT NOT NULL DEFAULT '',
        source_fingerprint TEXT NOT NULL DEFAULT '',
        confidence TEXT NOT NULL DEFAULT 'low',
        has_clear_conclusion INTEGER NOT NULL DEFAULT 0,
        risk_flags TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        analysis TEXT NOT NULL DEFAULT '',
        evidences TEXT NOT NULL DEFAULT '[]',
        suggested_comment TEXT NOT NULL DEFAULT '',
        edited_comment TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        card_message_id TEXT NOT NULL DEFAULT '',
        published_comment_id TEXT NOT NULL DEFAULT '',
        published_at TEXT DEFAULT NULL,
        notified_at TEXT DEFAULT NULL,
        engine_used TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_meego_proposals_status ON meego_proposals(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_meego_proposals_work_item ON meego_proposals(project_key, work_item_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_meego_proposals_card_msg ON meego_proposals(card_message_id);
      CREATE INDEX IF NOT EXISTS idx_meego_proposals_notify ON meego_proposals(status, notified_at, id ASC);
    `);

    // Idempotent schema migrations for existing DBs
    const memoryFields = this.db.prepare("PRAGMA table_info(memories)").all();
    for (const [column, fallback] of [["direction", "mine"], ["counterparty_id", ""], ["delivery", ""]]) {
      if (!memoryFields.some(field => field.name === column)) {
        this.db.exec(`ALTER TABLE memories ADD COLUMN ${column} TEXT NOT NULL DEFAULT '${fallback}'`);
      }
    }
    const cols = this.db.prepare("PRAGMA table_info(copilot_drafts)").all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === "resolution")) {
      this.db.exec("ALTER TABLE copilot_drafts ADD COLUMN resolution TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.some((c) => c.name === "auto_resolve_after")) {
      this.db.exec("ALTER TABLE copilot_drafts ADD COLUMN auto_resolve_after INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.some((c) => c.name === "addressed")) {
      this.db.exec("ALTER TABLE copilot_drafts ADD COLUMN addressed INTEGER");
    }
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

    const aiCmdCols = this.db.prepare("PRAGMA table_info(ai_commands)").all() as Array<{
      name?: string;
    }>;
    if (!aiCmdCols.some((c) => c.name === "reply_filled")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN reply_filled INTEGER NOT NULL DEFAULT 0;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_ai_commands_linked_chat ON ai_commands(linked_chat_id);");
    if (!aiCmdCols.some((c) => c.name === "completed_at")) {
      // Older rows only recorded the last update. Keep that approximation once.
      this.transaction(() => {
        this.db.exec("ALTER TABLE ai_commands ADD COLUMN completed_at TEXT;");
        this.db.exec("UPDATE ai_commands SET completed_at = updated_at WHERE status IN ('completed','committed')");
      });
    }
    if (!aiCmdCols.some((c) => c.name === "task_mode")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN task_mode TEXT NOT NULL DEFAULT 'code';");
    }
    if (!aiCmdCols.some((c) => c.name === "action_plan")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN action_plan TEXT NOT NULL DEFAULT '';");
    }
    if (!aiCmdCols.some((c) => c.name === "action_executed")) {
      this.db.exec(
        "ALTER TABLE ai_commands ADD COLUMN action_executed INTEGER NOT NULL DEFAULT 0;",
      );
    }
    if (!aiCmdCols.some((c) => c.name === "action_user_note")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN action_user_note TEXT NOT NULL DEFAULT '';");
    }
    if (!aiCmdCols.some((c) => c.name === "action_execution_result")) {
      this.db.exec(
        "ALTER TABLE ai_commands ADD COLUMN action_execution_result TEXT NOT NULL DEFAULT '';",
      );
    }
    if (!aiCmdCols.some((c) => c.name === "agent_session_id")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN agent_session_id TEXT NOT NULL DEFAULT '';");
    }
    if (!aiCmdCols.some((c) => c.name === "turn_count")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN turn_count INTEGER NOT NULL DEFAULT 1;");
    }
    if (!aiCmdCols.some((c) => c.name === "progress_log")) {
      this.db.exec("ALTER TABLE ai_commands ADD COLUMN progress_log TEXT NOT NULL DEFAULT '';");
    }

    const replySampleCols = this.db.prepare("PRAGMA table_info(reply_samples)").all() as Array<{
      name?: string;
    }>;
    if (!replySampleCols.some((c) => c.name === "source_message_id")) {
      this.db.exec(
        "ALTER TABLE reply_samples ADD COLUMN source_message_id TEXT NOT NULL DEFAULT '';",
      );
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_reply_samples_source_msg ON reply_samples(source_message_id);",
    );

    const profileCols = this.db.prepare("PRAGMA table_info(contact_profiles)").all() as Array<{
      name?: string;
    }>;
    const ensureProfileCol = (name: string, ddl: string) => {
      if (!profileCols.some((c) => c.name === name)) {
        this.db.exec(`ALTER TABLE contact_profiles ADD COLUMN ${name} ${ddl};`);
      }
    };
    ensureProfileCol("open_id", "TEXT NOT NULL DEFAULT ''");
    ensureProfileCol("auto_relationship", "TEXT NOT NULL DEFAULT ''");
    ensureProfileCol("auto_tone_preference", "TEXT NOT NULL DEFAULT ''");
    ensureProfileCol("auto_summary", "TEXT NOT NULL DEFAULT ''");
    ensureProfileCol("profile_meta", "TEXT NOT NULL DEFAULT '{}'");
    ensureProfileCol("auto_distill_enabled", "INTEGER NOT NULL DEFAULT 1");
    ensureProfileCol("pinned_for_distill", "INTEGER NOT NULL DEFAULT 0");
    ensureProfileCol("last_distilled_at", "TEXT NOT NULL DEFAULT ''");
    ensureProfileCol("last_distilled_msg_ts", "INTEGER NOT NULL DEFAULT 0");
    ensureProfileCol("distill_version", "INTEGER NOT NULL DEFAULT 0");
    ensureProfileCol("distill_message_count", "INTEGER NOT NULL DEFAULT 0");
    ensureProfileCol("distill_error", "TEXT NOT NULL DEFAULT ''");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_contact_profiles_open_id ON contact_profiles(open_id);",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_contact_profiles_pinned ON contact_profiles(pinned_for_distill DESC, last_distilled_at ASC);",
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

  /** Only select the fields shown on the dashboard. Keep diffs, message bodies
   * and credentials out of the overview response, regardless of queue size. */
  getWorkbench(developer: boolean, now = new Date(), includeMeego = false): Pick<Workbench, "counts" | "today" | "queue" | "recent"> & { briefing: DailyPriorities } {
    const since = startOfLocalDay();
    const count = (sql: string, ...params: string[]) =>
      Number(this.db.prepare(sql).get(...params)?.n ?? 0);
    const counts = { reply: 0, task: 0, command: 0, proposal: 0 };
    const today = {
      drafts: count("SELECT COUNT(*) n FROM copilot_drafts WHERE created_at >= ?", since),
      memories: count("SELECT COUNT(*) n FROM memories WHERE created_at >= ?", since),
      completed: developer ? count("SELECT COUNT(*) n FROM ai_commands WHERE completed_at >= ?", since) : 0,
    };
    const queue: WorkItem[] = [];
    const recent: WorkItem[] = [];
    // All SQL fragments below are internal constants, never request values.
    function collect(db: DatabaseSync, kind: QueueKind, table: string, where: string,
      title: string, detail: string, priority = "''") {
      counts[kind] = count(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`);
      const digest = kind === "reply" ? ", digest_state AS digest" : "";
      const select = `SELECT '${kind}' AS kind, id, status AS state, updated_at AS time,
        substr(${title},1,140) AS title, substr(${detail},1,80) AS detail, ${priority} AS priority${digest} FROM ${table}`;
      // Rank before limiting so older urgent work survives a burst of new messages.
      const order = kind === "reply" ? INBOX_PRIORITY :
        `CASE WHEN ${priority} = 'high' THEN 1 WHEN ${priority} = 'low' THEN -1 ELSE 0 END DESC`;
      if (kind !== "task") queue.push(...db.prepare(`${select} WHERE ${where} ORDER BY ${order}, updated_at DESC, id DESC LIMIT 12`).all() as unknown as WorkItem[]);
      const visible = kind === "reply" ? "WHERE status <> 'dismissed' OR suggested_reply <> '' OR card_message_id <> ''" : "";
      recent.push(...db.prepare(`${select} ${visible} ORDER BY updated_at DESC, id DESC LIMIT 5`).all() as unknown as WorkItem[]);
    }
    collect(this.db, "reply", "copilot_drafts", "status IN ('pending','failed')",
      "coalesce(nullif(ai_summary,''),'等待查看的飞书消息')",
      "CASE WHEN substr(feishu_message_id,1,4)='sim_' THEN '模拟演练' WHEN chat_type='group' THEN sender_name || ' · ' || chat_name ELSE sender_name END", "urgency");
    collect(this.db, "task", "memories", "category='commitment' AND status='open'",
      "title", "coalesce(nullif(due_text,''),nullif(contact_name,''),'数字记忆')", "importance");
    if (developer) collect(this.db, "command", "ai_commands", "status='awaiting_confirm'",
      "instruction", "coalesce(nullif(project_name,''),'AI 任务')");
    if (includeMeego) collect(this.db, "proposal", "meego_proposals", "status='pending'", "work_item_name", "project_name");
    const tasks = this.openCommitments(now, true);
    const origins = new Map<string, number>();
    const replies = queue.filter(item => item.kind === "reply").map(item => item.id);
    if (replies.length && tasks.some(t => t.sourceRef.startsWith("counterparty:"))) {
      // One group draft may combine several messages. Only use the IDs internally for ranking.
      const ids = replies.map(() => "?").join(",");
      const sources = this.db.prepare(`SELECT feishu_message_id, draft_id FROM copilot_seen_messages WHERE draft_id IN (${ids})
        UNION ALL SELECT feishu_message_id, id FROM copilot_drafts WHERE id IN (${ids})`).all(...replies, ...replies);
      for (const source of sources) origins.set("counterparty:" + source.feishu_message_id, Number(source.draft_id));
    }
    const briefing = prioritizeDay(queue, tasks, now, origins);
    recent.sort((a,b) => b.time.localeCompare(a.time));
    return { counts, today, briefing, queue, recent: recent.slice(0,5) };
  }

  listEvents(opts: { limit?: number; status?: string; search?: string; todayOnly?: boolean; id?: number } = {}): EventRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.todayOnly) {
      clauses.push("created_at >= ?");
      params.push(startOfLocalDay());
    }
    if (opts.id && Number.isSafeInteger(opts.id)) {
      clauses.push("id = ?");
      params.push(opts.id);
    }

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
    const todayIso = startOfLocalDay();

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
      resolution: String(r.resolution ?? "") as CopilotDraftRecord["resolution"],
      autoResolveAfter: Number(r.auto_resolve_after ?? 0),
      addressed: r.addressed == null ? undefined : Boolean(r.addressed),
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
          status, digest_state, error_message, created_at, updated_at, resolution, auto_resolve_after, addressed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        draft.resolution ?? "",
        draft.autoResolveAfter ?? 0,
        draft.addressed == null ? null : Number(draft.addressed),
      );
    return {
      ...draft,
      digestState,
      resolution: draft.resolution ?? "",
      autoResolveAfter: draft.autoResolveAfter ?? 0,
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
      .prepare("SELECT * FROM copilot_drafts WHERE card_message_id = ? AND digest_state <> 'sent' LIMIT 1")
      .get(cardMessageId) as Record<string, unknown> | undefined;
    return row ? this.mapCopilotDraftRow(row) : null;
  }

  isCopilotDigestCard(cardMessageId: string): boolean {
    return !!cardMessageId && Boolean(this.db.prepare(
      "SELECT 1 FROM copilot_drafts WHERE card_message_id = ? AND digest_state = 'sent' LIMIT 1",
    ).get(cardMessageId));
  }

  // Delivery metadata can arrive after the user has acted in the workbench.
  // Binding it must not invalidate the revision used by Undo.
  bindDraftCard(id: number, cardId: string): CopilotDraftRecord | null {
    this.db.prepare("UPDATE copilot_drafts SET card_message_id = ? WHERE id = ? AND card_message_id = ''")
      .run(cardId, id);
    return this.getCopilotDraft(id);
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
        | "originalText"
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
        | "resolution"
        | "autoResolveAfter"
        | "errorMessage"
      >
    >,
  ): CopilotDraftRecord | null {
    const existing = this.getCopilotDraft(id);
    if (!existing) return null;

    const updatedAt = nextRevision(existing.updatedAt);
    const next: CopilotDraftRecord = {
      ...existing,
      ...patch,
      updatedAt,
    };

    this.db
      .prepare(
        `
        UPDATE copilot_drafts SET
          original_text = ?,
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
          resolution = ?,
          auto_resolve_after = ?,
          error_message = ?,
          updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        next.originalText,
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
        next.resolution ?? "",
        next.autoResolveAfter ?? 0,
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
        ORDER BY CASE urgency WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, id ASC
        LIMIT ?
        `,
      )
      .all(Math.max(1, Math.min(limit, 100))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCopilotDraftRow(r));
  }

  listCopilotDrafts(
    opts: { limit?: number; status?: string; search?: string; chatId?: string; focusId?: number } = {},
  ): CopilotDraftRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.status === "inbox") {
      clauses.push("status IN ('pending', 'sending')");
    } else if (opts.status === "outstanding") {
      clauses.push("status IN ('pending', 'failed')");
    } else if (opts.status === "today_drafts") {
      clauses.push("created_at >= ?");
      params.push(startOfLocalDay());
    } else if (opts.status && opts.status !== "all") {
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
    const focus = opts.focusId && Number.isSafeInteger(opts.focusId) ? "(id = ?) DESC, " : "";
    if (focus) params.push(opts.focusId!);
    params.push(limit);

    const order = opts.status === "inbox" || opts.status === "outstanding" ? INBOX_PRIORITY + ", " : "";
    const rows = this.db
      .prepare(`SELECT * FROM copilot_drafts ${where} ORDER BY ${focus}${order}id DESC LIMIT ?`)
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
    const resolved = map.resolved ?? 0;
    const failed = map.failed ?? 0;
    const digestRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM copilot_drafts WHERE status = 'pending' AND digest_state = 'queued'",
      )
      .get() as { cnt?: number };
    return {
      total: pending + sent + dismissed + failed + resolved,
      resolved,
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
    pendingRetentionHours = retentionHours,
  ): { deletedDrafts: number; prunedSeen: number } {
    if (!Number.isFinite(retentionHours) || retentionHours <= 0) {
      return { deletedDrafts: 0, prunedSeen: 0 };
    }
    const nowMs = Date.now();
    const cutoffIso = new Date(nowMs - retentionHours * 3600_000).toISOString();
    const pendingCutoffIso = new Date(nowMs - pendingRetentionHours * 3600_000).toISOString();
    const effectiveSeenHours = Math.max(retentionHours, pendingRetentionHours, seenRetentionHours);
    const seenCutoffIso = new Date(nowMs - effectiveSeenHours * 3600_000).toISOString();
    // Never expire a message while its browser/API delivery is in flight.
    const expired = `(status IN ('sent', 'dismissed', 'resolved') AND updated_at < ?)
                  OR (status IN ('pending', 'failed') AND updated_at < ?)`;

    return this.transaction(() => {
      this.db
        .prepare(
          `
          INSERT OR IGNORE INTO copilot_seen_messages (feishu_message_id, draft_id, created_at)
          SELECT feishu_message_id, id, created_at
          FROM copilot_drafts
          WHERE ${expired}
          `,
        )
        .run(cutoffIso, pendingCutoffIso);

      const delRes = this.db
        .prepare(`DELETE FROM copilot_drafts WHERE ${expired}`)
        .run(cutoffIso, pendingCutoffIso);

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

  // ---- Feishu chat image recognition cache ----

  getCachedImageDescription(imageKey: string): string | null {
    const key = imageKey.trim();
    if (!key) return null;
    const row = this.db
      .prepare("SELECT description FROM feishu_image_cache WHERE image_key = ? LIMIT 1")
      .get(key) as { description?: string } | undefined;
    const desc = String(row?.description ?? "").trim();
    return desc || null;
  }

  setCachedImageDescription(
    imageKey: string,
    description: string,
    meta: { mimeType?: string; sizeBytes?: number } = {},
  ): void {
    const key = imageKey.trim();
    const desc = description.trim();
    if (!key || !desc) return;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO feishu_image_cache (image_key, description, mime_type, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(image_key) DO UPDATE SET
          description = excluded.description,
          mime_type = excluded.mime_type,
          size_bytes = excluded.size_bytes,
          created_at = excluded.created_at
        `,
      )
      .run(key, desc, meta.mimeType ?? "", meta.sizeBytes ?? 0, now);
  }

  pruneOldImageCache(retentionHours = 168, maxRows = 1000): number {
    const safeHours = Math.max(1, Math.floor(retentionHours));
    const safeMax = Math.max(50, Math.floor(maxRows));
    const cutoffIso = new Date(Date.now() - safeHours * 3600_000).toISOString();

    return this.transaction(() => {
      let deleted = 0;
      const ageRes = this.db
        .prepare("DELETE FROM feishu_image_cache WHERE created_at < ?")
        .run(cutoffIso);
      deleted += Number(ageRes.changes ?? 0);

      const threshold = this.db
        .prepare(
          "SELECT created_at FROM feishu_image_cache ORDER BY created_at DESC LIMIT 1 OFFSET ?",
        )
        .get(safeMax - 1) as { created_at?: string } | undefined;
      if (threshold?.created_at) {
        const capRes = this.db
          .prepare("DELETE FROM feishu_image_cache WHERE created_at < ?")
          .run(threshold.created_at);
        deleted += Number(capRes.changes ?? 0);
      }
      return deleted;
    });
  }

  // ---- Feishu link resolution cache ----

  getCachedLinkSummary(
    normalizedUrl: string,
    maxAgeMinutes = 90,
  ): ResolvedLinkSummary | null {
    const key = normalizedUrl.trim();
    if (!key) return null;
    const row = this.db
      .prepare(
        `
        SELECT normalized_url, url, title, source_type, summary, key_points, action_items, tool_used, created_at
        FROM feishu_link_cache
        WHERE normalized_url = ?
        LIMIT 1
        `,
      )
      .get(key) as Record<string, unknown> | undefined;
    if (!row) return null;

    const createdAt = String(row.created_at ?? "");
    const createdMs = Date.parse(createdAt);
    if (
      maxAgeMinutes > 0 &&
      Number.isFinite(createdMs) &&
      Date.now() - createdMs > maxAgeMinutes * 60_000
    ) {
      return null;
    }

    const parseJsonList = (raw: unknown): string[] => {
      try {
        const arr = JSON.parse(String(raw ?? "[]"));
        return Array.isArray(arr)
          ? arr.map((x) => String(x ?? "").trim()).filter(Boolean)
          : [];
      } catch {
        return [];
      }
    };

    const summary = String(row.summary ?? "").trim();
    const title = String(row.title ?? "").trim();
    if (!summary && !title) return null;

    return {
      url: String(row.url ?? key),
      normalizedUrl: String(row.normalized_url ?? key),
      title,
      sourceType: String(row.source_type ?? ""),
      summary,
      keyPoints: parseJsonList(row.key_points),
      actionItems: parseJsonList(row.action_items),
      toolUsed: String(row.tool_used ?? ""),
      engine: "cache",
      cached: true,
      ok: true,
      resolvedAt: createdAt || new Date().toISOString(),
    };
  }

  setCachedLinkSummary(entry: ResolvedLinkSummary): void {
    const key = entry.normalizedUrl.trim();
    const url = entry.url.trim();
    if (!key || !url || !entry.ok) return;
    if (!entry.summary.trim() && !entry.title.trim()) return;
    const now = entry.resolvedAt || new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO feishu_link_cache (
          normalized_url, url, title, source_type, summary, key_points, action_items, tool_used, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(normalized_url) DO UPDATE SET
          url = excluded.url,
          title = excluded.title,
          source_type = excluded.source_type,
          summary = excluded.summary,
          key_points = excluded.key_points,
          action_items = excluded.action_items,
          tool_used = excluded.tool_used,
          created_at = excluded.created_at
        `,
      )
      .run(
        key,
        url,
        entry.title.trim(),
        entry.sourceType.trim(),
        entry.summary.trim(),
        JSON.stringify(entry.keyPoints ?? []),
        JSON.stringify(entry.actionItems ?? []),
        entry.toolUsed.trim(),
        now,
      );
  }

  pruneOldLinkCache(retentionDays = 7, maxRows = 500): number {
    const safeDays = Math.max(1, Math.floor(retentionDays));
    const safeMax = Math.max(50, Math.floor(maxRows));
    const cutoffIso = new Date(Date.now() - safeDays * 86_400_000).toISOString();

    return this.transaction(() => {
      let deleted = 0;
      const ageRes = this.db
        .prepare("DELETE FROM feishu_link_cache WHERE created_at < ?")
        .run(cutoffIso);
      deleted += Number(ageRes.changes ?? 0);

      const threshold = this.db
        .prepare(
          "SELECT created_at FROM feishu_link_cache ORDER BY created_at DESC LIMIT 1 OFFSET ?",
        )
        .get(safeMax - 1) as { created_at?: string } | undefined;
      if (threshold?.created_at) {
        const capRes = this.db
          .prepare("DELETE FROM feishu_link_cache WHERE created_at < ?")
          .run(threshold.created_at);
        deleted += Number(capRes.changes ?? 0);
      }
      return deleted;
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
      ...(r.category === "commitment" ? {
        direction: r.direction === "theirs" ? "theirs" as const : "mine" as const,
        ...(r.counterparty_id ? { counterpartyId: String(r.counterparty_id) } : {}),
        ...(r.delivery && r.direction === "theirs" ? { delivery: JSON.parse(String(r.delivery)) } : {}),
      } : {}),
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
    return this.transaction(() => this.rebuildMemoryIndexInTransaction());
  }

  private rebuildMemoryIndexInTransaction(): number {
    this.db.exec("DELETE FROM memory_search_tokens");
    const rows = this.db.prepare("SELECT * FROM memories").all() as Array<Record<string, unknown>>;
    for (const row of rows) this.syncMemorySearchTokens(this.mapMemoryRow(row));
    this.setKv("memory_search_index_version", MEMORY_SEARCH_INDEX_VERSION);
    return rows.length;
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
    return this.insertMemories([input])[0];
  }

  insertMemories(inputs: Parameters<Storage["insertMemory"]>[0][]): MemoryRecord[] {
    return this.transaction(() => inputs.map(input => {
      const now = new Date().toISOString();
      const createdAt = input.createdAt || now;
      const updatedAt = input.updatedAt || now;
      const cleanTags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
      if (input.category === "term") this.checkTerm(input);
      if (input.category === "project_rule") this.checkProjectRule(input);
      const res = this.db
        .prepare(
          `
          INSERT INTO memories (
            category, title, content, contact_name, chat_id, chat_name,
            source_type, source_ref, due_text, status, importance, tags,
            created_at, updated_at, direction, counterparty_id, delivery
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          input.direction ?? "mine",
          input.counterpartyId ?? "",
          input.direction === "theirs" && input.delivery ? JSON.stringify(input.delivery) : "",
        );
      const record: MemoryRecord = {
        ...input,
        ...(input.category === "commitment" ? { direction: input.direction ?? "mine" } : {}),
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
      this.activity.commitment(record);
      return record;
    }));
  }

  getMemory(id: number): MemoryRecord | null {
    const row = this.db
      .prepare("SELECT * FROM memories WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMemoryRow(row) : null;
  }

  getActiveTerm(name: string): MemoryRecord | null {
    return this.getActiveKnowledge("term", name);
  }

  getActiveKnowledge(category: MemoryCategory, title: string, content?: string): MemoryRecord | null {
    const row = this.db.prepare(`SELECT * FROM memories WHERE category=? AND status='open'
      AND title=? COLLATE NOCASE AND chat_id='' AND chat_name='' AND contact_name=''
      AND (? IS NULL OR content=?) LIMIT 1`).get(category, title.trim(), content ?? null, content ?? null);
    return row ? this.mapMemoryRow(row) : null;
  }

  activeProjectRules(): MemoryRecord[] {
    return this.db.prepare("SELECT * FROM memories WHERE category='project_rule' AND status='open' ORDER BY id DESC")
      .all().map(row => this.mapMemoryRow(row));
  }

  private checkProjectRule(item: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, id?: number) {
    validateProjectRule(item);
    const old = item.status === "open" && this.getActiveKnowledge("project_rule", item.title);
    if (old && old.id !== id) throw new Error("该关键词已有工程定位规则，请先编辑或归档旧规则。");
  }

  private checkTerm(item: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, id?: number): void {
    validateTerm(item);
    const existing = item.status === "open" && this.getActiveTerm(item.title);
    if (existing && existing.id !== id) throw new Error("该术语已有解释，请在术语库更新。");
  }

  getMemoryBySourceRef(sourceRef: string): MemoryRecord | null {
    if (!sourceRef) return null;
    const row = this.db.prepare("SELECT * FROM memories WHERE source_ref = ? LIMIT 1").get(sourceRef);
    return row ? this.mapMemoryRow(row) : null;
  }

  updateMemory(
    id: number,
    patch: Partial<
      Pick<
        MemoryRecord,
        | "category"
        | "direction"
        | "counterpartyId"
        | "delivery"
        | "title"
        | "content"
        | "contactName"
        | "chatName"
        | "sourceType"
        | "sourceRef"
        | "dueText"
        | "status"
        | "importance"
        | "tags"
      >
    >,
  ): MemoryRecord | null {
    const existing = this.getMemory(id);
    if (!existing) return null;
    const updatedAt = nextRevision(existing.updatedAt);
    const next: MemoryRecord = {
      ...existing,
      ...patch,
      tags: patch.tags
        ? Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean)))
        : existing.tags,
      updatedAt,
    };
    if (next.category !== "commitment") {
      delete next.direction;
      delete next.counterpartyId;
    } else {
      next.direction ??= "mine";
    }
    if (next.direction !== "theirs" || !next.delivery) delete next.delivery;
    this.transaction(() => {
      if (next.category === "term") {
        next.title = next.title.trim();
        next.content = next.content.trim();
        this.checkTerm(next, id);
      }
      if (next.category === "project_rule") this.checkProjectRule(next, id);
      this.db
        .prepare(
          `
          UPDATE memories SET
            category = ?,
            title = ?,
            content = ?,
            contact_name = ?,
            chat_name = ?,
            source_type = ?,
            source_ref = ?,
            due_text = ?,
            status = ?,
            importance = ?,
            tags = ?,
            direction = ?,
            counterparty_id = ?,
            delivery = ?,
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
          next.sourceType,
          next.sourceRef,
          next.dueText,
          next.status,
          next.importance,
          JSON.stringify(next.tags),
          next.direction ?? "mine",
          next.counterpartyId ?? "",
          next.delivery ? JSON.stringify(next.delivery) : "",
          next.updatedAt,
          id,
        );
      this.syncMemorySearchTokens(next);
      this.activity.commitment(next, existing);
      if (existing.category === "commitment") this.matters.onCommitment(next, existing);
    });
    return next;
  }

  deleteMemory(id: number): boolean {
    const res = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    if (res.changes) this.activity.removeCommitment(id);
    return Number(res.changes ?? 0) > 0;
  }

  openCommitments(now = new Date(), summaryOnly = false): MemoryRecord[] {
    // Rank all open deadlines before applying any presentation limits.
    const fields = summaryOnly
      ? "id,category,status,substr(title,1,140) AS title,importance,due_text,created_at,updated_at,contact_name,source_ref,direction,delivery"
      : "*";
    const rows = this.db.prepare(`SELECT ${fields} FROM memories WHERE category='commitment' AND status='open'`)
      .all().map(row => this.mapMemoryRow(row));
    // The workbench uses its own cross-queue ranking, parsing each date once.
    return summaryOnly ? rows : rows.sort((a,b) => compareCommitments(a,b,now));
  }

  listMemories(
    opts: {
      focusId?: number;
      todayOnly?: boolean;
      category?: string;
      status?: string;
      contactName?: string;
      chatId?: string;
      search?: string;
      limit?: number;
      orderByImportance?: boolean;
      dueBucket?: DueBucket;
      direction?: MemoryRecord["direction"];
    } = {},
  ): MemoryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.todayOnly) {
      clauses.push("created_at >= ?");
      params.push(startOfLocalDay());
    }
    if (opts.category && opts.category !== "all") {
      clauses.push("category = ?");
      params.push(opts.category);
    }
    if (opts.direction) {
      clauses.push("category = 'commitment' AND direction = ?");
      params.push(opts.direction);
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
    if (opts.category === "commitment" && opts.status === "open" &&
        !opts.todayOnly && !opts.contactName && !opts.chatId && !opts.orderByImportance &&
        (!terms.length || opts.dueBucket)) {
      const now = new Date();
      const tasks = this.openCommitments(now).filter(task => {
        if (opts.direction && task.direction !== opts.direction) return false;
        if (opts.dueBucket && getCommitmentTiming(task, now).bucket !== opts.dueBucket) return false;
        if (!terms.length) return true;
        const text = [task.title, task.content, task.contactName, task.chatName, task.dueText, ...task.tags].join(" ").toLowerCase();
        return terms.every(term => text.includes(term.toLowerCase()));
      });
      const index = tasks.findIndex(task => task.id === opts.focusId);
      if (index > 0) tasks.unshift(...tasks.splice(index, 1));
      return tasks.slice(0, limit);
    }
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
      const focus = !terms.length && opts.focusId && Number.isSafeInteger(opts.focusId) ? "(id = ?) DESC, " : "";
      if (focus) params.push(opts.focusId!);
      params.push(limit);
      const rows = this.db
        .prepare(`SELECT * FROM memories ${where} ORDER BY ${focus}${orderSql} LIMIT ?`)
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
    messageText?: string;
    knowledgeOnly?: boolean;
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

    // Match the whole message, including terms after the keyword cap and Chinese names
    // spanning tokenizer boundaries. Definitions alone must not trigger unrelated terms.
    const text = (opts.messageText ?? kws.join(" ")).toLowerCase();
    if (text) {
      addRows(this.db.prepare(
        "SELECT * FROM memories WHERE category='term' AND status='open' AND instr(?, lower(title)) > 0",
      ).all(text));
    }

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
      // Routing rules are applied by LocalProjectIndex, never as free-form instructions.
      if (rec.category === "project_rule") continue;
      if (rec.category === "term") {
        const name = rec.title.toLowerCase();
        let pos = text.indexOf(name);
        while (pos >= 0) {
          const end = pos + name.length;
          const left = /^[a-z0-9_]/.test(name) && /[a-z0-9_]/.test(text[pos - 1] ?? "");
          const right = /[a-z0-9_]$/.test(name) && /[a-z0-9_]/.test(text[end] ?? "");
          if (!left && !right) {
            scored.push({ rec, score: 100 + name.length });
            break;
          }
          pos = text.indexOf(name, pos + 1);
        }
        continue;
      }
      if (opts.knowledgeOnly && rec.category !== "fact") continue;
      if (rec.category === "fact") {
        if (rec.chatId && rec.chatId !== chatId) continue;
        if (!rec.chatId && rec.contactName && ![contactL, chatNameL].includes(rec.contactName.toLowerCase())) continue;
        if (!rec.chatId && rec.chatName && rec.chatName.toLowerCase() !== chatNameL) continue;
      }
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

      if (score <= 0 || (opts.knowledgeOnly && !kwHits)) continue;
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
    const sourceMessageId = String(r.source_message_id ?? "");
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
      ...(sourceMessageId ? { sourceMessageId } : {}),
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

  hasReplySampleBySourceMessageId(sourceMessageId: string): boolean {
    const clean = sourceMessageId.trim();
    if (!clean) return false;
    const row = this.db
      .prepare(`SELECT 1 FROM reply_samples WHERE source_message_id = ?
                UNION ALL SELECT 1 FROM deleted_reply_sources WHERE source_message_id = ? LIMIT 1`)
      .get(clean, clean);
    return Boolean(row);
  }

  // Poll windows overlap. Don't collect messages written while the chat was excluded.
  resumeChatLearning(chatId: string): void {
    if (chatId) this.setKv("memory_chat_resumed:" + chatId, Date.now());
  }

  chatLearningResumedAt(chatId: string): number {
    return this.getKv<number>("memory_chat_resumed:" + chatId) ?? 0;
  }

  /** Keep the per-day quota, profile and samples consistent even if an insert fails. */
  saveChatSamples(
    chat: Pick<ReplySampleRecord, "chatId" | "chatType" | "chatName" | "contactName"> & { openId: string },
    candidates: Array<{ sourceMessageId: string; createdAt: string; incomingText: string; finalReply: string }>,
  ): number {
    const key = "memory_daily_chat_samples";
    const day = new Date().toDateString();
    return this.transaction(() => {
      const quota = this.getKv<{ day: string; counts: [string, number][] }>(key);
      const counts = new Map(quota?.day === day ? quota.counts : []);
      const used = counts.get(chat.chatId) ?? 0;
      let added = 0;
      let latest = "";
      const { openId, ...scope } = chat;
      for (const candidate of candidates) {
        if (used + added >= 5) break;
        if (this.hasReplySampleBySourceMessageId(candidate.sourceMessageId)) continue;
        this.insertReplySample({ ...scope, ...candidate, aiDraft: "", wasEdited: false, draftId: 0 });
        if (candidate.createdAt > latest) latest = candidate.createdAt;
        added++;
      }
      if (added) {
        this.upsertContactProfile({ ...scope, openId, incrementSamples: added, lastInteractionAt: latest });
        counts.set(chat.chatId, used + added);
        this.setKv(key, { day, counts: [...counts] });
      }
      return added;
    });
  }

  insertReplySample(
    sample: Omit<ReplySampleRecord, "id" | "createdAt"> & { createdAt?: string },
  ): ReplySampleRecord {
    const createdAt = sample.createdAt || new Date().toISOString();
    const sourceMessageId = (sample.sourceMessageId ?? "").trim();
    const res = this.db
      .prepare(
        `
        INSERT INTO reply_samples (
          chat_id, chat_name, chat_type, contact_name,
          incoming_text, ai_draft, final_reply, was_edited, draft_id, source_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        sourceMessageId,
        createdAt,
      );
    return {
      ...sample,
      ...(sourceMessageId ? { sourceMessageId } : {}),
      createdAt,
      id: Number(res.lastInsertRowid ?? 0),
    };
  }

  /** Web sends have synthetic IDs. Match their text too, once per chat scan. */
  copilotReplyMatcher(chatId: string, aiTagText?: string): (messageId: string, text: string, at?: number) => boolean {
    const ids = new Set<string>();
    const texts = new Map<string, number>();
    const id = chatId.trim();
    if (id) {
      const rows = this.db.prepare(`
        SELECT reply_message_id, suggested_reply, edited_reply, created_at FROM copilot_drafts
        WHERE chat_id = ?
          AND feishu_message_id NOT GLOB 'sim_*' AND reaction_sent = '' AND reply_message_id NOT GLOB 'reaction_*'
        UNION ALL
        SELECT source_message_id, ai_draft, final_reply, created_at FROM reply_samples
        WHERE chat_id = ? AND (draft_id > 0 OR ai_draft <> '')
        UNION ALL
        SELECT '', suggested_chat_reply, '', created_at FROM ai_commands
        WHERE linked_chat_id = ? AND (reply_sent = 1 OR reply_filled = 1)
      `).all(id, id, id);
      for (const row of rows) {
        if (row.reply_message_id) ids.add(String(row.reply_message_id));
        for (const text of [row.suggested_reply, row.edited_reply]) {
          if (!text) continue;
          const key = normalizeReplyText(String(text), aiTagText);
          texts.set(key, Math.min(texts.get(key) ?? Infinity, Date.parse(String(row.created_at)) || 0));
        }
      }
      texts.delete("");
    }
    return (messageId, text, at) => {
      if (ids.has(messageId.trim()) || stripAiGeneratedTag(text, aiTagText) !== text.trim()) return true;
      // A later suggestion that echoes a genuine earlier reply must not invalidate its example.
      const first = texts.get(normalizeReplyText(text, aiTagText));
      return first !== undefined && (!at || first <= at + 5_000);
    };
  }

  /** Only simulations without a chat ID may use a unique name as a fallback. */
  listReplySamplesForChat(opts: ReplySampleQuery): ReplySampleRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 12, 60));
    const chatId = opts.chatId?.trim();
    const name = opts.contactName?.trim();
    if (!chatId && !name) return [];

    const where = (chatId ? "chat_id = ?" : "contact_name = ?") + (opts.chatType ? " AND chat_type = ?" : "");
    const params = [chatId || name!];
    if (opts.chatType) params.push(opts.chatType);
    let resolvedId = chatId;
    if (!chatId) {
      const chats = this.db.prepare(`
        SELECT DISTINCT chat_id, chat_type FROM reply_samples WHERE ${where} LIMIT 2
      `).all(...params);
      if (chats.length !== 1) return [];
      resolvedId = String(chats[0].chat_id);
    }

    const rows = this.db.prepare(`
      SELECT * FROM reply_samples WHERE ${where}
        AND ((draft_id = 0 AND ai_draft = '') OR was_edited = 1)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...params, Math.max(60, limit * 4));
    if (!rows.length) return [];

    const isCopilot = this.copilotReplyMatcher(resolvedId!, opts.aiTagText);
    const prefixes = ["/ai", opts.commandPrefix?.trim().toLowerCase()].filter(Boolean);
    const picked: ReplySampleRecord[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const sample = this.mapReplySampleRow(row);
      const reply = sample.finalReply.trim();
      const command = reply.replace(/^(?:@\S+\s+)+/, "").toLowerCase();
      if (!reply || prefixes.some(p => p && (command === p ||
          (command.startsWith(p) && /[\s:：]/.test(command[p.length]))))) continue;
      if (sample.draftId || sample.aiDraft) {
        if (!isEditedReplySample(sample, opts.aiTagText)) continue;
      } else if (isCopilot(sample.sourceMessageId ?? "", reply, Date.parse(sample.createdAt))) {
        // Also protect old history imports that had no explicit authorship field.
        continue;
      }
      const key = normalizeReplyText(reply, opts.aiTagText);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      picked.push(sample);
      if (picked.length >= limit) break;
    }
    return picked;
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

  findReplySamplesForContext(opts: ReplySampleQuery): ReplySampleRecord[] {
    const samples = this.listReplySamplesForChat({ ...opts, limit: 60 });
    return selectReplyExamples(samples, opts.limit ?? 4);
  }

  deleteReplySample(id: number): boolean {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT chat_id, contact_name FROM reply_samples WHERE id = ?").get(id);
      if (!row) return false;
      this.db.prepare(`
        UPDATE contact_profiles SET sample_count = MAX(0, sample_count - 1)
        WHERE chat_id = ? AND (chat_id <> '' OR contact_name = ?)
      `).run(String(row.chat_id), String(row.contact_name));
      // Keep only the ID so the next overlapping history scan cannot undo a deletion.
      this.db.prepare(`
        INSERT OR IGNORE INTO deleted_reply_sources(source_message_id)
        SELECT source_message_id FROM reply_samples WHERE id = ? AND source_message_id <> ''
      `).run(id);
      return Number(this.db.prepare("DELETE FROM reply_samples WHERE id = ?").run(id).changes) > 0;
    });
  }

  // ---- Contact Profiles ----

  private mapContactProfileRow(r: Record<string, unknown>): ContactProfileRecord {
    return {
      id: Number(r.id),
      chatId: String(r.chat_id ?? ""),
      openId: String(r.open_id ?? ""),
      contactName: String(r.contact_name ?? ""),
      chatType: (String(r.chat_type ?? "p2p") === "group" ? "group" : "p2p") as CopilotChatType,
      relationship: String(r.relationship ?? ""),
      tonePreference: String(r.tone_preference ?? ""),
      notes: String(r.notes ?? ""),
      autoRelationship: String(r.auto_relationship ?? ""),
      autoTonePreference: String(r.auto_tone_preference ?? ""),
      autoSummary: String(r.auto_summary ?? ""),
      profileMeta: normalizeContactProfileMeta(r.profile_meta),
      autoDistillEnabled: Number(r.auto_distill_enabled ?? 1) !== 0,
      pinnedForDistill: Number(r.pinned_for_distill ?? 0) === 1,
      lastDistilledAt: String(r.last_distilled_at ?? ""),
      lastDistilledMsgTs: Number(r.last_distilled_msg_ts ?? 0),
      distillVersion: Number(r.distill_version ?? 0),
      distillMessageCount: Number(r.distill_message_count ?? 0),
      distillError: String(r.distill_error ?? ""),
      sampleCount: Number(r.sample_count ?? 0),
      lastInteractionAt: String(r.last_interaction_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  private findExistingContactRowForUpsert(
    chatId: string,
    contactName: string,
    openId = "",
  ): { row: Record<string, unknown>; adoptedChatId: string } | null {
    const exact = this.db
      .prepare("SELECT * FROM contact_profiles WHERE chat_id = ? AND contact_name = ? LIMIT 1")
      .get(chatId, contactName) as Record<string, unknown> | undefined;
    if (exact) return { row: exact, adoptedChatId: chatId };

    // If a Feishu group/contact was renamed while retaining the same chat_id, reuse that row
    if (chatId) {
      const byChat = this.db
        .prepare("SELECT * FROM contact_profiles WHERE chat_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(chatId) as Record<string, unknown> | undefined;
      if (byChat) return { row: byChat, adoptedChatId: chatId };

      // Adopt manually-created profile (`chat_id = ''`) when a real chatId arrives
      const blankChat = this.db
        .prepare("SELECT * FROM contact_profiles WHERE chat_id = '' AND contact_name = ? LIMIT 1")
        .get(contactName) as Record<string, unknown> | undefined;
      if (blankChat && (!openId || !blankChat.open_id || blankChat.open_id === openId)) {
        return { row: blankChat, adoptedChatId: chatId };
      }

      if (openId) {
        const byOpen = this.db
          .prepare("SELECT * FROM contact_profiles WHERE open_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(openId) as Record<string, unknown> | undefined;
        if (byOpen) return { row: byOpen, adoptedChatId: chatId };
      }
      return null;
    }

    // If user edits/creates a profile by name in UI and a chat-bound row already exists, enrich it directly
    const byName = this.db
      .prepare("SELECT * FROM contact_profiles WHERE contact_name = ? ORDER BY updated_at DESC LIMIT 1")
      .get(contactName) as Record<string, unknown> | undefined;
    if (byName) {
      return { row: byName, adoptedChatId: String(byName.chat_id ?? "") };
    }
    return null;
  }

  upsertContactProfile(input: {
    chatId?: string;
    openId?: string;
    contactName: string;
    chatType?: CopilotChatType;
    relationship?: string;
    tonePreference?: string;
    notes?: string;
    autoDistillEnabled?: boolean;
    pinnedForDistill?: boolean;
    incrementSamples?: number;
    lastInteractionAt?: string;
  }): ContactProfileRecord {
    const chatId = (input.chatId ?? "").trim();
    const openId = (input.openId ?? "").trim();
    const contactName = input.contactName.trim();
    const chatType: CopilotChatType = input.chatType === "group" ? "group" : "p2p";
    const now = new Date().toISOString();
    const lastInteractionAt = input.lastInteractionAt || now;
    const inc = input.incrementSamples ?? 0;

    const matched = this.findExistingContactRowForUpsert(chatId, contactName, openId);

    if (matched) {
      const cur = this.mapContactProfileRow(matched.row);
      const nextChatId = matched.adoptedChatId || cur.chatId;
      const nextOpenId = openId || cur.openId;
      const isGenericName = contactName === "单聊" || contactName === "(未命名群聊)";
      const nextContactName = !isGenericName && contactName ? contactName : cur.contactName;
      const nextRel = input.relationship !== undefined ? input.relationship.trim() : cur.relationship;
      const nextTone =
        input.tonePreference !== undefined ? input.tonePreference.trim() : cur.tonePreference;
      const nextNotes = input.notes !== undefined ? input.notes.trim() : cur.notes;
      const nextAutoDistill =
        input.autoDistillEnabled !== undefined ? input.autoDistillEnabled : cur.autoDistillEnabled;
      const nextPinned =
        input.pinnedForDistill !== undefined ? input.pinnedForDistill : cur.pinnedForDistill;
      const nextSamples = Math.max(0, cur.sampleCount + inc);
      this.db
        .prepare(
          `
          UPDATE contact_profiles SET
            chat_id = ?,
            open_id = ?,
            contact_name = ?,
            chat_type = ?,
            relationship = ?,
            tone_preference = ?,
            notes = ?,
            auto_distill_enabled = ?,
            pinned_for_distill = ?,
            sample_count = ?,
            last_interaction_at = ?,
            updated_at = ?
          WHERE id = ?
          `,
        )
        .run(
          nextChatId,
          nextOpenId,
          nextContactName,
          chatType,
          nextRel,
          nextTone,
          nextNotes,
          nextAutoDistill ? 1 : 0,
          nextPinned ? 1 : 0,
          nextSamples,
          lastInteractionAt,
          now,
          cur.id,
        );
      return {
        ...cur,
        chatId: nextChatId,
        openId: nextOpenId,
        contactName: nextContactName,
        chatType,
        relationship: nextRel,
        tonePreference: nextTone,
        notes: nextNotes,
        autoDistillEnabled: nextAutoDistill,
        pinnedForDistill: nextPinned,
        sampleCount: nextSamples,
        lastInteractionAt,
        updatedAt: now,
      };
    }

    const autoDistillEnabled = input.autoDistillEnabled !== false;
    const pinnedForDistill = Boolean(input.pinnedForDistill);
    const res = this.db
      .prepare(
        `
        INSERT INTO contact_profiles (
          chat_id, open_id, contact_name, chat_type, relationship, tone_preference,
          notes, auto_distill_enabled, pinned_for_distill, sample_count, last_interaction_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        chatId,
        openId,
        contactName,
        chatType,
        (input.relationship ?? "").trim(),
        (input.tonePreference ?? "").trim(),
        (input.notes ?? "").trim(),
        autoDistillEnabled ? 1 : 0,
        pinnedForDistill ? 1 : 0,
        Math.max(0, inc),
        lastInteractionAt,
        now,
      );
    return {
      id: Number(res.lastInsertRowid ?? 0),
      chatId,
      openId,
      contactName,
      chatType,
      relationship: (input.relationship ?? "").trim(),
      tonePreference: (input.tonePreference ?? "").trim(),
      notes: (input.notes ?? "").trim(),
      autoRelationship: "",
      autoTonePreference: "",
      autoSummary: "",
      profileMeta: emptyContactProfileMeta(),
      autoDistillEnabled,
      pinnedForDistill,
      lastDistilledAt: "",
      lastDistilledMsgTs: 0,
      distillVersion: 0,
      distillMessageCount: 0,
      distillError: "",
      sampleCount: Math.max(0, inc),
      lastInteractionAt,
      updatedAt: now,
    };
  }

  /**
   * Persist AI-distilled profile fields & incremental cursor WITHOUT overwriting
   * any user-authored manual fields (`relationship`, `tone_preference`, `notes`).
   */
  saveDistilledContactProfile(input: {
    chatId: string;
    contactName: string;
    chatType: CopilotChatType;
    openId?: string;
    autoRelationship: string;
    autoTonePreference: string;
    autoSummary: string;
    profileMeta: ContactProfileMeta;
    updateAutoFields?: boolean;
    pinForDistill?: boolean;
    lastDistilledAt?: string;
    lastDistilledMsgTs: number;
    analyzedMessageCount: number;
    incrementSamples?: number;
    lastInteractionAt?: string;
  }): ContactProfileRecord {
    const chatId = input.chatId.trim();
    const openId = (input.openId ?? "").trim();
    const contactName = input.contactName.trim() || chatId || "未命名会话";
    const chatType: CopilotChatType = input.chatType === "group" ? "group" : "p2p";
    const now = new Date().toISOString();
    const distilledAt = input.lastDistilledAt || now;
    const updateAuto = input.updateAutoFields !== false;
    const normMeta = normalizeContactProfileMeta(input.profileMeta);
    const incSamples = Math.max(0, Math.floor(input.incrementSamples ?? 0));

    // Ensure a row exists first while preserving manual fields
    const base = this.upsertContactProfile({
      chatId,
      openId,
      contactName,
      chatType,
      incrementSamples: incSamples,
      lastInteractionAt: input.lastInteractionAt || now,
      ...(input.pinForDistill === true ? { pinnedForDistill: true } : {}),
    });

    const nextAutoRel = updateAuto ? input.autoRelationship.trim().slice(0, 60) : base.autoRelationship;
    const nextAutoTone = updateAuto
      ? input.autoTonePreference.trim().slice(0, 140)
      : base.autoTonePreference;
    const nextAutoSummary = updateAuto ? input.autoSummary.trim().slice(0, 260) : base.autoSummary;
    const nextMeta = updateAuto ? normMeta : base.profileMeta;
    const nextMsgTs = Math.max(base.lastDistilledMsgTs, Math.max(0, Math.floor(input.lastDistilledMsgTs)));
    const nextVersion = updateAuto ? base.distillVersion + 1 : base.distillVersion;
    const nextMsgCount = Math.max(0, Math.floor(input.analyzedMessageCount));
    const nextPinned = input.pinForDistill === true ? true : base.pinnedForDistill;
    const nextOpenId = openId || base.openId;

    this.db
      .prepare(
        `
        UPDATE contact_profiles SET
          open_id = ?,
          auto_relationship = ?,
          auto_tone_preference = ?,
          auto_summary = ?,
          profile_meta = ?,
          pinned_for_distill = ?,
          last_distilled_at = ?,
          last_distilled_msg_ts = ?,
          distill_version = ?,
          distill_message_count = ?,
          distill_error = '',
          updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        nextOpenId,
        nextAutoRel,
        nextAutoTone,
        nextAutoSummary,
        JSON.stringify(nextMeta),
        nextPinned ? 1 : 0,
        distilledAt,
        nextMsgTs,
        nextVersion,
        nextMsgCount,
        now,
        base.id,
      );

    return {
      ...base,
      openId: nextOpenId,
      autoRelationship: nextAutoRel,
      autoTonePreference: nextAutoTone,
      autoSummary: nextAutoSummary,
      profileMeta: nextMeta,
      pinnedForDistill: nextPinned,
      lastDistilledAt: distilledAt,
      lastDistilledMsgTs: nextMsgTs,
      distillVersion: nextVersion,
      distillMessageCount: nextMsgCount,
      distillError: "",
      updatedAt: now,
    };
  }

  recordContactProfileDistillError(input: {
    chatId: string;
    contactName: string;
    chatType: CopilotChatType;
    openId?: string;
    errorMessage: string;
  }): ContactProfileRecord {
    const base = this.upsertContactProfile({
      chatId: input.chatId,
      openId: input.openId,
      contactName: input.contactName || input.chatId || "未命名会话",
      chatType: input.chatType,
    });
    const now = new Date().toISOString();
    const errText = input.errorMessage.trim().slice(0, 220);
    this.db
      .prepare("UPDATE contact_profiles SET distill_error = ?, updated_at = ? WHERE id = ?")
      .run(errText, now, base.id);
    return {
      ...base,
      distillError: errText,
      updatedAt: now,
    };
  }

  getContactProfile(id: number): ContactProfileRecord | null {
    const row = this.db
      .prepare("SELECT * FROM contact_profiles WHERE id = ? LIMIT 1")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapContactProfileRow(row) : null;
  }

  findContactProfile(opts: {
    chatId?: string;
    contactName?: string;
    openId?: string;
    chatType?: CopilotChatType;
  }): ContactProfileRecord | null {
    const chatId = opts.chatId?.trim() ?? "";
    const contactName = opts.contactName?.trim() ?? "";
    const openId = opts.openId?.trim() ?? "";
    const typeFilter = opts.chatType ? " AND chat_type = ?" : "";

    const byChatRow = chatId
      ? (this.db
          .prepare("SELECT * FROM contact_profiles WHERE chat_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(chatId) as Record<string, unknown> | undefined)
      : undefined;
    const byOpenRow =
      !byChatRow && openId
        ? (this.db
            .prepare(
              `SELECT * FROM contact_profiles WHERE open_id = ?${typeFilter} ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(...(opts.chatType ? [openId, opts.chatType] : [openId])) as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const byNameRow = contactName
      ? (this.db
          .prepare(
            `SELECT * FROM contact_profiles WHERE contact_name = ?${typeFilter} ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(...(opts.chatType ? [contactName, opts.chatType] : [contactName])) as
          | Record<string, unknown>
          | undefined)
      : undefined;

    const primary = byChatRow
      ? this.mapContactProfileRow(byChatRow)
      : byOpenRow
        ? this.mapContactProfileRow(byOpenRow)
        : null;
    // A display name is not an identity. Keep manually entered, unbound profiles
    // available without mixing the tone/notes of two people with the same name.
    const byName = byNameRow &&
      (!chatId || !byNameRow.chat_id || byNameRow.chat_id === chatId) &&
      (!openId || !byNameRow.open_id || byNameRow.open_id === openId)
      ? this.mapContactProfileRow(byNameRow) : null;

    if (primary && byName && primary.id !== byName.id) {
      return {
        ...primary,
        openId: primary.openId || byName.openId,
        relationship: primary.relationship || byName.relationship,
        tonePreference: primary.tonePreference || byName.tonePreference,
        notes: primary.notes || byName.notes,
        autoRelationship: primary.autoRelationship || byName.autoRelationship,
        autoTonePreference: primary.autoTonePreference || byName.autoTonePreference,
        autoSummary: primary.autoSummary || byName.autoSummary,
        profileMeta:
          primary.autoSummary || primary.autoRelationship || primary.profileMeta.topics.length > 0
            ? primary.profileMeta
            : byName.profileMeta,
      };
    }
    return primary ?? byName;
  }

  /**
   * Look up a personal (P2P) contact profile for a group-chat speaker using `open_id` first,
   * then falling back to exact `contact_name` match on `chat_type = 'p2p'`.
   */
  findSpeakerProfile(opts: { senderId?: string; senderName?: string }): ContactProfileRecord | null {
    const senderId = (opts.senderId ?? "").trim();
    const senderName = (opts.senderName ?? "").trim();
    if (!senderId && !senderName) return null;

    if (senderId) {
      const byOpen = this.db
        .prepare(
          "SELECT * FROM contact_profiles WHERE chat_type = 'p2p' AND open_id = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(senderId) as Record<string, unknown> | undefined;
      if (byOpen) return this.mapContactProfileRow(byOpen);
    }

    if (senderName) {
      const byName = this.db
        .prepare(
          "SELECT * FROM contact_profiles WHERE chat_type = 'p2p' AND contact_name = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(senderName) as Record<string, unknown> | undefined;
      if (byName && (!senderId || !byName.open_id)) return this.mapContactProfileRow(byName);
    }
    return null;
  }

  listContactProfiles(opts: {
    limit?: number;
    search?: string;
    chatType?: CopilotChatType | "all";
    pinnedOnly?: boolean;
    distilledOnly?: boolean;
  } = {}): ContactProfileRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 300));
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (opts.chatType && opts.chatType !== "all") {
      clauses.push("chat_type = ?");
      params.push(opts.chatType);
    }
    if (opts.pinnedOnly) {
      clauses.push("pinned_for_distill = 1");
    }
    if (opts.distilledOnly) {
      clauses.push("(auto_relationship != '' OR auto_tone_preference != '' OR auto_summary != '')");
    }
    if (opts.search?.trim()) {
      const like = `%${escapeSqlLike(opts.search.trim())}%`;
      clauses.push(
        "(contact_name LIKE ? ESCAPE '\\' OR relationship LIKE ? ESCAPE '\\' OR tone_preference LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR auto_relationship LIKE ? ESCAPE '\\' OR auto_tone_preference LIKE ? ESCAPE '\\' OR auto_summary LIKE ? ESCAPE '\\' OR profile_meta LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like, like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);

    const rows = this.db
      .prepare(
        `
        SELECT * FROM contact_profiles
        ${where}
        ORDER BY pinned_for_distill DESC,
                 CASE WHEN auto_summary != '' OR auto_relationship != '' OR auto_tone_preference != '' THEN 1 ELSE 0 END DESC,
                 sample_count DESC,
                 last_interaction_at DESC
        LIMIT ?
        `,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapContactProfileRow(r));
  }

  updateContactProfile(
    id: number,
    patch: Partial<
      Pick<
        ContactProfileRecord,
        | "contactName"
        | "chatType"
        | "openId"
        | "relationship"
        | "tonePreference"
        | "notes"
        | "autoDistillEnabled"
        | "pinnedForDistill"
      >
    > & { clearAutoProfile?: boolean },
  ): ContactProfileRecord | null {
    const cur = this.getContactProfile(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const clearAuto = Boolean(patch.clearAutoProfile);
    const next: ContactProfileRecord = {
      ...cur,
      ...(patch.contactName !== undefined ? { contactName: patch.contactName.trim() } : {}),
      ...(patch.chatType !== undefined ? { chatType: patch.chatType } : {}),
      ...(patch.openId !== undefined ? { openId: patch.openId.trim() } : {}),
      ...(patch.relationship !== undefined ? { relationship: patch.relationship.trim() } : {}),
      ...(patch.tonePreference !== undefined ? { tonePreference: patch.tonePreference.trim() } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes.trim() } : {}),
      ...(patch.autoDistillEnabled !== undefined
        ? { autoDistillEnabled: Boolean(patch.autoDistillEnabled) }
        : {}),
      ...(patch.pinnedForDistill !== undefined
        ? { pinnedForDistill: Boolean(patch.pinnedForDistill) }
        : {}),
      ...(clearAuto
        ? {
            autoRelationship: "",
            autoTonePreference: "",
            autoSummary: "",
            profileMeta: emptyContactProfileMeta(),
            lastDistilledAt: "",
            lastDistilledMsgTs: 0,
            distillVersion: 0,
            distillMessageCount: 0,
            distillError: "",
          }
        : {}),
      updatedAt: now,
    };
    this.db
      .prepare(
        `
        UPDATE contact_profiles SET
          contact_name = ?,
          chat_type = ?,
          open_id = ?,
          relationship = ?,
          tone_preference = ?,
          notes = ?,
          auto_relationship = ?,
          auto_tone_preference = ?,
          auto_summary = ?,
          profile_meta = ?,
          auto_distill_enabled = ?,
          pinned_for_distill = ?,
          last_distilled_at = ?,
          last_distilled_msg_ts = ?,
          distill_version = ?,
          distill_message_count = ?,
          distill_error = ?,
          updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        next.contactName,
        next.chatType,
        next.openId,
        next.relationship,
        next.tonePreference,
        next.notes,
        next.autoRelationship,
        next.autoTonePreference,
        next.autoSummary,
        JSON.stringify(next.profileMeta),
        next.autoDistillEnabled ? 1 : 0,
        next.pinnedForDistill ? 1 : 0,
        next.lastDistilledAt,
        next.lastDistilledMsgTs,
        next.distillVersion,
        next.distillMessageCount,
        next.distillError,
        next.updatedAt,
        id,
      );
    if (!cur.autoDistillEnabled && next.autoDistillEnabled) this.resumeChatLearning(next.chatId);
    return next;
  }

  deleteContactProfile(id: number): boolean {
    const res = this.db.prepare("DELETE FROM contact_profiles WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * Cross-session team jargon lookup: matches domain terms/abbreviations distilled across
   * all profiles against incoming text so shorthand (e.g. GA, DS, PIE, udpping, online)
   * is understood even in chats where the term was not explicitly defined yet.
   */
  recallRelevantJargonFromProfiles(
    text: string,
    opts: { excludeChatId?: string; excludeTerms?: string[]; limit?: number } = {},
  ): string[] {
    const cleanText = text.trim();
    if (!cleanText) return [];
    const textL = cleanText.toLowerCase();
    const limit = Math.max(1, Math.min(opts.limit ?? 4, 8));
    const excludeChatId = (opts.excludeChatId ?? "").trim();
    const seenTerms = new Set(
      (opts.excludeTerms ?? [])
        .map((t) => t.split(/[=:：]/)[0]?.trim().toLowerCase() ?? "")
        .filter(Boolean),
    );

    const rows = this.db
      .prepare(
        "SELECT chat_id, profile_meta FROM contact_profiles WHERE profile_meta != '{}' AND profile_meta != '' ORDER BY pinned_for_distill DESC, updated_at DESC LIMIT 120",
      )
      .all() as Array<{ chat_id?: string; profile_meta?: string }>;

    const matched: string[] = [];
    for (const row of rows) {
      if (excludeChatId && String(row.chat_id ?? "") === excludeChatId) continue;
      const meta = normalizeContactProfileMeta(row.profile_meta);
      for (const entry of meta.jargon) {
        const sepIdx = entry.search(/[=:：]/);
        if (sepIdx <= 0) continue;
        const rawTerm = entry.slice(0, sepIdx).trim();
        const termL = rawTerm.toLowerCase();
        if (termL.length < 2 || seenTerms.has(termL)) continue;

        const isShortAscii = /^[a-z0-9_-]{2,5}$/i.test(rawTerm);
        const hit = isShortAscii
          ? new RegExp(
              `(?:^|[^a-z0-9_])${rawTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9_])`,
              "i",
            ).test(cleanText)
          : textL.includes(termL);
        if (!hit) continue;

        seenTerms.add(termL);
        matched.push(entry);
        if (matched.length >= limit) return matched;
      }
    }
    return matched;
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
    const distilledContacts = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM contact_profiles WHERE auto_relationship != '' OR auto_tone_preference != '' OR auto_summary != ''",
        )
        .get() as { cnt?: number }
    )?.cnt ?? 0;
    const pinnedContacts = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM contact_profiles WHERE pinned_for_distill = 1")
        .get() as { cnt?: number }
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
      distilledContacts: Number(distilledContacts),
      pinnedContacts: Number(pinnedContacts),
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

  private parseActionPlanJson(raw: unknown): AiActionPlan | null {
    const str = String(raw ?? "").trim();
    if (!str) return null;
    try {
      const obj = JSON.parse(str) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
      const riskRaw = String(obj.riskLevel ?? "medium").toLowerCase();
      const riskLevel: AiActionRiskLevel =
        riskRaw === "low" || riskRaw === "high" ? riskRaw : "medium";
      const changes: AiActionPlanChange[] = Array.isArray(obj.changes)
        ? obj.changes
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
            .map((c) => ({
              item: String(c.item ?? "").trim(),
              ...(c.before ? { before: String(c.before).trim() } : {}),
              after: String(c.after ?? "").trim(),
              ...(c.reason ? { reason: String(c.reason).trim() } : {}),
            }))
            .filter((c) => Boolean(c.item || c.after))
        : [];
      const executionSteps = Array.isArray(obj.executionSteps)
        ? obj.executionSteps.map((s) => String(s ?? "").trim()).filter(Boolean)
        : [];
      const warnings = Array.isArray(obj.warnings)
        ? obj.warnings.map((w) => String(w ?? "").trim()).filter(Boolean)
        : [];
      const title = String(obj.title ?? "").trim();
      const targetSummary = String(obj.targetSummary ?? "").trim();
      const toolHint = String(obj.toolHint ?? "").trim();
      if (!title && !targetSummary && changes.length === 0 && executionSteps.length === 0) {
        return null;
      }
      return {
        title: title || "拟执行外部写操作",
        targetSummary,
        riskLevel,
        toolHint,
        changes,
        executionSteps,
        warnings,
      };
    } catch {
      return null;
    }
  }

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

    const rawMode = String(r.task_mode ?? "code");
    const taskMode: AiCommandTaskMode = rawMode === "action" ? "action" : "code";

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
      taskMode,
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
      actionPlan: this.parseActionPlanJson(r.action_plan),
      actionExecuted: Boolean(Number(r.action_executed ?? 0)),
      actionUserNote: String(r.action_user_note ?? ""),
      actionExecutionResult: String(r.action_execution_result ?? ""),
      agentSessionId: String(r.agent_session_id ?? ""),
      turnCount: Math.max(1, Number(r.turn_count ?? 1)),
      progressLog: String(r.progress_log ?? ""),
      commitHash: String(r.commit_hash ?? ""),
      pushed: Boolean(Number(r.pushed ?? 0)),
      replySent: Boolean(Number(r.reply_sent ?? 0)),
      replyFilled: Boolean(Number(r.reply_filled ?? 0)),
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
    input: Omit<
      AiCommandRecord,
      | "id"
      | "createdAt"
      | "updatedAt"
      | "taskMode"
      | "actionPlan"
      | "actionExecuted"
      | "actionUserNote"
      | "actionExecutionResult"
      | "agentSessionId"
      | "turnCount"
      | "progressLog"
      | "replyFilled"
    > & {
      replyFilled?: boolean;
      taskMode?: AiCommandTaskMode;
      actionPlan?: AiActionPlan | null;
      actionExecuted?: boolean;
      actionUserNote?: string;
      actionExecutionResult?: string;
      agentSessionId?: string;
      turnCount?: number;
      progressLog?: string;
      createdAt?: string;
      updatedAt?: string;
    },
  ): AiCommandRecord {
    const now = new Date().toISOString();
    const createdAt = input.createdAt || now;
    const updatedAt = input.updatedAt || now;
    const taskMode: AiCommandTaskMode = input.taskMode === "action" ? "action" : "code";
    const actionPlan = input.actionPlan ?? null;
    const actionExecuted = Boolean(input.actionExecuted);
    const actionUserNote = input.actionUserNote ?? "";
    const actionExecutionResult = input.actionExecutionResult ?? "";
    const agentSessionId = input.agentSessionId ?? "";
    const turnCount = Math.max(1, Math.floor(input.turnCount ?? 1));
    const progressLog = input.progressLog ?? "";
    const res = this.db
      .prepare(
        `
        INSERT INTO ai_commands (
          feishu_message_id, source_channel, chat_id, chat_name, chat_type, is_bot_dm,
          parent_message_id, linked_draft_id, linked_chat_id, linked_chat_name, linked_chat_type, linked_sender_name,
          raw_text, instruction, task_mode, engine, commit_mode, direct_commit_requested,
          project_id, project_name, project_root_path, vcs_type, vcs_branch,
          status, summary, analysis, verification, commit_message, suggested_chat_reply,
          changed_files, diff_preview, action_plan, action_executed, action_user_note, action_execution_result,
          agent_session_id, turn_count, progress_log,
          commit_hash, pushed, reply_sent, reply_filled, card_message_id,
          error_message, duration_ms, created_at, updated_at, completed_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?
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
        taskMode,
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
        actionPlan ? JSON.stringify(actionPlan) : "",
        actionExecuted ? 1 : 0,
        actionUserNote,
        actionExecutionResult,
        agentSessionId,
        turnCount,
        progressLog,
        input.commitHash,
        input.pushed ? 1 : 0,
        input.replySent ? 1 : 0,
        input.replyFilled ? 1 : 0,
        input.cardMessageId,
        input.errorMessage,
        input.durationMs,
        createdAt,
        updatedAt,
        input.status === "completed" || input.status === "committed" ? updatedAt : null,
      );
    return {
      ...input,
      replyFilled: input.replyFilled ?? false,
      taskMode,
      actionPlan,
      actionExecuted,
      actionUserNote,
      actionExecutionResult,
      agentSessionId,
      turnCount,
      progressLog,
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
        | "taskMode"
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
        | "actionPlan"
        | "actionExecuted"
        | "actionUserNote"
        | "actionExecutionResult"
        | "agentSessionId"
        | "turnCount"
        | "progressLog"
        | "commitHash"
        | "pushed"
        | "replySent"
        | "replyFilled"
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
          task_mode = ?,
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
          action_plan = ?,
          action_executed = ?,
          action_user_note = ?,
          action_execution_result = ?,
          agent_session_id = ?,
          turn_count = ?,
          progress_log = ?,
          commit_hash = ?,
          pushed = ?,
          reply_sent = ?,
          reply_filled = ?,
          card_message_id = ?,
          error_message = ?,
          duration_ms = ?,
          updated_at = ?,
          completed_at = CASE WHEN ? IN ('completed','committed') THEN COALESCE(completed_at, ?) ELSE NULL END
        WHERE id = ?
        `,
      )
      .run(
        next.taskMode,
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
        next.actionPlan ? JSON.stringify(next.actionPlan) : "",
        next.actionExecuted ? 1 : 0,
        next.actionUserNote,
        next.actionExecutionResult,
        next.agentSessionId,
        next.turnCount,
        next.progressLog,
        next.commitHash,
        next.pushed ? 1 : 0,
        next.replySent ? 1 : 0,
        next.replyFilled ? 1 : 0,
        next.cardMessageId,
        next.errorMessage,
        next.durationMs,
        updatedAt,
        next.status,
        updatedAt,
        id,
      );
    return next;
  }

  private aiCommandFilter(opts: { status?: string; search?: string }) {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts.status === "today_completed") {
      clauses.push("completed_at >= ?");
      params.push(startOfLocalDay());
    } else if (opts.status && opts.status !== "all") {
      const statuses = AI_COMMAND_FILTERS.find((filter) => filter.status === opts.status)?.statuses ?? [opts.status];
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
    if (opts.search && opts.search.trim()) {
      clauses.push(
        "(instruction LIKE ? ESCAPE '\\' OR project_name LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR analysis LIKE ? ESCAPE '\\' OR commit_message LIKE ? ESCAPE '\\' OR linked_chat_name LIKE ? ESCAPE '\\' OR action_plan LIKE ? ESCAPE '\\' OR action_execution_result LIKE ? ESCAPE '\\')",
      );
      const like = `%${escapeSqlLike(opts.search.trim())}%`;
      params.push(like, like, like, like, like, like, like, like);
    }

    return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  listAiCommands(
    opts: { limit?: number; status?: string; search?: string } = {},
  ): AiCommandRecord[] {
    const { where, params } = this.aiCommandFilter(opts);
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const rows = this.db
      .prepare(`SELECT * FROM ai_commands ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAiCommandRow(r));
  }

  getAiCommandCounts(search?: string): AiCommandCounts {
    const { where, params } = this.aiCommandFilter({ search });
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS cnt, COUNT(CASE WHEN completed_at >= ? THEN 1 END) AS today
        FROM ai_commands ${where} GROUP BY status`)
      .all(startOfLocalDay(), ...params) as Array<{ status: string; cnt: number; today: number }>;
    const map = Object.fromEntries(rows.map((r) => [r.status, Number(r.cnt)]));
    const counts: AiCommandCounts = {
      total: rows.reduce((sum, row) => sum + row.cnt, 0),
      todayCompleted: rows.reduce((sum, row) => sum + row.today, 0),
      running: 0, awaitingConfirm: 0, committed: 0, completed: 0, failed: 0, cancelled: 0, reverted: 0,
    };
    for (const { count, statuses } of AI_COMMAND_FILTERS) {
      counts[count] = statuses.reduce((sum, status) => sum + (map[status] ?? 0), 0);
    }
    return counts;
  }

  getAiCommandTotal(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM ai_commands").get();
    return Number(row?.cnt ?? 0);
  }

  clearAiCommands(): number {
    const res = this.db.prepare("DELETE FROM ai_commands").run();
    return Number(res.changes ?? 0);
  }

  exportMemoryBackupData(): {
    matters: import("../shared/backup.js").MatterBackup[];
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
      matters: this.matters.exportBackup(new Map(memRows.map((row, i) => [Number(row.id), i]))),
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
      matters?: import("../shared/backup.js").MatterBackup[];
      contactProfiles?: Array<Partial<Omit<ContactProfileRecord, "id">>>;
      replySamples?: Array<Partial<Omit<ReplySampleRecord, "id">>>;
    },
    mode: "merge" | "replace" = "merge",
    persistConfig?: () => void,
  ): {
    importedMemories: number;
    importedMatters?: number;
    importedContacts: number;
    importedSamples: number;
  } {
    if (mode === "replace" && ![input.memories, input.contactProfiles, input.replySamples].every(Array.isArray)) {
      throw new Error("覆盖恢复需要完整的记忆、联系人画像和回复样本列表。");
    }
    return this.transaction(() => {
      if (mode === "replace") {
        this.db.exec("DELETE FROM memories; DELETE FROM contact_profiles; DELETE FROM reply_samples;");
      }

      let importedMemories = 0;
      const existingMemKeys = new Map<string, number>();
      const memoryIds = new Map<number, number>();
      if (mode === "merge") {
        const curRows = this.db
          .prepare("SELECT id, category, title, contact_name, created_at, direction FROM memories")
          .all() as Array<Record<string, unknown>>;
        for (const r of curRows) {
          existingMemKeys.set(
            JSON.stringify([r.category, r.title, r.contact_name, r.created_at, r.direction]), Number(r.id),
          );
        }
      }

      const memInsert = this.db.prepare(
        `
        INSERT INTO memories (
          category, title, content, contact_name, chat_id, chat_name,
          source_type, source_ref, due_text, status, importance, tags,
          created_at, updated_at, direction, counterparty_id, delivery
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const [index, m] of (input.memories ?? []).entries()) {
        const title = String(m.title ?? "").trim();
        if (!title) continue;
        const category =
          m.category === "commitment" ||
          m.category === "fact" ||
          m.category === "term" ||
          m.category === "project_rule" ||
          m.category === "preference" ||
          m.category === "contact_note"
            ? m.category
            : "fact";
        const contactName = String(m.contactName ?? "").trim();
        const now = new Date().toISOString();
        const createdAt = String(m.createdAt || now);
        const updatedAt = String(m.updatedAt || createdAt);
        const key = JSON.stringify([category, title, contactName, createdAt, m.direction ?? "mine"]);
        const prior = existingMemKeys.get(key);
        if (mode === "merge" && prior) {
          memoryIds.set(index, prior);
          continue;
        }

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

        if (category === "term") {
          validateTerm({ title, content: m.content ?? "", contactName, chatId: m.chatId ?? "", chatName: m.chatName ?? "" });
          if (mode === "merge" && status === "open" && this.getActiveTerm(title)) continue;
        }
        if (category === "project_rule") {
          validateProjectRule({ title, content: m.content ?? "", contactName, chatId: m.chatId ?? "", chatName: m.chatName ?? "", sourceType });
          if (mode === "merge" && status === "open" && this.getActiveKnowledge(category, title)) continue;
        }
        const inserted = memInsert.run(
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
          m.direction === "theirs" ? "theirs" : "mine",
          m.counterpartyId ?? "",
          m.direction === "theirs" && m.delivery ? JSON.stringify(m.delivery) : "",
        );
        const restoredId = Number(inserted.lastInsertRowid);
        existingMemKeys.set(key, restoredId);
        memoryIds.set(index, restoredId);
        importedMemories += 1;
      }

      const importedMatters = input.matters ? this.matters.restoreBackup(input.matters, memoryIds, mode === "replace") : 0;
      let importedContacts = 0;
      const contactUpsert = this.db.prepare(
        `
        INSERT INTO contact_profiles (
          chat_id, open_id, contact_name, chat_type, relationship, tone_preference, notes,
          auto_relationship, auto_tone_preference, auto_summary, profile_meta,
          auto_distill_enabled, pinned_for_distill, last_distilled_at, last_distilled_msg_ts,
          distill_version, distill_message_count, distill_error,
          sample_count, last_interaction_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, contact_name) DO UPDATE SET
          open_id = CASE WHEN excluded.open_id != '' THEN excluded.open_id ELSE contact_profiles.open_id END,
          chat_type = excluded.chat_type,
          relationship = CASE WHEN excluded.relationship != '' THEN excluded.relationship ELSE contact_profiles.relationship END,
          tone_preference = CASE WHEN excluded.tone_preference != '' THEN excluded.tone_preference ELSE contact_profiles.tone_preference END,
          notes = CASE WHEN excluded.notes != '' THEN excluded.notes ELSE contact_profiles.notes END,
          auto_relationship = CASE WHEN excluded.auto_relationship != '' THEN excluded.auto_relationship ELSE contact_profiles.auto_relationship END,
          auto_tone_preference = CASE WHEN excluded.auto_tone_preference != '' THEN excluded.auto_tone_preference ELSE contact_profiles.auto_tone_preference END,
          auto_summary = CASE WHEN excluded.auto_summary != '' THEN excluded.auto_summary ELSE contact_profiles.auto_summary END,
          profile_meta = CASE WHEN excluded.profile_meta != '{}' THEN excluded.profile_meta ELSE contact_profiles.profile_meta END,
          auto_distill_enabled = excluded.auto_distill_enabled,
          pinned_for_distill = MAX(contact_profiles.pinned_for_distill, excluded.pinned_for_distill),
          last_distilled_at = MAX(contact_profiles.last_distilled_at, excluded.last_distilled_at),
          last_distilled_msg_ts = MAX(contact_profiles.last_distilled_msg_ts, excluded.last_distilled_msg_ts),
          distill_version = MAX(contact_profiles.distill_version, excluded.distill_version),
          distill_message_count = MAX(contact_profiles.distill_message_count, excluded.distill_message_count),
          sample_count = MAX(contact_profiles.sample_count, excluded.sample_count),
          last_interaction_at = MAX(contact_profiles.last_interaction_at, excluded.last_interaction_at),
          updated_at = excluded.updated_at
        `,
      );
      for (const c of input.contactProfiles ?? []) {
        const contactName = String(c.contactName ?? "").trim();
        if (!contactName) continue;
        const now = new Date().toISOString();
        const metaStr = c.profileMeta ? JSON.stringify(normalizeContactProfileMeta(c.profileMeta)) : "{}";
        contactUpsert.run(
          String(c.chatId ?? "").trim(),
          String(c.openId ?? "").trim(),
          contactName,
          c.chatType === "group" ? "group" : "p2p",
          String(c.relationship ?? "").trim(),
          String(c.tonePreference ?? "").trim(),
          String(c.notes ?? "").trim(),
          String(c.autoRelationship ?? "").trim(),
          String(c.autoTonePreference ?? "").trim(),
          String(c.autoSummary ?? "").trim(),
          metaStr,
          c.autoDistillEnabled === false ? 0 : 1,
          c.pinnedForDistill ? 1 : 0,
          String(c.lastDistilledAt ?? "").trim(),
          Math.max(0, Math.floor(Number(c.lastDistilledMsgTs ?? 0) || 0)),
          Math.max(0, Math.floor(Number(c.distillVersion ?? 0) || 0)),
          Math.max(0, Math.floor(Number(c.distillMessageCount ?? 0) || 0)),
          String(c.distillError ?? "").trim(),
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
          incoming_text, ai_draft, final_reply, was_edited, draft_id, source_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const s of input.replySamples ?? []) {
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
          String(s.sourceMessageId ?? "").trim(),
          createdAt,
        );
        importedSamples += 1;
      }

      // Replacing data, rebuilding the derived index and applying the config
      // must commit together. No partially restored state on write failure.
      if (mode === "replace" || importedMemories > 0) {
        this.rebuildMemoryIndexInTransaction();
        this.activity.syncDeadlines(this.openCommitments(new Date(), true));
      }
      persistConfig?.();
      return { importedMemories, importedContacts, importedSamples, ...(input.matters ? { importedMatters } : {}) };
    });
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

  // ==================== Meego Proactive Agent Proposals ====================

  private rowToMeegoProposal(row: Record<string, unknown>): MeegoProposalRecord {
    const parseStrArray = (raw: unknown): string[] => {
      if (typeof raw !== "string" || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
      } catch {
        return [];
      }
    };
    const parseEvidences = (raw: unknown): MeegoProposalEvidence[] => {
      if (typeof raw !== "string" || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const out: MeegoProposalEvidence[] = [];
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const kindRaw = String(rec.kind ?? "field");
          const kind: MeegoProposalEvidence["kind"] =
            kindRaw === "code" ||
            kindRaw === "vcs" ||
            kindRaw === "doc" ||
            kindRaw === "comment" ||
            kindRaw === "field"
              ? kindRaw
              : "field";
          const summary = String(rec.summary ?? "").trim();
          if (!summary) continue;
          const ref = String(rec.ref ?? "").trim();
          out.push(ref ? { kind, summary, ref } : { kind, summary });
        }
        return out;
      } catch {
        return [];
      }
    };

    const relRaw = String(row.relation ?? "assigned");
    const relation: MeegoRelation =
      relRaw === "watched" || relRaw === "both" ? relRaw : "assigned";
    const confRaw = String(row.confidence ?? "low");
    const confidence: MeegoConfidence =
      confRaw === "high" || confRaw === "medium" ? confRaw : "low";
    const stRaw = String(row.status ?? "pending");
    const status: MeegoProposalStatus =
      stRaw === "publishing" ||
      stRaw === "published" ||
      stRaw === "dismissed" ||
      stRaw === "skipped" ||
      stRaw === "failed"
        ? stRaw
        : "pending";

    return {
      id: Number(row.id ?? 0),
      projectKey: String(row.project_key ?? ""),
      projectName: String(row.project_name ?? ""),
      projectSimpleName: String(row.project_simple_name ?? ""),
      workItemId: String(row.work_item_id ?? ""),
      workItemType: String(row.work_item_type ?? ""),
      workItemTypeName: String(row.work_item_type_name ?? ""),
      workItemName: String(row.work_item_name ?? ""),
      workItemStatus: String(row.work_item_status ?? ""),
      workItemUrl: String(row.work_item_url ?? ""),
      relation,
      nodeNames: parseStrArray(row.node_names),
      priority: String(row.priority ?? ""),
      sourceFingerprint: String(row.source_fingerprint ?? ""),
      confidence,
      hasClearConclusion: Number(row.has_clear_conclusion ?? 0) === 1,
      riskFlags: parseStrArray(row.risk_flags),
      summary: String(row.summary ?? ""),
      analysis: String(row.analysis ?? ""),
      evidences: parseEvidences(row.evidences),
      suggestedComment: String(row.suggested_comment ?? ""),
      editedComment: String(row.edited_comment ?? ""),
      status,
      cardMessageId: String(row.card_message_id ?? ""),
      publishedCommentId: String(row.published_comment_id ?? ""),
      publishedAt: row.published_at ? String(row.published_at) : null,
      notifiedAt: row.notified_at ? String(row.notified_at) : null,
      engineUsed: String(row.engine_used ?? ""),
      durationMs: Number(row.duration_ms ?? 0),
      errorMessage: String(row.error_message ?? ""),
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  insertMeegoProposal(
    input: Omit<MeegoProposalRecord, "id" | "createdAt" | "updatedAt"> & {
      createdAt?: string;
      updatedAt?: string;
    },
  ): MeegoProposalRecord {
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const res = this.db
      .prepare(
        `
        INSERT INTO meego_proposals (
          project_key, project_name, project_simple_name, work_item_id,
          work_item_type, work_item_type_name, work_item_name, work_item_status,
          work_item_url, relation, node_names, priority, source_fingerprint,
          confidence, has_clear_conclusion, risk_flags, summary, analysis,
          evidences, suggested_comment, edited_comment, status,
          card_message_id, published_comment_id, published_at, notified_at,
          engine_used, duration_ms, error_message, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
        `,
      )
      .run(
        input.projectKey,
        input.projectName,
        input.projectSimpleName,
        input.workItemId,
        input.workItemType,
        input.workItemTypeName,
        input.workItemName,
        input.workItemStatus,
        input.workItemUrl,
        input.relation,
        JSON.stringify(input.nodeNames ?? []),
        input.priority,
        input.sourceFingerprint,
        input.confidence,
        input.hasClearConclusion ? 1 : 0,
        JSON.stringify(input.riskFlags ?? []),
        input.summary,
        input.analysis,
        JSON.stringify(input.evidences ?? []),
        input.suggestedComment,
        input.editedComment,
        input.status,
        input.cardMessageId,
        input.publishedCommentId,
        input.publishedAt,
        input.notifiedAt,
        input.engineUsed,
        Math.max(0, Math.floor(input.durationMs ?? 0)),
        input.errorMessage,
        createdAt,
        updatedAt,
      );
    return this.getMeegoProposalById(Number(res.lastInsertRowid))!;
  }

  getMeegoProposalById(id: number): MeegoProposalRecord | null {
    const row = this.db
      .prepare("SELECT * FROM meego_proposals WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToMeegoProposal(row) : null;
  }

  getMeegoProposalByCardMessageId(cardMessageId: string): MeegoProposalRecord | null {
    if (!cardMessageId) return null;
    const row = this.db
      .prepare("SELECT * FROM meego_proposals WHERE card_message_id = ? ORDER BY id DESC LIMIT 1")
      .get(cardMessageId) as Record<string, unknown> | undefined;
    return row ? this.rowToMeegoProposal(row) : null;
  }

  getLatestMeegoProposalForWorkItem(
    projectKey: string,
    workItemId: string,
  ): MeegoProposalRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM meego_proposals WHERE project_key = ? AND work_item_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(projectKey, workItemId) as Record<string, unknown> | undefined;
    return row ? this.rowToMeegoProposal(row) : null;
  }

  listMeegoProposals(
    opts: { status?: string; relation?: string; limit?: number } = {},
  ): MeegoProposalRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.relation && opts.relation !== "all") {
      clauses.push("relation = ?");
      params.push(opts.relation);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM meego_proposals ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMeegoProposal(r));
  }

  listUnnotifiedPendingMeegoProposals(limit = 10): MeegoProposalRecord[] {
    const capped = Math.min(50, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `
        SELECT * FROM meego_proposals
        WHERE status = 'pending' AND has_clear_conclusion = 1 AND (notified_at IS NULL OR notified_at = '')
        ORDER BY
          CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
          id ASC
        LIMIT ?
        `,
      )
      .all(capped) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMeegoProposal(r));
  }

  updateMeegoProposal(
    id: number,
    patch: Partial<{
      workItemName: string;
      workItemStatus: string;
      workItemUrl: string;
      relation: MeegoRelation;
      nodeNames: string[];
      priority: string;
      sourceFingerprint: string;
      confidence: MeegoConfidence;
      hasClearConclusion: boolean;
      riskFlags: string[];
      summary: string;
      analysis: string;
      evidences: MeegoProposalEvidence[];
      suggestedComment: string;
      editedComment: string;
      status: MeegoProposalStatus;
      cardMessageId: string;
      publishedCommentId: string;
      publishedAt: string | null;
      notifiedAt: string | null;
      engineUsed: string;
      durationMs: number;
      errorMessage: string;
    }>,
  ): MeegoProposalRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const push = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };

    if (patch.workItemName !== undefined) push("work_item_name", patch.workItemName);
    if (patch.workItemStatus !== undefined) push("work_item_status", patch.workItemStatus);
    if (patch.workItemUrl !== undefined) push("work_item_url", patch.workItemUrl);
    if (patch.relation !== undefined) push("relation", patch.relation);
    if (patch.nodeNames !== undefined) push("node_names", JSON.stringify(patch.nodeNames));
    if (patch.priority !== undefined) push("priority", patch.priority);
    if (patch.sourceFingerprint !== undefined) push("source_fingerprint", patch.sourceFingerprint);
    if (patch.confidence !== undefined) push("confidence", patch.confidence);
    if (patch.hasClearConclusion !== undefined) {
      push("has_clear_conclusion", patch.hasClearConclusion ? 1 : 0);
    }
    if (patch.riskFlags !== undefined) push("risk_flags", JSON.stringify(patch.riskFlags));
    if (patch.summary !== undefined) push("summary", patch.summary);
    if (patch.analysis !== undefined) push("analysis", patch.analysis);
    if (patch.evidences !== undefined) push("evidences", JSON.stringify(patch.evidences));
    if (patch.suggestedComment !== undefined) push("suggested_comment", patch.suggestedComment);
    if (patch.editedComment !== undefined) push("edited_comment", patch.editedComment);
    if (patch.status !== undefined) push("status", patch.status);
    if (patch.cardMessageId !== undefined) push("card_message_id", patch.cardMessageId);
    if (patch.publishedCommentId !== undefined) {
      push("published_comment_id", patch.publishedCommentId);
    }
    if (patch.publishedAt !== undefined) push("published_at", patch.publishedAt);
    if (patch.notifiedAt !== undefined) push("notified_at", patch.notifiedAt);
    if (patch.engineUsed !== undefined) push("engine_used", patch.engineUsed);
    if (patch.durationMs !== undefined) {
      push("duration_ms", Math.max(0, Math.floor(patch.durationMs)));
    }
    if (patch.errorMessage !== undefined) push("error_message", patch.errorMessage);

    if (sets.length === 0) return this.getMeegoProposalById(id);

    push("updated_at", new Date().toISOString());
    params.push(id);
    this.db.prepare(`UPDATE meego_proposals SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return this.getMeegoProposalById(id);
  }

  claimMeegoProposalForPublish(id: number): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `
        UPDATE meego_proposals
        SET status = 'publishing', error_message = '', updated_at = ?
        WHERE id = ? AND status IN ('pending', 'failed')
        `,
      )
      .run(now, id);
    return Number(res.changes ?? 0) > 0;
  }

  getMeegoProposalCounts(): MeegoProposalCounts {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) as cnt FROM meego_proposals GROUP BY status")
      .all() as Array<{ status?: string; cnt?: number }>;
    const counts: MeegoProposalCounts = {
      total: 0,
      pending: 0,
      published: 0,
      dismissed: 0,
      skipped: 0,
      failed: 0,
    };
    for (const r of rows) {
      const c = Number(r.cnt ?? 0);
      counts.total += c;
      if (r.status === "pending" || r.status === "publishing") counts.pending += c;
      else if (r.status === "published") counts.published += c;
      else if (r.status === "dismissed") counts.dismissed += c;
      else if (r.status === "skipped") counts.skipped += c;
      else if (r.status === "failed") counts.failed += c;
    }
    return counts;
  }

  countMeegoProposalsSince(sinceIso: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM meego_proposals WHERE created_at >= ?")
      .get(sinceIso) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  deleteMeegoProposal(id: number): boolean {
    const res = this.db.prepare("DELETE FROM meego_proposals WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  clearMeegoProposals(opts: { status?: string } = {}): number {
    if (opts.status && opts.status !== "all") {
      const res = this.db.prepare("DELETE FROM meego_proposals WHERE status = ?").run(opts.status);
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare("DELETE FROM meego_proposals").run();
    return Number(res.changes ?? 0);
  }

  pruneOldMeegoProposals(opts: { maxRows?: number; retentionDays?: number } = {}): number {
    const maxRows = Math.max(50, Math.floor(opts.maxRows ?? 500));
    const retentionDays = Math.max(1, Math.floor(opts.retentionDays ?? 60));
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const terminalFilter = "status IN ('published', 'dismissed', 'skipped', 'failed')";

    return this.transaction(() => {
      let deleted = 0;
      const ageRes = this.db
        .prepare(`DELETE FROM meego_proposals WHERE ${terminalFilter} AND updated_at < ?`)
        .run(cutoffIso);
      deleted += Number(ageRes.changes ?? 0);

      const threshold = this.db
        .prepare(
          `SELECT id FROM meego_proposals WHERE ${terminalFilter} ORDER BY id DESC LIMIT 1 OFFSET ?`,
        )
        .get(maxRows - 1) as { id?: number } | undefined;
      if (threshold?.id !== undefined) {
        const capRes = this.db
          .prepare(`DELETE FROM meego_proposals WHERE ${terminalFilter} AND id < ?`)
          .run(Number(threshold.id));
        deleted += Number(capRes.changes ?? 0);
      }
      return deleted;
    });
  }
}
