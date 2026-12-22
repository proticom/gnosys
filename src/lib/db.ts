import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, embeddingMatchSql, EmbeddingModelIdSchema, MINILM_MODEL, type EmbeddingCoverage, type EmbeddingModelId } from "./embeddingModels.js";
import type { SQLInputValue } from "node:sqlite";
import { sqliteErrorCode } from "./sqliteError.js";
import { prepare } from "./sqliteStatement.js";
import { requireFts5, SQLITE_REQUIREMENT } from "./sqliteAvailability.js";
import { sqliteValue } from "./sqliteValue.js";
import { transaction, type SyncTransactionResult } from "./sqliteTransaction.js";
/**
 * Gnosys DB — Agent-native SQLite core.
 *
 * v2.0: Single gnosys.db per project (.gnosys/gnosys.db)
 * v3.0: Central gnosys.db at ~/.gnosys/gnosys.db with project_id + scope columns
 *
 * 5 tables: memories, memories_fts, relationships, summaries, audit_log.
 * + projects table (v3.0) for project identity registry.
 */

// Dynamic import keeps database features unavailable on unsupported Node versions.
let Database: typeof import("node:sqlite").DatabaseSync | null = null;
try {
  Database = (await import("node:sqlite")).DatabaseSync;
} catch {
  // node:sqlite unavailable; requires Node ^22.16.0 || >=24.0.0 — db features disabled
}

import path from "path";
import fs from "fs";
import { enableWAL } from "./lock.js";
import { getGnosysHome as getGnosysHomeImpl, getCentralDbPath as getCentralDbPathImpl } from "./paths.js";
import { readMachineConfig } from "./machineConfig.js";
import { logError } from "./log.js";
import { assertMemoryDeletionAllowed } from "./memoryDeleteGuard.js";
import { ftsTerms, ftsAndQuery, ftsOrQuery } from "./ftsQuery.js";
import { ulid } from "ulidx";
import { rankReplacements, type SearchMemoryMetadata } from "./searchStatus.js";

// ─── Types ──────────────────────────────────────────────────────────────

interface FtsResult extends SearchMemoryMetadata {
  id: string;
  title: string;
  rank: number;
  project_id: string | null;
}

interface FtsSearchResult extends FtsResult { snippet: string }
interface FtsDiscoverResult extends FtsResult { relevance: string }

export interface DbMemory {
  id: string;
  title: string;
  category: string;
  content: string;
  summary: string | null;
  tags: string;               // JSON array as text
  relevance: string;
  author: string;
  authority: string;
  confidence: number;
  reinforcement_count: number;
  content_hash: string;
  status: string;
  tier: string;               // "active" | "archive"
  supersedes: string | null;
  superseded_by: string | null;
  last_reinforced: string | null;
  created: string;
  modified: string;
  embedding: Buffer | null;
  source_path: string | null;
  // v5.0: Multimodal source tracking
  source_file: string | null;       // Original file name (e.g., "report.pdf")
  source_page: string | null;       // Page/slide number within source
  source_timerange: string | null;  // Timestamp range for audio/video (e.g., "00:01:30-00:02:45")
  // v5.12: Inline binary attachment carried in the memory row itself, so it
  // travels over the same row-copy sync rail as `embedding` (works single-machine,
  // multi-machine push/pull, and a future dockerized MCP without a shared volume).
  attachment_data: Buffer | null;    // Raw file bytes (small assets: logos, diagrams, screenshots)
  attachment_mime: string | null;    // MIME type, e.g. "image/svg+xml"
  attachment_name: string | null;    // Original filename, e.g. "prospero-logo.svg"
  // v3.0: Centralized Brain
  project_id: string | null;  // UUID from gnosys.json — NULL for user/global
  scope: string;              // "project" | "user" | "global"
}

/** v3.0: Project identity stored in central DB */
export interface DbProject {
  id: string;                  // UUID v4
  name: string;                // Human-readable project name
  working_directory: string;   // v5.11: machine-local display cache only — NOT identity. May be stale/empty on other machines. Resolve via root_id+rel_path or project_locations.
  // v5.11: machine-portable location. A project's path is reconstructed per
  // machine as join(machine.roots[root_id], rel_path); these are machine-
  // INDEPENDENT and safe to share across machines.
  root_id?: string | null;     // Named root from machine.json (null = outlier, see project_locations)
  rel_path?: string | null;    // Path relative to that root (e.g. "gnosys-ai/gnosys-public")
  user: string;                // Username
  agent_rules_target: string | null; // Path to generated rules file
  obsidian_vault: string | null;     // Obsidian export path
  created: string;
  modified: string;
}

/**
 * v5.11: Per-machine project location override. One row per (project, machine)
 * for projects that live OUTSIDE any named root (so root_id/rel_path can't
 * resolve them). The composite primary key means each machine owns its own
 * row — machines never clobber each other's path.
 */
export interface DbProjectLocation {
  project_id: string;
  machine_id: string;
  abs_path: string;
  modified: string;
}

export type MemoryScope = "project" | "user" | "global";

/** Validate a stored scope string (DbMemory.scope is typed as string). */
export function parseMemoryScope(value: string): MemoryScope {
  if (value === "project" || value === "user" || value === "global") return value;
  throw new Error(`Invalid memory scope: ${value}`);
}

/**
 * Restricts a read to one registered project's memories plus the shared user
 * and global tiers.
 */
export interface ProjectVisibility {
  projectId: string;
}

/** Row-level form of {@link visibilitySql}, for rows that never touch SQL. */
export function isVisibleInProject(
  row: { scope: string | null; project_id: string | null },
  visibility: ProjectVisibility | undefined,
): boolean {
  if (!visibility) return true;
  if (row.scope === "user" || row.scope === "global") return true;
  return row.project_id === visibility.projectId;
}

/** SQL form of {@link isVisibleInProject}; `alias` is the memories table alias. */
function visibilitySql(
  visibility: ProjectVisibility | undefined,
  alias: string,
): { clause: string; params: string[] } {
  if (!visibility) return { clause: "", params: [] };
  return {
    clause: ` AND (${alias}scope IN ('user','global') OR ${alias}project_id = ?)`,
    params: [visibility.projectId],
  };
}

export interface DbRelationship {
  source_id: string;
  target_id: string;
  rel_type: string;
  label: string | null;
  confidence: number;
  created: string;
}

export interface DbSummary {
  id: string;
  scope: string;
  scope_key: string;
  content: string;
  source_ids: string;         // JSON array
  created: string;
  modified: string;
}

export interface DbAuditEntry {
  id: number;
  timestamp: string;
  operation: string;
  memory_id: string | null;
  details: string | null;     // JSON
  duration_ms: number | null;
  trace_id: string | null;
}

export interface MigrationStats {
  memoriesMigrated: number;
  archiveMigrated: number;
  relationshipsCreated: number;
  ftsBuild: boolean;
}

const SCHEMA_VERSION = 7;
const EMBEDDING_REBUILD_PREFIX = "embedding-rebuild:";

const FTS_SOURCE_COLUMNS = ["id", "title", "category", "tags", "relevance", "content", "summary"] as const;

const MEMORIES_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  id,
  title,
  category,
  tags,
  relevance,
  content,
  summary,
  tokenize='porter unicode61'
);
`;

const CHUNK_VECTORS_SQL = `
CREATE TABLE IF NOT EXISTS memory_chunk_vectors (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK(chunk_index >= 0),
  vector BLOB NOT NULL,
  model_id TEXT NOT NULL,
  dtype TEXT,
  dims INTEGER NOT NULL CHECK(typeof(dims) = 'integer' AND dims > 0 AND length(vector) = dims * 4),
  PRIMARY KEY(memory_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_chunk_vectors_model ON memory_chunk_vectors(model_id);
CREATE TRIGGER IF NOT EXISTS memories_chunk_invalidate
AFTER UPDATE OF title, relevance, tags, content ON memories
WHEN OLD.title IS NOT NEW.title OR OLD.relevance IS NOT NEW.relevance
  OR OLD.tags IS NOT NEW.tags OR OLD.content IS NOT NEW.content
BEGIN
  DELETE FROM memory_chunk_vectors WHERE memory_id = NEW.id;
  UPDATE memories SET embedding = NULL WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS memories_vector_invalidate
AFTER UPDATE OF embedding ON memories WHEN OLD.embedding IS NOT NEW.embedding
BEGIN
  DELETE FROM memory_chunk_vectors WHERE memory_id = NEW.id;
END;
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id                  TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  category            TEXT NOT NULL,
  content             TEXT NOT NULL,
  summary             TEXT,
  tags                TEXT DEFAULT '',
  relevance           TEXT DEFAULT '',
  author              TEXT NOT NULL DEFAULT 'ai',
  authority           TEXT NOT NULL DEFAULT 'imported',
  confidence          REAL DEFAULT 0.8,
  reinforcement_count INTEGER DEFAULT 0,
  content_hash        TEXT NOT NULL,
  status              TEXT DEFAULT 'active',
  tier                TEXT DEFAULT 'active',
  supersedes          TEXT,
  superseded_by       TEXT,
  last_reinforced     TEXT,
  created             TEXT NOT NULL,
  modified            TEXT NOT NULL,
  embedding           BLOB,
  source_path         TEXT,
  source_file         TEXT,
  source_page         TEXT,
  source_timerange    TEXT,
  attachment_data     BLOB,
  attachment_mime     TEXT,
  attachment_name     TEXT,
  project_id          TEXT,
  scope               TEXT DEFAULT 'project' CHECK(scope IN ('project','user','global'))
);

${CHUNK_VECTORS_SQL}

CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE INDEX IF NOT EXISTS idx_memories_tier ON memories(tier);
CREATE INDEX IF NOT EXISTS idx_memories_confidence ON memories(confidence);
CREATE INDEX IF NOT EXISTS idx_memories_last_reinforced ON memories(last_reinforced);
CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(content_hash);
CREATE INDEX IF NOT EXISTS idx_memories_project_id ON memories(project_id);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
CREATE INDEX IF NOT EXISTS idx_memories_modified ON memories(modified);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created);

${MEMORIES_FTS_SQL}

CREATE TABLE IF NOT EXISTS relationships (
  source_id   TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  rel_type    TEXT NOT NULL DEFAULT 'references',
  label       TEXT,
  confidence  REAL DEFAULT 1.0,
  created     TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id, rel_type)
);

CREATE INDEX IF NOT EXISTS idx_rel_source ON relationships(source_id);
CREATE INDEX IF NOT EXISTS idx_rel_target ON relationships(target_id);
CREATE INDEX IF NOT EXISTS idx_rel_type ON relationships(rel_type);

CREATE TABLE IF NOT EXISTS summaries (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  scope_key   TEXT NOT NULL,
  content     TEXT NOT NULL,
  source_ids  TEXT NOT NULL,
  created     TEXT NOT NULL,
  modified    TEXT NOT NULL,
  UNIQUE(scope, scope_key)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp   TEXT NOT NULL,
  operation   TEXT NOT NULL,
  memory_id   TEXT,
  details     TEXT,
  duration_ms INTEGER,
  trace_id    TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_operation ON audit_log(operation);
CREATE INDEX IF NOT EXISTS idx_audit_trace ON audit_log(trace_id);

-- v5.11: working_directory is a machine-local display cache (not UNIQUE, not
-- identity). Portable identity is id (UUID); portable location is root_id +
-- rel_path resolved against this machine's roots (see machineConfig.ts).
CREATE TABLE IF NOT EXISTS projects (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  working_directory   TEXT NOT NULL DEFAULT '',
  root_id             TEXT,
  rel_path            TEXT,
  user                TEXT NOT NULL,
  agent_rules_target  TEXT,
  obsidian_vault      TEXT,
  created             TEXT NOT NULL,
  modified            TEXT NOT NULL
);

-- v5.11: per-machine path override for projects outside any named root.
CREATE TABLE IF NOT EXISTS project_locations (
  project_id  TEXT NOT NULL,
  machine_id  TEXT NOT NULL,
  abs_path    TEXT NOT NULL,
  modified    TEXT NOT NULL,
  PRIMARY KEY (project_id, machine_id)
);

CREATE TABLE IF NOT EXISTS gnosys_meta (
  key                 TEXT PRIMARY KEY,
  value               TEXT NOT NULL,
  updated             TEXT NOT NULL
);

-- v5.3.0: remote sync support

CREATE TABLE IF NOT EXISTS pending_sync (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id   TEXT NOT NULL,
  operation   TEXT NOT NULL,
  timestamp   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending'
);

CREATE INDEX IF NOT EXISTS idx_pending_sync_status ON pending_sync(status);
CREATE INDEX IF NOT EXISTS idx_pending_sync_memory ON pending_sync(memory_id);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  memory_id        TEXT PRIMARY KEY,
  detected_at      TEXT NOT NULL,
  local_modified   TEXT NOT NULL,
  remote_modified  TEXT NOT NULL,
  local_snapshot   TEXT,
  remote_snapshot  TEXT,
  status           TEXT NOT NULL DEFAULT 'unresolved'
);

CREATE INDEX IF NOT EXISTS idx_sync_conflicts_status ON sync_conflicts(status);

-- v13 multi-machine sync (master DB)

CREATE TABLE IF NOT EXISTS sync_staging_ledger (
  staging_key       TEXT PRIMARY KEY,
  machine_id        TEXT NOT NULL,
  memory_ulid       TEXT,
  first_seen_at     TEXT NOT NULL,
  ingest_epoch      INTEGER,
  status            TEXT NOT NULL DEFAULT 'pending'
);

CREATE INDEX IF NOT EXISTS idx_sync_staging_status ON sync_staging_ledger(status);
CREATE INDEX IF NOT EXISTS idx_sync_staging_first_seen ON sync_staging_ledger(first_seen_at);

CREATE TABLE IF NOT EXISTS sync_processed_ulids (
  ulid              TEXT PRIMARY KEY,
  ingested_at       TEXT NOT NULL,
  ingest_epoch      INTEGER
);

CREATE TABLE IF NOT EXISTS sync_pending_adds (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  category          TEXT NOT NULL,
  content           TEXT NOT NULL,
  tags              TEXT DEFAULT '',
  project_id        TEXT,
  scope             TEXT DEFAULT 'project',
  created           TEXT NOT NULL,
  cleared_at        TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_pending_adds_cleared ON sync_pending_adds(cleared_at);

CREATE TABLE IF NOT EXISTS sync_snapshot_manifest (
  singleton_id      INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  epoch             INTEGER NOT NULL,
  seq               INTEGER NOT NULL,
  snapshot_path     TEXT NOT NULL,
  published_at      TEXT NOT NULL,
  checksum          TEXT,
  size_bytes        INTEGER,
  heartbeat_at      TEXT
);
`;

const FTS_REPAIR_META_KEY = "memories_fts_unique_id_v1";

// REPLACE may skip DELETE triggers, so INSERT must replace the FTS row itself.
const FTS_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
  DELETE FROM memories_fts WHERE id = new.id;
  INSERT INTO memories_fts(id, title, category, tags, relevance, content, summary)
  VALUES (new.id, new.title, new.category, new.tags, new.relevance, new.content, new.summary);
END;

CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE ON memories BEGIN
  DELETE FROM memories_fts WHERE id = old.id;
  INSERT INTO memories_fts(id, title, category, tags, relevance, content, summary)
  VALUES (new.id, new.title, new.category, new.tags, new.relevance, new.content, new.summary);
END;
`;

// ─── Column whitelists (prevent SQL injection via dynamic keys) ──────────

const MEMORY_COLUMNS = new Set([
  "title", "category", "content", "summary", "tags", "relevance",
  "author", "authority", "confidence", "reinforcement_count", "content_hash",
  "status", "tier", "supersedes", "superseded_by", "last_reinforced",
  "created", "modified", "embedding", "source_path",
  "source_file", "source_page", "source_timerange",
  "attachment_data", "attachment_mime", "attachment_name",
  "project_id", "scope",
]);

const PROJECT_COLUMNS = new Set([
  "name", "working_directory", "root_id", "rel_path", "user",
  "agent_rules_target", "obsidian_vault", "created", "modified",
]);

/**
 * v5.12.x perf: full DbMemory shape with the two BLOB columns projected as
 * NULL. List-style reads (recall, federation, list) never consume embedding
 * or attachment bytes. Measured win on embedding-only rows is modest (~4%
 * plus avoided Buffer churn), but attachments are the real reason: a single
 * ~10MB gnosys_attach blob would otherwise be hydrated on EVERY list call.
 * Blob consumers use getAllEmbeddings/getEmbedding/getMemoryAttachment, and
 * getAllMemories/getMemoriesByProject still return full rows (remote sync
 * and project export push them verbatim).
 */
const LEAN_MEMORY_PROJECTION = [
  "id", ...[...MEMORY_COLUMNS].filter((c) => c !== "embedding" && c !== "attachment_data"),
  "NULL AS embedding", "NULL AS attachment_data",
].join(", ");

// ─── FNV-1a hash (same as embeddings.ts) ────────────────────────────────

function fnv1a(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// ─── GnosysDB Class ─────────────────────────────────────────────────────

export class GnosysDB {
  private db: any = null;
  /** v5.12.x perf: prepared-statement cache, keyed by SQL. Invalidated on
   *  reopen()/close() — statements are bound to their connection handle. */
  private stmtCache = new Map<string, any>();
  private storePath: string;
  private available = false;
  private unavailableReason = SQLITE_REQUIREMENT;
  private dbFilePath: string;

  /**
   * Get the gnosys home directory. Delegates to the canonical helper in
   * paths.ts — kept here for callers that already have a GnosysDB import.
   * See `getGnosysHome()` in `./paths.js` for the full contract.
   */
  static getGnosysHome(): string {
    return getGnosysHomeImpl();
  }

  /** @deprecated Use getGnosysHome() — kept temporarily for backward compat. */
  static getCentralDbDir(): string {
    return getGnosysHomeImpl();
  }

  /**
   * Get the central DB file path. Delegates to paths.ts.
   */
  static getCentralDbPath(): string {
    return getCentralDbPathImpl();
  }

  /**
   * Open the central DB.
   *
   * v5.4.1 (per deci-037): If a remote NAS is configured AND reachable,
   * this returns the REMOTE DB so reads see the latest state and writes
   * go directly to the source of truth. Falls back to local cache when
   * remote is unreachable (e.g. NAS offline, VPN/Tailscale down).
   *
   * For sync operations (push/pull/sync/migrate) and remote configuration,
   * use `openLocal()` instead — those operations need explicit local DB
   * access so they can move data between local and remote.
   *
   * Force local-only mode by setting `GNOSYS_LOCAL_ONLY=1` (used by tests
   * and offline-first workflows).
   */
  static openCentral(): GnosysDB {
    if (process.env.GNOSYS_LOCAL_ONLY === "1") {
      return GnosysDB.openLocal();
    }

    const localDb = GnosysDB.openLocal();

    // Check if remote is configured. If not, we're done — return local.
    // v5.11: the remote connection is machine-local (machine.json), since the
    // NAS mount path / Tailscale URL differs per machine. Prefer it; fall back
    // to the legacy synced gnosys_meta value when machine.json has none.
    let remotePath: string | null = null;
    try {
      const mc = readMachineConfig();
      if (mc?.remote?.enabled && mc.remote.path) {
        remotePath = mc.remote.path;
      } else if (localDb.isAvailable()) {
        remotePath = localDb.getMeta("remote_path");
      }
    } catch {
      // Local DB unusable — return it anyway; caller will surface error
      return localDb;
    }
    if (!remotePath) {
      return localDb;
    }

    // Reachability probe — fast fs.access on the file. ~1ms when mounted,
    // fails fast when not. Avoids hanging on unmounted SMB shares.
    const remoteDbFile = path.join(remotePath, "gnosys.db");
    let remoteReachable = false;
    try {
      fs.accessSync(remoteDbFile, fs.constants.R_OK);
      remoteReachable = true;
    } catch {
      // Remote not reachable
    }

    if (!remoteReachable) {
      // Quiet fallback notice on stderr — visible to humans, doesn't pollute
      // stdout that scripts/agents are piping. Only emitted when remote is
      // CONFIGURED but unreachable (the user expected it to work).
      logError(new Error(`remote unreachable (${remotePath}), using local cache`), {
        module: "db",
        op: "open",
      });
      return localDb;
    }

    // Remote is reachable — open it and return. Close local first since we
    // don't need it during this operation.
    try {
      localDb.close();
    } catch {
      // ignore
    }
    return new GnosysDB(remotePath);
  }

  /**
   * Open the local central DB explicitly (no remote routing). Used by sync
   * operations, remote configuration, and offline-first commands.
   */
  static openLocal(): GnosysDB {
    const dir = GnosysDB.getGnosysHome();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best-effort (Windows / network FS)
    }
    return new GnosysDB(dir);
  }

  constructor(storePath: string, opts?: { retries?: number; retryDelayMs?: number }) {
    this.storePath = storePath;
    this.dbFilePath = path.join(storePath, "gnosys.db");

    if (!Database) return;

    const maxRetries = opts?.retries ?? 3;
    const retryDelay = opts?.retryDelayMs ?? 500;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        fs.mkdirSync(storePath, { recursive: true, mode: 0o700 });
        this.db = new Database(this.dbFilePath);
        requireFts5(this.db);
        // Longer busy timeout for network shares (10s)
        enableWAL(this.db, 10000);
        try {
          fs.chmodSync(storePath, 0o700);
          fs.chmodSync(this.dbFilePath, 0o600);
          for (const ext of ["-wal", "-shm"]) {
            const sidecar = this.dbFilePath + ext;
            if (fs.existsSync(sidecar)) {
              fs.chmodSync(sidecar, 0o600);
            }
          }
        } catch {
          // best-effort (Windows / network FS)
        }
        this.db.exec("PRAGMA foreign_keys = ON");
        this.applySchema();
        this.available = true;
        return; // Success
      } catch (error) {
        this.db?.close();
        this.db = null;
        if (error instanceof Error && /lacks FTS5/.test(error.message)) {
          this.unavailableReason = error.message;
          return;
        }
        if (attempt < maxRetries) {
          // Synchronous delay for constructor (network share retry)
          const start = Date.now();
          while (Date.now() - start < retryDelay) { /* spin wait */ }
        }
        // Last attempt fails silently — db stays unavailable
      }
    }
  }

  /**
   * Create a backup of the database file.
   * Returns the backup file path.
   */
  async backup(backupDir?: string): Promise<string> {
    if (!this.available) throw new Error("Database not available");
    const dir = backupDir || this.storePath;
    fs.mkdirSync(dir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const backupPath = path.join(dir, `gnosys-backup-${timestamp}-${ulid()}.db`);
    prepare(this.db, "VACUUM INTO ?").run(backupPath);
    return backupPath;
  }

  /**
   * Detect SQLite corruption-related errors. Useful for distinguishing
   * "the DB file is broken" from transient errors. Returns true for:
   *   - SQLITE_CORRUPT (database disk image is malformed)
   *   - SQLITE_NOTADB (file is not a database)
   *   - "out of memory" during page read (often caused by truncated WAL)
   */
  static isCorruptionError(err: unknown): boolean {
    if (!err) return false;
    const msg = err instanceof Error ? err.message : String(err);
    const code = sqliteErrorCode(err);
    return (
      code === "SQLITE_CORRUPT" ||
      code === "SQLITE_NOTADB" ||
      /database disk image is malformed/i.test(msg) ||
      /file is not a database/i.test(msg)
    );
  }

  /**
   * Render user-facing recovery instructions for DB corruption.
   * Used by both CLI error paths and MCP error responses.
   */
  static corruptionRecoveryInstructions(): string {
    return [
      "Database disk image is malformed.",
      "",
      "Quick recovery:",
      "  1. Close any running gnosys processes (mcp servers, agents).",
      "  2. Force a WAL checkpoint:",
      "       sqlite3 ~/.gnosys/gnosys.db 'PRAGMA wal_checkpoint(TRUNCATE);'",
      "  3. If the error persists, attempt SQLite recovery:",
      "       cp ~/.gnosys/gnosys.db ~/.gnosys/gnosys.db.backup",
      "       sqlite3 ~/.gnosys/gnosys.db '.recover' | sqlite3 ~/.gnosys/gnosys-repaired.db",
      "       mv ~/.gnosys/gnosys.db ~/.gnosys/gnosys.db.broken",
      "       mv ~/.gnosys/gnosys-repaired.db ~/.gnosys/gnosys.db",
      "  4. If you have a healthy remote (NAS) sync, you can also restore from there:",
      "       rm ~/.gnosys/gnosys.db",
      "       gnosys remote pull",
    ].join("\n");
  }

  /**
   * Close the current connection and reopen. Used to recover from stale
   * file handles after a WAL checkpoint or remount.
   */
  reopen(): void {
    this.stmtCache.clear();
    try {
      this.db?.close();
    } catch {
      // ignore — was already in a bad state
    }
    this.db = null;
    this.available = false;
    if (!Database) return;
    try {
      this.db = new Database(this.dbFilePath);
      requireFts5(this.db);
      // Longer busy timeout for network shares (10s)
      enableWAL(this.db, 10000);
      this.db.exec("PRAGMA foreign_keys = ON");
      this.applySchema();
      this.available = true;
    } catch (error) {
      if (error instanceof Error && /lacks FTS5/.test(error.message)) this.unavailableReason = error.message;
      this.db?.close();
      this.db = null;
    }
  }

  /**
   * Execute a DB operation with automatic recovery from stale-handle errors.
   *
   * SQLITE_CORRUPT ("database disk image is malformed") can happen when a
   * long-lived handle (e.g. an MCP server process) sees stale pages after
   * concurrent writes from another process (`gnosys setup`, sync layer, etc.)
   * truncated the WAL or rolled the schema. The DB file itself is fine —
   * just our cached page view is out of date.
   *
   * Strategy: catch the error, close + reopen the handle, retry once. If it
   * still fails after reopen, rethrow — that's a real corruption case.
   *
   * Used internally by write methods that the MCP server calls long-term.
   * Read methods are also wrapped because reads against stale pages can
   * surface the same error.
   */
  /**
   * Prepare-with-cache for fixed-SQL hot paths. Dynamic SQL (e.g. the
   * field-built UPDATE in updateMemory) must keep using db.prepare directly
   * so the cache stays bounded. Cache is invalidated on reopen()/close().
   */
  private prep(sql: string): any {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = prepare(this.db, sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  private withRecovery<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      // v5.12.1: use the shared corruption detector — it also matches
      // SQLITE_NOTADB ("file is not a database"), which surfaces on network
      // shares when a sync layer swaps the file under a live handle.
      if (!GnosysDB.isCorruptionError(err)) throw err;

      // One-shot recovery: reopen and retry. If the reopen itself fails or
      // the retry surfaces the same error, that's a real corruption case —
      // surface it loudly.
      this.reopen();
      if (!this.available) {
        throw new Error(
          "Gnosys DB unrecoverable after reopen. The underlying file may be corrupted. " +
          "Run 'gnosys doctor' for diagnostics; restore from a backup if needed.",
        );
      }
      return fn();
    }
  }

  /**
   * Restore from a backup file. Replacing the live DB deletes every memory
   * not in the backup, so it passes the memory-deletion guard and always
   * snapshots the current DB first; the snapshot path lands in
   * `out.preRestoreBackup`.
   */
  static restore(
    backupPath: string,
    targetDir?: string,
    out?: { preRestoreBackup?: string },
  ): GnosysDB {
    const dir = targetDir || GnosysDB.getGnosysHome();
    const targetPath = path.join(dir, "gnosys.db");
    const source = path.resolve(backupPath);

    if (!fs.existsSync(source)) {
      throw new Error(`Backup file not found: ${backupPath}`);
    }
    if (source === path.resolve(targetPath)) {
      throw new Error("Cannot restore the live database over itself.");
    }

    if (fs.existsSync(targetPath)) {
      assertMemoryDeletionAllowed(source);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const snapshot = path.join(dir, `gnosys-pre-restore-${stamp}.db`);
      GnosysDB.snapshotFile(dir, targetPath, snapshot);
      if (out) out.preRestoreBackup = snapshot;
    }

    fs.copyFileSync(source, targetPath);
    return new GnosysDB(dir);
  }

  /**
   * Consistent copy via VACUUM INTO. A corrupt DB (the usual reason to
   * restore) cannot be opened, so fall back to copying the raw files.
   */
  private static snapshotFile(dir: string, dbPath: string, dest: string): void {
    let current: GnosysDB | null = null;
    try {
      current = new GnosysDB(dir, { retries: 0 });
      if (current.isAvailable()) {
        prepare(current.db, "VACUUM INTO ?").run(dest);
        return;
      }
    } catch {
      // Fall through to the raw copy.
    } finally {
      current?.close();
    }
    fs.copyFileSync(dbPath, dest);
    for (const suffix of ["-wal", "-shm"]) {
      if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, dest + suffix);
    }
  }

  private applySchema(): void {
    const currentVersion = (prepare(this.db, "PRAGMA user_version").get() as { user_version: number }).user_version;

    // Legacy DBs (user_version >= 1) must migrate before the full current
    // schema is applied — SCHEMA_SQL creates indexes on columns (project_id,
    // scope, …) that do not exist on v1/v2 databases yet.
    if (currentVersion > 0 && currentVersion < SCHEMA_VERSION) {
      this.migrateSchema(currentVersion);
    }

    // Apply main schema
    this.db.exec(SCHEMA_SQL);

    this.db.exec(FTS_TRIGGERS_SQL);

    // Fresh DBs (user_version 0) get the full schema first, then migrate
    // to stamp user_version and apply any incremental steps idempotently.
    const versionAfterSchema = (prepare(this.db, "PRAGMA user_version").get() as { user_version: number }).user_version;
    if (versionAfterSchema < SCHEMA_VERSION) {
      this.migrateSchema(versionAfterSchema);
    }
    this.healFtsIndex();
  }

  private healFtsIndex(): void {
    const memoryCols = new Set(
      (prepare(this.db, "PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!FTS_SOURCE_COLUMNS.every((c) => memoryCols.has(c))) return;

    const repaired = prepare(this.db, "SELECT 1 FROM gnosys_meta WHERE key = ?");
    if (repaired.get(FTS_REPAIR_META_KEY)) return;

    transaction(this.db, () => {
      if (repaired.get(FTS_REPAIR_META_KEY)) return;
      this.db.exec(`
        DROP TRIGGER IF EXISTS memories_fts_ai;
        DROP TRIGGER IF EXISTS memories_fts_ad;
        DROP TRIGGER IF EXISTS memories_fts_au;
      `);
      this.db.exec(FTS_TRIGGERS_SQL);
      this.db.exec(`
        DELETE FROM memories_fts;
        INSERT INTO memories_fts(id, title, category, tags, relevance, content, summary)
        SELECT id, title, category, tags, relevance, content, summary FROM memories;
      `);
      prepare(this.db, "INSERT INTO gnosys_meta (key, value, updated) VALUES (?, ?, ?)")
        .run(FTS_REPAIR_META_KEY, "1", new Date().toISOString());
    }, "immediate");
  }

  /**
   * Incremental schema migration.
   * Each version bump adds columns/tables without dropping existing data.
   */
  private migrateSchema(fromVersion: number): void {
    if (fromVersion < 2) {
      // v1 → v2: Add project_id and scope columns to memories
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN project_id TEXT");
      } catch {
        // Column already exists — fine
      }
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN scope TEXT DEFAULT 'project'");
      } catch {
        // Column already exists — fine
      }

      // Create indexes for new columns
      try {
        this.db.exec("CREATE INDEX IF NOT EXISTS idx_memories_project_id ON memories(project_id)");
        this.db.exec("CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope)");
      } catch {
        // Indexes may already exist
      }

      // Create projects table
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS projects (
            id                  TEXT PRIMARY KEY,
            name                TEXT NOT NULL,
            working_directory   TEXT NOT NULL UNIQUE,
            user                TEXT NOT NULL,
            agent_rules_target  TEXT,
            obsidian_vault      TEXT,
            created             TEXT NOT NULL,
            modified            TEXT NOT NULL
          )
        `);
      } catch {
        // Table may already exist
      }
    }

    if (fromVersion < 3) {
      // v2 → v3: Add multimodal source columns to memories
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN source_file TEXT");
      } catch {
        // Column already exists — fine
      }
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN source_page TEXT");
      } catch {
        // Column already exists — fine
      }
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN source_timerange TEXT");
      } catch {
        // Column already exists — fine
      }
    }

    if (fromVersion < 4) {
      // v3 → v4 (v5.11): machine-portable project paths.
      // Add root_id/rel_path and drop the UNIQUE constraint on
      // working_directory (which forced a single path per project across all
      // machines). SQLite can't drop a constraint in place, so rebuild the
      // table — but only if the new shape isn't already present (a fresh DB
      // gets it straight from SCHEMA_SQL above).
      const cols = prepare(this.db, "PRAGMA table_info(projects)").all() as Array<{ name: string }>;
      const hasRelPath = cols.some((c) => c.name === "rel_path");
      if (!hasRelPath) {
        transaction(this.db, () => {
          this.db.exec(`
            CREATE TABLE projects_new (
              id                  TEXT PRIMARY KEY,
              name                TEXT NOT NULL,
              working_directory   TEXT NOT NULL DEFAULT '',
              root_id             TEXT,
              rel_path            TEXT,
              user                TEXT NOT NULL,
              agent_rules_target  TEXT,
              obsidian_vault      TEXT,
              created             TEXT NOT NULL,
              modified            TEXT NOT NULL
            )
          `);
          this.db.exec(`
            INSERT INTO projects_new
              (id, name, working_directory, user, agent_rules_target, obsidian_vault, created, modified)
            SELECT id, name, working_directory, user, agent_rules_target, obsidian_vault, created, modified
            FROM projects
          `);
          this.db.exec("DROP TABLE projects");
          this.db.exec("ALTER TABLE projects_new RENAME TO projects");
        });
      }
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS project_locations (
            project_id  TEXT NOT NULL,
            machine_id  TEXT NOT NULL,
            abs_path    TEXT NOT NULL,
            modified    TEXT NOT NULL,
            PRIMARY KEY (project_id, machine_id)
          )
        `);
      } catch {
        // Table may already exist
      }
    }

    if (fromVersion < 5) {
      // v4 → v5 (v5.12): inline binary attachments carried in the memory row.
      // Additive columns only — existing rows get NULLs. These ride the same
      // row-copy sync path as `embedding`, so attachments travel machine to
      // machine for free.
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN attachment_data BLOB");
      } catch {
        // Column already exists — fine
      }
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN attachment_mime TEXT");
      } catch {
        // Column already exists — fine
      }
      try {
        this.db.exec("ALTER TABLE memories ADD COLUMN attachment_name TEXT");
      } catch {
        // Column already exists — fine
      }

      // Sync staging / multi-machine ledger tables (from network-mcp work on feat).
      try {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS sync_staging_ledger (
          staging_key       TEXT PRIMARY KEY,
          machine_id        TEXT NOT NULL,
          memory_ulid       TEXT,
          first_seen_at     TEXT NOT NULL,
          ingest_epoch      INTEGER,
          status            TEXT NOT NULL DEFAULT 'pending'
        );
        CREATE INDEX IF NOT EXISTS idx_sync_staging_status ON sync_staging_ledger(status);
        CREATE INDEX IF NOT EXISTS idx_sync_staging_first_seen ON sync_staging_ledger(first_seen_at);

        CREATE TABLE IF NOT EXISTS sync_processed_ulids (
          ulid              TEXT PRIMARY KEY,
          ingested_at       TEXT NOT NULL,
          ingest_epoch      INTEGER
        );

        CREATE TABLE IF NOT EXISTS sync_pending_adds (
          id                TEXT PRIMARY KEY,
          title             TEXT NOT NULL,
          category          TEXT NOT NULL,
          content           TEXT NOT NULL,
          tags              TEXT DEFAULT '',
          project_id        TEXT,
          scope             TEXT DEFAULT 'project',
          created           TEXT NOT NULL,
          cleared_at        TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sync_pending_adds_cleared ON sync_pending_adds(cleared_at);

        CREATE TABLE IF NOT EXISTS sync_snapshot_manifest (
          singleton_id      INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          epoch             INTEGER NOT NULL,
          seq               INTEGER NOT NULL,
          snapshot_path     TEXT NOT NULL,
          published_at      TEXT NOT NULL,
          checksum          TEXT,
          size_bytes        INTEGER,
          heartbeat_at      TEXT
        );
      `);
      } catch {
        // Sync tables/indexes may already exist — fine
      }
    }

    if (fromVersion < 6 && prepare(this.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get()) {
      this.db.exec(CHUNK_VECTORS_SQL);
      this.db.exec(`
        INSERT OR IGNORE INTO memory_chunk_vectors(memory_id, chunk_index, vector, model_id, dims)
        SELECT id, 0, embedding, '${MINILM_MODEL}', length(embedding) / 4
        FROM memories WHERE embedding IS NOT NULL AND length(embedding) > 0 AND length(embedding) % 4 = 0;
      `);
    }

    if (fromVersion < 7 && prepare(this.db, `
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_chunk_vectors'
      AND NOT EXISTS (SELECT 1 FROM pragma_table_info('memory_chunk_vectors') WHERE name = 'dtype')
    `).get()) {
      this.db.exec("ALTER TABLE memory_chunk_vectors ADD COLUMN dtype TEXT");
    }

    const memoryCols = new Set(
      (prepare(this.db, "PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (FTS_SOURCE_COLUMNS.every((c) => memoryCols.has(c))) {
      try {
        this.db.exec(MEMORIES_FTS_SQL);
        this.db.exec(`
          INSERT INTO memories_fts(${FTS_SOURCE_COLUMNS.join(", ")})
          SELECT ${FTS_SOURCE_COLUMNS.join(", ")} FROM memories
          WHERE id NOT IN (SELECT id FROM memories_fts WHERE id IS NOT NULL)
        `);
      } catch (err) {
        logError(err, { op: "migrateSchema.ftsBackfill" });
      }
    }

    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  isAvailable(): boolean {
    return this.available;
  }

  getUnavailableReason(): string {
    return this.unavailableReason;
  }

  getDbPath(): string {
    return this.dbFilePath;
  }

  getStorePath(): string {
    return this.storePath;
  }

  // ─── Memory CRUD ────────────────────────────────────────────────────

  insertMemory(mem: Omit<DbMemory, "embedding" | "source_file" | "source_page" | "source_timerange" | "attachment_data" | "attachment_mime" | "attachment_name"> & { embedding?: Buffer | null; source_file?: string | null; source_page?: string | null; source_timerange?: string | null; attachment_data?: Buffer | null; attachment_mime?: string | null; attachment_name?: string | null }): void {
    return this.withRecovery(() => {
      const stmt = this.prep(`
        INSERT INTO memories
          (id, title, category, content, summary, tags, relevance, author, authority,
           confidence, reinforcement_count, content_hash, status, tier, supersedes,
           superseded_by, last_reinforced, created, modified, embedding, source_path,
           source_file, source_page, source_timerange,
           attachment_data, attachment_mime, attachment_name,
           project_id, scope)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET ${[...MEMORY_COLUMNS].map((column) => column === "embedding"
          ? "embedding = CASE WHEN excluded.embedding IS NULL THEN memories.embedding ELSE excluded.embedding END"
          : `${column} = excluded.${column}`).join(", ")}
      `);

      stmt.run(
        mem.id, mem.title, mem.category, mem.content, mem.summary || null,
        mem.tags, mem.relevance, mem.author, mem.authority,
        mem.confidence, mem.reinforcement_count, mem.content_hash,
        mem.status, mem.tier, mem.supersedes || null,
        mem.superseded_by || null, mem.last_reinforced || null,
        mem.created, mem.modified, mem.embedding || null, mem.source_path || null,
        mem.source_file || null, mem.source_page || null, mem.source_timerange || null,
        mem.attachment_data || null, mem.attachment_mime || null, mem.attachment_name || null,
        mem.project_id || null, mem.scope || "project"
      );
    });
  }

  getMemory(id: string): DbMemory | null {
    return this.withRecovery(() =>
      (this.prep("SELECT * FROM memories WHERE id = ?").get(id) as DbMemory) || null,
    );
  }

  getPredecessorIds(successorId: string): string[] {
    return this.withRecovery(() =>
      (this.prep("SELECT id FROM memories WHERE superseded_by = ? ORDER BY id").all(successorId) as Array<{ id: string }>).map((row) => row.id),
    );
  }

  getActiveMemories(): DbMemory[] {
    // v5.12.x perf: project NULL for the two BLOB columns — see
    // LEAN_MEMORY_PROJECTION for the rationale and measured numbers.
    return this.withRecovery(() =>
      this.prep(`SELECT ${LEAN_MEMORY_PROJECTION} FROM memories WHERE tier = 'active' AND COALESCE(status, 'active') = 'active' AND NULLIF(superseded_by, '') IS NULL`).all() as DbMemory[],
    );
  }

  getAllMemories(): DbMemory[] {
    return this.withRecovery(() => prepare(this.db, "SELECT * FROM memories").all() as DbMemory[]);
  }

  /**
   * Cheap variant: just id + modified, in one shot. Used by remote sync status
   * to compute pending push/pull counts without paying for full row hydration
   * over SMB. Returns rows changed strictly after `sinceIso`.
   */
  getIdsModifiedSince(sinceIso: string): Array<{ id: string; modified: string }> {
    return this.withRecovery(() =>
      prepare(this.db, "SELECT id, modified FROM memories WHERE modified > ? OR created > ?")
        .all(sinceIso, sinceIso) as Array<{ id: string; modified: string }>,
    );
  }

  /**
   * Configure a one-shot SQLite busy_timeout (in milliseconds) on this
   * connection. Default at open time is 10s; for short-deadline operations
   * like `gnosys status --remote` we drop it to ~3s so a held write lock on
   * the NAS fails fast with SQLITE_BUSY instead of hanging the CLI.
   *
   * The caller should restore the prior value with `setBusyTimeout(10000)`
   * once the deadline-bounded operation is done.
   */
  setBusyTimeout(ms: number): void {
    if (!this.db) return;
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(ms))}`);
  }

  getMemoriesByCategory(category: string): DbMemory[] {
    return this.withRecovery(() =>
      this.prep("SELECT * FROM memories WHERE category = ? AND tier = 'active'").all(category) as DbMemory[],
    );
  }

  getRelationshipsForMemoryIds(ids: string[]): DbRelationship[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    return this.withRecovery(() =>
      prepare(this.db, 
          `SELECT * FROM relationships WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})`,
        )
        .all(...ids, ...ids) as DbRelationship[],
    );
  }

  getAuditEntriesByProject(projectId: string): DbAuditEntry[] {
    return this.withRecovery(() =>
      prepare(this.db, 
          "SELECT * FROM audit_log WHERE memory_id IN (SELECT id FROM memories WHERE project_id = ?) ORDER BY id",
        )
        .all(projectId) as DbAuditEntry[],
    );
  }

  updateMemory(id: string, updates: Partial<DbMemory>): void {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];

    for (const [key, value] of Object.entries(updates)) {
      if (key === "id") continue;
      if (!MEMORY_COLUMNS.has(key)) continue;
      fields.push(`${key} = ?`);
      values.push(sqliteValue(value));
    }

    if (fields.length === 0) return;
    values.push(id);

    const sql = `UPDATE memories SET ${fields.join(", ")} WHERE id = ?`;

    return this.withRecovery(() => {
      prepare(this.db, sql).run(...values);
    });
  }

  deleteMemory(id: string): void {
    assertMemoryDeletionAllowed(id);
    return this.withRecovery(() => {
      prepare(this.db, "DELETE FROM memories WHERE id = ?").run(id);
    });
  }

  getMemoryCount(): { active: number; archived: number; total: number } {
    return this.withRecovery(() => {
      const active = (prepare(this.db, "SELECT COUNT(*) as cnt FROM memories WHERE tier = 'active'").get() as { cnt: number }).cnt;
      const archived = (prepare(this.db, "SELECT COUNT(*) as cnt FROM memories WHERE tier = 'archive'").get() as { cnt: number }).cnt;
      return { active, archived, total: active + archived };
    });
  }

  getCategories(): string[] {
    return this.withRecovery(() => {
      const rows = prepare(this.db, "SELECT DISTINCT category FROM memories WHERE tier = 'active' ORDER BY category").all() as { category: string }[];
      return rows.map((r) => r.category);
    });
  }

  // ─── Scoped Queries (v3.0) ──────────────────────────────────────────

  /**
   * Get active memories scoped to a specific project.
   */
  getMemoriesByProject(projectId: string, includeArchived = false): DbMemory[] {
    const sql = includeArchived
      ? "SELECT * FROM memories WHERE project_id = ?"
      : "SELECT * FROM memories WHERE project_id = ? AND tier = 'active' AND COALESCE(status, 'active') = 'active' AND NULLIF(superseded_by, '') IS NULL";
    return this.withRecovery(() => this.prep(sql).all(projectId) as DbMemory[]);
  }

  /**
   * Get memories by scope (project, user, global).
   */
  getMemoriesByScope(scope: MemoryScope): DbMemory[] {
    return this.withRecovery(() =>
      this.prep(
        "SELECT * FROM memories WHERE scope = ? AND tier = 'active' AND COALESCE(status, 'active') = 'active' AND NULLIF(superseded_by, '') IS NULL"
      ).all(scope) as DbMemory[],
    );
  }

  // ─── Project Identity (v3.0) ──────────────────────────────────────

  insertProject(project: DbProject): void {
    return this.withRecovery(() => {
      prepare(this.db, `
        INSERT OR REPLACE INTO projects
          (id, name, working_directory, root_id, rel_path, user, agent_rules_target, obsidian_vault, created, modified)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        project.id, project.name, project.working_directory,
        project.root_id ?? null, project.rel_path ?? null, project.user,
        project.agent_rules_target || null, project.obsidian_vault || null,
        project.created, project.modified,
      );
    });
  }

  // ─── Per-machine project locations (v5.11) ─────────────────────────

  /** This machine's stored absolute path for a project, or null if none. */
  getProjectLocation(projectId: string, machineId: string): DbProjectLocation | null {
    return this.withRecovery(() =>
      (prepare(this.db, "SELECT * FROM project_locations WHERE project_id = ? AND machine_id = ?")
        .get(projectId, machineId) as DbProjectLocation) || null,
    );
  }

  /** All machines' stored locations for a project. */
  getProjectLocations(projectId: string): DbProjectLocation[] {
    return this.withRecovery(() =>
      prepare(this.db, "SELECT * FROM project_locations WHERE project_id = ?")
        .all(projectId) as DbProjectLocation[],
    );
  }

  /** Record/replace this machine's path for a project (composite PK). */
  setProjectLocation(loc: DbProjectLocation): void {
    return this.withRecovery(() => {
      prepare(this.db, `
        INSERT OR REPLACE INTO project_locations (project_id, machine_id, abs_path, modified)
        VALUES (?, ?, ?, ?)
      `).run(loc.project_id, loc.machine_id, loc.abs_path, loc.modified);
    });
  }

  deleteProjectLocation(projectId: string, machineId: string): void {
    return this.withRecovery(() => {
      prepare(this.db, "DELETE FROM project_locations WHERE project_id = ? AND machine_id = ?")
        .run(projectId, machineId);
    });
  }

  getProject(id: string): DbProject | null {
    return this.withRecovery(() =>
      (prepare(this.db, "SELECT * FROM projects WHERE id = ?").get(id) as DbProject) || null,
    );
  }

  getProjectByDirectory(dir: string): DbProject | null {
    return this.withRecovery(() =>
      (prepare(this.db, "SELECT * FROM projects WHERE working_directory = ?").get(dir) as DbProject) || null,
    );
  }

  getAllProjects(): DbProject[] {
    return this.withRecovery(() =>
      prepare(this.db, "SELECT * FROM projects ORDER BY name").all() as DbProject[],
    );
  }

  updateProject(id: string, updates: Partial<DbProject>): void {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(updates)) {
      if (key === "id") continue;
      if (!PROJECT_COLUMNS.has(key)) continue;
      fields.push(`${key} = ?`);
      values.push(sqliteValue(value));
    }
    if (fields.length === 0) return;
    values.push(id);
    this.withRecovery(() => {
      prepare(this.db, `UPDATE projects SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    });
  }

  deleteProject(id: string): void {
    this.withRecovery(() => {
      prepare(this.db, "DELETE FROM projects WHERE id = ?").run(id);
    });
  }

  /** Rows that reference a projectId, for `gnosys project merge` plans. */
  countProjectReferences(projectId: string): { memories: number; pendingAdds: number; locations: number } {
    return this.withRecovery(() => {
      const count = (sql: string): number => (prepare(this.db, sql).get(projectId) as { n: number }).n;
      return {
        memories: count("SELECT COUNT(*) AS n FROM memories WHERE project_id = ?"),
        pendingAdds: count("SELECT COUNT(*) AS n FROM sync_pending_adds WHERE project_id = ?"),
        locations: count("SELECT COUNT(*) AS n FROM project_locations WHERE project_id = ?"),
      };
    });
  }

  /**
   * Move every memory and pending add from one project to another, then
   * drop the source project's row and per-machine locations. One
   * transaction, so a crash leaves either the old or the new state.
   */
  mergeProjectInto(fromId: string, intoId: string): { memories: number; pendingAdds: number } {
    return this.withRecovery(() =>
      transaction(this.db, () => {
        const memories = Number(prepare(this.db, "UPDATE memories SET project_id = ? WHERE project_id = ?").run(intoId, fromId).changes);
        const pendingAdds = Number(prepare(this.db, "UPDATE sync_pending_adds SET project_id = ? WHERE project_id = ?").run(intoId, fromId).changes);
        prepare(this.db, "DELETE FROM project_locations WHERE project_id = ?").run(fromId);
        prepare(this.db, "DELETE FROM projects WHERE id = ?").run(fromId);
        return { memories, pendingAdds };
      }),
    );
  }

  /**
   * Generate the next sequential ID for a category.
   * Format (v5.4.1+): first 4 chars of category + dash + ULID
   * (e.g., "deci-01HZK3MQXYZABCDEFGHJKMNPQR").
   *
   * ULIDs are time-sortable (first 10 chars encode the timestamp), globally
   * unique without coordination, and support concurrent writes from multiple
   * machines and multiple agents on one machine without ID collisions.
   *
   * Existing memories with `prefix-NNN` IDs are unaffected — those IDs remain
   * unchanged. Only new IDs use the ULID format.
   *
   * The `projectId` parameter is accepted for API compatibility but no longer
   * used for ID generation (ULIDs don't need project scoping for uniqueness).
   */
  getNextId(category: string, projectId?: string): string {
    const prefix = category.substring(0, 4);
    return `${prefix}-${ulid()}`;
  }

  // ─── FTS5 Search ────────────────────────────────────────────────────

  searchFts(
    query: string,
    limit: number = 20,
    activeOnly: boolean = false,
    visibility?: ProjectVisibility,
  ): FtsSearchResult[] {
    const candidateLimit = limit * 2;
    const statusFilter = activeOnly ? "AND COALESCE(m.status, 'active') = 'active' AND m.tier = 'active' AND NULLIF(m.superseded_by, '') IS NULL" : "";
    const terms = ftsTerms(query);
    if (terms.length === 0) return [];
    const vis = visibilitySql(visibility, "m.");

    const finish = (results: FtsSearchResult[]) => this.hideForeignReplacements(rankReplacements({
      results, limit, key: (result) => result.id,
      replacement: (result) => {
        if (activeOnly) return null;
        const memory = result.superseded_by ? this.getMemory(result.superseded_by) : null;
        return memory && isVisibleInProject(memory, visibility) ? {
          id: memory.id, title: memory.title, snippet: memory.content.substring(0, 200), rank: result.rank,
          project_id: memory.project_id, status: memory.status, tier: memory.tier,
          modified: memory.modified, superseded_by: memory.superseded_by,
        } : null;
      },
    }), visibility);

    // v5.8.0 (#7): join memories so callers can render project-prefixed IDs.
    return this.withRecovery(() => {
    try {
      const run = (match: string) =>
        this.prep(`
          SELECT m.id AS id, m.title AS title,
                 snippet(memories_fts, 5, '>>>', '<<<', '...', 40) as snippet,
                 fts.rank AS rank,
                 m.project_id AS project_id, m.status, m.tier, m.modified, m.superseded_by
          FROM memories_fts fts
          JOIN memories m ON m.id = fts.id
          WHERE memories_fts MATCH ? ${statusFilter}${vis.clause}
          ORDER BY fts.rank
          LIMIT ?
        `).all(match, ...vis.params, candidateLimit) as FtsSearchResult[];

      // v5.12.3: AND first (precision), OR retry when AND finds nothing —
      // multi-word queries previously required every term to match.
      const results = run(ftsAndQuery(terms));
      if (results.length > 0 || terms.length === 1) return finish(results);
      return finish(run(ftsOrQuery(terms)));
    } catch {
      // FTS5 syntax error — fallback to LIKE
      const pattern = `%${terms.join(" ")}%`;
      return finish(this.prep(`
        SELECT id, title, substr(content, 1, 200) as snippet, 0 as rank, project_id, status, tier, modified, superseded_by
        FROM memories m WHERE (content LIKE ? OR title LIKE ? OR tags LIKE ?) ${statusFilter}${vis.clause}
        LIMIT ?
      `).all(pattern, pattern, pattern, ...vis.params, candidateLimit) as FtsSearchResult[]);
    }
    });
  }

  discoverFts(
    query: string,
    limit: number = 20,
    activeOnly: boolean = false,
    options: {
      excludeSuperseded?: boolean;
      scope?: string;
      projectId?: string | null;
      visibility?: ProjectVisibility;
    } = {},
  ): FtsDiscoverResult[] {
    const candidateLimit = limit * 2;
    const statusFilter = activeOnly
      ? "AND COALESCE(m.status, 'active') = 'active' AND m.tier = 'active' AND NULLIF(m.superseded_by, '') IS NULL"
      : options.excludeSuperseded ? "AND COALESCE(m.status, 'active') <> 'superseded' AND NULLIF(m.superseded_by, '') IS NULL" : "";
    const scopeFilter = options.scope
      ? `AND m.scope = ?${options.scope === "project" ? " AND m.project_id IS ?" : ""}`
      : "";
    const scopeParams = options.scope
      ? options.scope === "project" ? [options.scope, options.projectId ?? null] : [options.scope]
      : [];
    const visibility = options.visibility;
    const terms = ftsTerms(query);
    if (terms.length === 0) return [];
    const vis = visibilitySql(visibility, "m.");

    const finish = (results: FtsDiscoverResult[]) => this.hideForeignReplacements(rankReplacements({
      results, limit, key: (result) => result.id,
      replacement: (result) => {
        if (activeOnly || options.excludeSuperseded) return null;
        const memory = result.superseded_by ? this.getMemory(result.superseded_by) : null;
        return memory && isVisibleInProject(memory, visibility)
          && (!options.scope || (memory.scope === options.scope
            && (options.scope !== "project" || memory.project_id === (options.projectId ?? null)))) ? {
          id: memory.id, title: memory.title, relevance: memory.relevance, rank: result.rank,
          project_id: memory.project_id, status: memory.status, tier: memory.tier,
          modified: memory.modified, superseded_by: memory.superseded_by,
        } : null;
      },
    }), visibility);

    // v5.7.1 (#14): join `memories` so callers can render project-prefixed IDs.
    const select = `
      SELECT m.id AS id, m.title AS title, m.relevance AS relevance, fts.rank AS rank, m.project_id AS project_id, m.status, m.tier, m.modified, m.superseded_by
      FROM memories_fts fts
      JOIN memories m ON m.id = fts.id
      WHERE memories_fts MATCH ? ${statusFilter} ${scopeFilter}${vis.clause}
      ORDER BY ${options.excludeSuperseded ? "(m.tier = 'archive' OR COALESCE(m.status, 'active') = 'archived'), " : ""}fts.rank
      LIMIT ?
    `;

    // Let corruption escape to withRecovery (reopen + retry); plain FTS
    // syntax failures still degrade gracefully to "no results".
    const tryRun = (match: string) => {
      try {
        return this.prep(select).all(match, ...scopeParams, ...vis.params, candidateLimit) as FtsDiscoverResult[];
      } catch (err) {
        if (GnosysDB.isCorruptionError(err)) throw err;
        return [];
      }
    };

    // v5.12.3: precision-to-recall ladder. AND on the metadata columns,
    // AND anywhere, then OR retries — multi-word queries previously
    // required every term to match, so long queries returned nothing.
    // Parens scope the column filter to the whole expression (a bare
    // `{cols} : a b` only filtered the first term).
    const colScoped = (expr: string) => `{relevance title tags} : (${expr})`;
    const andExpr = ftsAndQuery(terms);

    return this.withRecovery(() => {
      let results = tryRun(colScoped(andExpr));
      if (results.length > 0) return finish(results);

      results = tryRun(andExpr);
      if (results.length > 0 || terms.length === 1) return finish(results);

      const orExpr = ftsOrQuery(terms);
      results = tryRun(colScoped(orExpr));
      if (results.length > 0) return finish(results);

      return finish(tryRun(orExpr));
    });
  }

  /**
   * A superseded row whose replacement lies outside `visibility` keeps its
   * superseded status but loses the other project's memory ID.
   */
  hideForeignReplacements<T extends { status?: string | null; superseded_by?: string | null }>(
    rows: T[],
    visibility: ProjectVisibility | undefined,
  ): T[] {
    if (!visibility) return rows;
    return rows.map((row) => {
      if (!row.superseded_by) return row;
      const replacement = this.getMemory(row.superseded_by);
      return replacement && isVisibleInProject(replacement, visibility)
        ? row
        : { ...row, status: "superseded", superseded_by: null };
    });
  }

  // ─── Relationships ──────────────────────────────────────────────────

  insertRelationship(rel: DbRelationship): void {
    this.withRecovery(() => {
      prepare(this.db, `
        INSERT OR IGNORE INTO relationships (source_id, target_id, rel_type, label, confidence, created)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(rel.source_id, rel.target_id, rel.rel_type, rel.label, rel.confidence, rel.created);
    });
  }

  getRelationshipsFrom(id: string): DbRelationship[] {
    return this.withRecovery(() =>
      prepare(this.db, "SELECT * FROM relationships WHERE source_id = ?").all(id) as DbRelationship[],
    );
  }

  getRelationshipsTo(id: string): DbRelationship[] {
    return this.withRecovery(() =>
      prepare(this.db, "SELECT * FROM relationships WHERE target_id = ?").all(id) as DbRelationship[],
    );
  }

  // ─── Summaries ──────────────────────────────────────────────────────

  upsertSummary(summary: DbSummary): void {
    this.withRecovery(() => {
      prepare(this.db, `
        INSERT INTO summaries (id, scope, scope_key, content, source_ids, created, modified)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, scope_key) DO UPDATE SET
          content = excluded.content,
          source_ids = excluded.source_ids,
          modified = excluded.modified
      `).run(summary.id, summary.scope, summary.scope_key, summary.content, summary.source_ids, summary.created, summary.modified);
    });
  }

  getSummary(scope: string, scopeKey: string): DbSummary | null {
    return this.withRecovery(() =>
      (prepare(this.db, "SELECT * FROM summaries WHERE scope = ? AND scope_key = ?").get(scope, scopeKey) as DbSummary) || null,
    );
  }

  getAllSummaries(): DbSummary[] {
    return this.withRecovery(() => prepare(this.db, "SELECT * FROM summaries").all() as DbSummary[]);
  }

  // ─── Audit ──────────────────────────────────────────────────────────

  logAudit(entry: Omit<DbAuditEntry, "id">): void {
    return this.withRecovery(() => {
      prepare(this.db, `
        INSERT INTO audit_log (timestamp, operation, memory_id, details, duration_ms, trace_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(entry.timestamp, entry.operation, entry.memory_id, entry.details, entry.duration_ms, entry.trace_id);
    });
  }

  getAuditLog(memoryId: string, limit: number = 20): DbAuditEntry[] {
    return this.withRecovery(() =>
      prepare(this.db, 
        "SELECT * FROM audit_log WHERE memory_id = ? ORDER BY timestamp DESC LIMIT ?",
      ).all(memoryId, limit) as DbAuditEntry[],
    );
  }

  /**
   * Get audit entries newer than a given timestamp. Used by remote sync to
   * push/pull audit_log incrementally. Returns oldest-first so order is
   * preserved across machines.
   */
  getAuditEntriesAfter(sinceIso: string, limit?: number): DbAuditEntry[] {
    return this.withRecovery(() => {
      const cap = limit ? ` LIMIT ${Math.max(1, Math.floor(limit))}` : "";
      return prepare(this.db, `SELECT * FROM audit_log WHERE timestamp > ? ORDER BY timestamp ASC${cap}`)
        .all(sinceIso) as DbAuditEntry[];
    });
  }

  /**
   * Query audit entries with optional filters. Returns newest first.
   * Used by `gnosys audit` and `gnosys doctor` reports.
   */
  queryAuditLog(opts: { sinceIso?: string; operation?: string; limit?: number } = {}): DbAuditEntry[] {
    return this.withRecovery(() => {
      const conditions: string[] = [];
      const params: Array<string | number> = [];
      if (opts.sinceIso) {
        conditions.push("timestamp >= ?");
        params.push(opts.sinceIso);
      }
      if (opts.operation) {
        conditions.push("operation = ?");
        params.push(opts.operation);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const limit = opts.limit ? ` LIMIT ${Math.max(1, Math.floor(opts.limit))}` : "";
      return prepare(this.db, `SELECT * FROM audit_log ${where} ORDER BY timestamp DESC${limit}`)
        .all(...params) as DbAuditEntry[];
    });
  }

  getMemoriesForEmbedding(
    selection: { kind: "missing" | "all" } | { kind: "pending"; modelId: EmbeddingModelId },
    limit?: number,
  ): Array<{ id: string; title: string; relevance: string | null; tags: string; content: string }> {
    let where = selection.kind === "missing" ? "WHERE embedding IS NULL AND NOT EXISTS (SELECT 1 FROM memory_chunk_vectors WHERE memory_id = memories.id)" : "";
    let params: Array<string | number> = [];
    if (selection.kind === "pending") {
      const match = embeddingMatchSql(selection.modelId);
      where = `WHERE NOT EXISTS (SELECT 1 FROM memory_chunk_vectors WHERE memory_id = memories.id GROUP BY memory_id HAVING MIN(${match.clause})) OR EXISTS (SELECT 1 FROM gnosys_meta WHERE key = ? || memories.id AND value = ?)`;
      params = [...match.params, EMBEDDING_REBUILD_PREFIX, selection.modelId];
    }
    const lim = limit && limit > 0 ? ` LIMIT ${Math.floor(limit)}` : "";
    return this.withRecovery(() =>
      this.prep(
        `SELECT id, title, relevance, tags, content FROM memories ${where} ORDER BY modified DESC${lim}`,
      ).all(...params) as Array<{ id: string; title: string; relevance: string | null; tags: string; content: string }>,
    );
  }

  /**
   * Top active recall candidates. The gnosys://recall
   * resource asks for "the best memories, no query" — rank by how often a
   * memory proved useful (reinforcement), then confidence, then recency.
   */
  getTopRecallMemories(limit: number = 15, visibility?: ProjectVisibility): DbMemory[] {
    const vis = visibilitySql(visibility, "");
    return this.withRecovery(() =>
      this.prep(
        `SELECT ${LEAN_MEMORY_PROJECTION} FROM memories WHERE tier = 'active' AND COALESCE(status, 'active') = 'active' AND NULLIF(superseded_by, '') IS NULL${vis.clause}
         ORDER BY reinforcement_count DESC, confidence DESC, modified DESC LIMIT ?`,
      ).all(...vis.params, limit) as DbMemory[],
    );
  }

  countMemoriesMissingEmbedding(): number {
    return this.withRecovery(() => {
      const row = this.prep("SELECT COUNT(*) as cnt FROM memories WHERE embedding IS NULL AND NOT EXISTS (SELECT 1 FROM memory_chunk_vectors WHERE memory_id = memories.id)").get() as { cnt: number };
      return row.cnt;
    });
  }

  updateEmbedding(id: string, embedding: Buffer): void {
    this.replaceEmbeddingChunks(id, MINILM_MODEL, [embedding]);
  }

  replaceEmbeddingChunks(id: string, modelId: EmbeddingModelId, vectors: Buffer[], source: "inference" | "copy" = "copy", dtype: string | null = null): void {
    if (vectors.length === 0) throw new Error("A memory must have at least one embedding chunk");
    this.transaction(() => {
      prepare(this.db, "UPDATE memories SET embedding = ? WHERE id = ?").run(modelId === MINILM_MODEL ? vectors[0] : null, id);
      prepare(this.db, "DELETE FROM memory_chunk_vectors WHERE memory_id = ?").run(id);
      const insert = prepare(this.db, "INSERT INTO memory_chunk_vectors(memory_id, chunk_index, vector, model_id, dims, dtype) VALUES (?, ?, ?, ?, ?, ?)");
      vectors.forEach((vector, index) => { insert.run(id, index, vector, modelId, vector.byteLength / 4, source === "inference" ? EMBEDDING_MODELS[modelId].dtype : dtype); });
      if (source === "inference") {
        prepare(this.db, "DELETE FROM gnosys_meta WHERE key = ? AND value = ?").run(`${EMBEDDING_REBUILD_PREFIX}${id}`, modelId);
      }
    });
  }

  getEmbeddingChunks(modelId: EmbeddingModelId, activeOnly = false, visibility?: ProjectVisibility): Array<{ id: string; chunk_index: number; vector: Buffer; dims: number }> {
    const vis = visibilitySql(visibility, "m.");
    const match = embeddingMatchSql(modelId, "c.model_id", "c.dtype");
    return this.withRecovery(() => this.prep(`
      SELECT m.id, c.chunk_index, c.vector, c.dims FROM memory_chunk_vectors c
      JOIN memories m ON m.id = c.memory_id WHERE ${match.clause}
      ${activeOnly ? "AND COALESCE(m.status, 'active') = 'active' AND NULLIF(m.superseded_by, '') IS NULL AND m.tier = 'active'" : ""}${vis.clause}
      ORDER BY m.id, c.chunk_index
    `).all(...match.params, ...vis.params) as Array<{ id: string; chunk_index: number; vector: Buffer; dims: number }>);
  }

  getEmbeddingCoverage(modelId: EmbeddingModelId, activeOnly = false, visibility?: ProjectVisibility): EmbeddingCoverage {
    const vis = visibilitySql(visibility, "m.");
    const match = embeddingMatchSql(modelId, "c.model_id", "c.dtype");
    return this.withRecovery(() => this.prep(`
      SELECT COALESCE(SUM(matches), 0) AS matched, COUNT(*) - COALESCE(SUM(matches), 0) AS mismatched
      FROM (
        SELECT (r.key IS NULL AND COALESCE(MIN(${match.clause}), 0)) AS matches
        FROM memories m LEFT JOIN memory_chunk_vectors c ON c.memory_id = m.id
        LEFT JOIN gnosys_meta r ON r.key = ? || m.id AND r.value = ?
        WHERE (m.embedding IS NOT NULL OR c.memory_id IS NOT NULL OR r.key IS NOT NULL)
        ${activeOnly ? "AND COALESCE(m.status, 'active') = 'active' AND NULLIF(m.superseded_by, '') IS NULL AND m.tier = 'active'" : ""}${vis.clause}
        GROUP BY m.id
      )
    `).get(...match.params, EMBEDDING_REBUILD_PREFIX, modelId, ...vis.params) as EmbeddingCoverage);
  }

  beginEmbeddingRebuild(modelId: EmbeddingModelId): void {
    this.transaction(() => {
      prepare(this.db, "DELETE FROM gnosys_meta WHERE key LIKE ?").run(`${EMBEDDING_REBUILD_PREFIX}%`);
      prepare(this.db, "INSERT INTO gnosys_meta(key, value, updated) SELECT ? || id, ?, ? FROM memories")
        .run(EMBEDDING_REBUILD_PREFIX, modelId, new Date().toISOString());
    });
  }

  getMemoryEmbeddingChunks(id: string): { modelId: EmbeddingModelId; dtype: string | null; vectors: Buffer[] } | null {
    const rows = this.withRecovery(() => this.prep(
      "SELECT model_id, dtype, vector FROM memory_chunk_vectors WHERE memory_id = ? ORDER BY chunk_index",
    ).all(id) as Array<{ model_id: string; dtype: string | null; vector: Buffer }>);
    if (rows.length === 0) return null;
    const modelId = EmbeddingModelIdSchema.parse(rows[0].model_id);
    if (rows.some((row) => row.model_id !== modelId)) throw new Error(`Mixed embedding models for memory ${id}`);
    const dtype = rows[0].dtype;
    if (rows.some((row) => row.dtype !== dtype)) throw new Error(`Mixed embedding dtypes for memory ${id}`);
    return { modelId, dtype, vectors: rows.map((row) => row.vector) };
  }

  getEmbedding(id: string): Buffer | null {
    return this.withRecovery(() => {
      const row = prepare(this.db, "SELECT embedding FROM memories WHERE id = ?").get(id) as { embedding: Buffer | null } | undefined;
      return row?.embedding || null;
    });
  }

  getAllEmbeddings(activeOnly: boolean = false, visibility?: ProjectVisibility): Array<{ id: string; embedding: Buffer }> {
    const vis = visibilitySql(visibility, "");
    return this.withRecovery(() =>
      prepare(this.db, `SELECT id, embedding FROM memories WHERE embedding IS NOT NULL${activeOnly ? " AND COALESCE(status, 'active') = 'active' AND NULLIF(superseded_by, '') IS NULL AND tier = 'active'" : ""}${vis.clause}`).all(...vis.params) as Array<{ id: string; embedding: Buffer }>,
    );
  }

  getEmbeddingCount(modelId: EmbeddingModelId = DEFAULT_EMBEDDING_MODEL): number {
    return this.getEmbeddingCoverage(modelId).matched;
  }

  // ─── Transactions ───────────────────────────────────────────────────

  transaction<T>(fn: () => SyncTransactionResult<T>): T {
    if (!this.available) throw new Error(`Database not available (${this.getUnavailableReason()})`);
    return transaction<T>(this.db, fn);
  }

  // ─── Metadata ──────────────────────────────────────────────────────

  getMeta(key: string): string | null {
    if (!this.available) return null;
    try {
      const row = prepare(this.db, "SELECT value FROM gnosys_meta WHERE key = ?").get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } catch {
      return null; // table may not exist in older DBs
    }
  }

  setMeta(key: string, value: string): void {
    if (!this.available) return;
    try {
      prepare(this.db, 
        "INSERT INTO gnosys_meta (key, value, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated"
      ).run(key, value, new Date().toISOString());
    } catch {
      // table may not exist — create it and retry
      try {
        this.db.exec("CREATE TABLE IF NOT EXISTS gnosys_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL)");
        prepare(this.db, 
          "INSERT INTO gnosys_meta (key, value, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated"
        ).run(key, value, new Date().toISOString());
      } catch {
        // give up silently
      }
    }
  }

  /** Remove a meta key. Used by v5.11 migrate to move machine-local values
   * (machine_id, remote_path) out of the synced DB into machine.json. */
  deleteMeta(key: string): void {
    if (!this.available) return;
    try {
      prepare(this.db, "DELETE FROM gnosys_meta WHERE key = ?").run(key);
    } catch {
      // table may not exist — nothing to delete
    }
  }

  // ─── Dream state (v5.4.2) ───────────────────────────────────────────

  /**
   * Get the machine ID designated to run dream cycles. Stored in gnosys_meta
   * under `dream_machine_id`. Returns null if no machine is designated (dream
   * is effectively disabled across the fleet).
   */
  getDreamMachineId(): string | null {
    return this.getMeta("dream_machine_id");
  }

  /** Designate a machine for dream cycles. */
  setDreamMachineId(machineId: string): void {
    this.setMeta("dream_machine_id", machineId);
  }

  /** Clear dream designation. No machine will dream. */
  clearDreamMachineId(): void {
    try {
      prepare(this.db, "DELETE FROM gnosys_meta WHERE key = ?").run("dream_machine_id");
    } catch {
      // ignore
    }
  }

  /**
   * Get the count of consecutive dream provider failures. Reset to 0 after a
   * successful LLM call. Used to drive Layer 4 desktop notifications when
   * the threshold is crossed.
   */
  getDreamConsecutiveFailures(): number {
    const v = this.getMeta("dream_consecutive_failures");
    return v ? parseInt(v, 10) || 0 : 0;
  }

  /** Increment and return the new count. */
  incrementDreamConsecutiveFailures(): number {
    const next = this.getDreamConsecutiveFailures() + 1;
    this.setMeta("dream_consecutive_failures", String(next));
    return next;
  }

  /** Reset to 0 (call after a successful LLM round in a dream cycle). */
  resetDreamConsecutiveFailures(): void {
    this.setMeta("dream_consecutive_failures", "0");
  }

  /**
   * Get the most recent dream runs for `gnosys dream log` and dashboard.
   * Each row corresponds to a `dream_complete` audit entry. Includes the
   * matching `dream_start` timestamp and counts of per-action sub-entries.
   */
  getRecentDreamRuns(limit: number = 20, opts: { failuresOnly?: boolean; sinceIso?: string } = {}): Array<{
    started: string;
    completed: string;
    durationMs: number | null;
    details: Record<string, unknown>;
  }> {
    const conds: string[] = ["operation = 'dream_complete'"];
    const params: SQLInputValue[] = [];
    if (opts.sinceIso) {
      conds.push("timestamp >= ?");
      params.push(opts.sinceIso);
    }
    const where = conds.join(" AND ");
    const rows = prepare(this.db, 
        `SELECT timestamp, details, duration_ms FROM audit_log WHERE ${where} ORDER BY timestamp DESC LIMIT ?`
      )
      .all(...params, limit) as Array<{ timestamp: string; details: string | null; duration_ms: number | null }>;

    const out = rows.map((r) => {
      let parsed: Record<string, unknown> = {};
      try { parsed = r.details ? JSON.parse(r.details) : {}; } catch { /* leave empty */ }
      return {
        started: typeof parsed.startedAt === "string" ? parsed.startedAt : r.timestamp,
        completed: r.timestamp,
        durationMs: r.duration_ms,
        details: parsed,
      };
    });

    if (opts.failuresOnly) {
      return out.filter((r) => {
        const d = r.details as Record<string, unknown>;
        return Number(d.errors || 0) > 0 || Boolean(d.providerUnreachable);
      });
    }
    return out;
  }

  /** Convenience: most recent successful dream run (had > 0 LLM-driven outputs). */
  getLastSuccessfulDreamRun(): { completed: string; details: Record<string, unknown> } | null {
    const recent = this.getRecentDreamRuns(50);
    for (const r of recent) {
      const d = r.details;
      const summaries = Number(d.summariesGenerated || 0);
      const updated = Number(d.summariesUpdated || 0);
      const decays = Number(d.decayUpdated || 0);
      const rels = Number(d.relationshipsDiscovered || 0);
      if (summaries + updated + decays + rels > 0) {
        return { completed: r.completed, details: d };
      }
    }
    return null;
  }

  // ─── Sync state (v5.3.0) ────────────────────────────────────────────

  /** Queue a memory for remote sync when reconnected */
  enqueuePendingSync(memoryId: string, operation: "add" | "update" | "archive"): void {
    prepare(this.db, 
      "INSERT INTO pending_sync (memory_id, operation, timestamp) VALUES (?, ?, ?)"
    ).run(memoryId, operation, new Date().toISOString());
  }

  getPendingSync(): Array<{ id: number; memory_id: string; operation: string; timestamp: string }> {
    return prepare(this.db, 
      "SELECT id, memory_id, operation, timestamp FROM pending_sync WHERE status = 'pending' ORDER BY timestamp ASC"
    ).all() as Array<{ id: number; memory_id: string; operation: string; timestamp: string }>;
  }

  markPendingSyncComplete(id: number): void {
    prepare(this.db, "UPDATE pending_sync SET status = 'pushed' WHERE id = ?").run(id);
  }

  /** Track a conflict for AI-mediated resolution */
  recordConflict(memoryId: string, localModified: string, remoteModified: string, localSnapshot?: string, remoteSnapshot?: string): void {
    prepare(this.db, `
      INSERT INTO sync_conflicts (memory_id, detected_at, local_modified, remote_modified, local_snapshot, remote_snapshot)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET
        detected_at = excluded.detected_at,
        local_modified = excluded.local_modified,
        remote_modified = excluded.remote_modified,
        local_snapshot = excluded.local_snapshot,
        remote_snapshot = excluded.remote_snapshot,
        status = 'unresolved'
    `).run(memoryId, new Date().toISOString(), localModified, remoteModified, localSnapshot || null, remoteSnapshot || null);
  }

  getUnresolvedConflicts(): Array<{ memory_id: string; detected_at: string; local_modified: string; remote_modified: string; local_snapshot: string | null; remote_snapshot: string | null }> {
    return prepare(this.db, 
      "SELECT memory_id, detected_at, local_modified, remote_modified, local_snapshot, remote_snapshot FROM sync_conflicts WHERE status = 'unresolved' ORDER BY detected_at DESC"
    ).all() as Array<{ memory_id: string; detected_at: string; local_modified: string; remote_modified: string; local_snapshot: string | null; remote_snapshot: string | null }>;
  }

  resolveConflict(memoryId: string): void {
    prepare(this.db, "UPDATE sync_conflicts SET status = 'resolved' WHERE memory_id = ?").run(memoryId);
  }

  // ─── v13 multi-machine sync (master + client local overlay) ───────────

  recordStagingLedgerEntry(entry: {
    stagingKey: string;
    machineId: string;
    memoryUlid?: string | null;
    firstSeenAt: string;
    ingestEpoch?: number | null;
    status?: string;
  }): void {
    if (entry.status === undefined) {
      prepare(this.db, `
        INSERT INTO sync_staging_ledger (staging_key, machine_id, memory_ulid, first_seen_at, ingest_epoch, status)
        VALUES (?, ?, ?, ?, ?, 'pending')
        ON CONFLICT(staging_key) DO UPDATE SET
          memory_ulid = COALESCE(excluded.memory_ulid, sync_staging_ledger.memory_ulid),
          ingest_epoch = COALESCE(excluded.ingest_epoch, sync_staging_ledger.ingest_epoch)
      `).run(
        entry.stagingKey,
        entry.machineId,
        entry.memoryUlid ?? null,
        entry.firstSeenAt,
        entry.ingestEpoch ?? null,
      );
      return;
    }
    prepare(this.db, `
      INSERT INTO sync_staging_ledger (staging_key, machine_id, memory_ulid, first_seen_at, ingest_epoch, status)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(staging_key) DO UPDATE SET
        memory_ulid = COALESCE(excluded.memory_ulid, sync_staging_ledger.memory_ulid),
        ingest_epoch = COALESCE(excluded.ingest_epoch, sync_staging_ledger.ingest_epoch),
        status = excluded.status
    `).run(
      entry.stagingKey,
      entry.machineId,
      entry.memoryUlid ?? null,
      entry.firstSeenAt,
      entry.ingestEpoch ?? null,
      entry.status,
    );
  }

  isUlidProcessed(ulid: string): boolean {
    const row = prepare(this.db, "SELECT 1 FROM sync_processed_ulids WHERE ulid = ?").get(ulid);
    return Boolean(row);
  }

  markUlidProcessed(ulid: string, ingestEpoch?: number | null): void {
    prepare(this.db, `
      INSERT OR IGNORE INTO sync_processed_ulids (ulid, ingested_at, ingest_epoch)
      VALUES (?, ?, ?)
    `).run(ulid, new Date().toISOString(), ingestEpoch ?? null);
  }

  countPendingStagingLedger(): number {
    const row = prepare(this.db, 
      "SELECT COUNT(*) as cnt FROM sync_staging_ledger WHERE status = 'pending'",
    ).get() as { cnt: number };
    return row.cnt;
  }

  getStagingLedgerFirstSeenAt(stagingKey: string): string | null {
    const row = prepare(this.db, 
      "SELECT first_seen_at FROM sync_staging_ledger WHERE staging_key = ?",
    ).get(stagingKey) as { first_seen_at: string } | undefined;
    return row?.first_seen_at ?? null;
  }

  insertPendingAdd(row: {
    id: string;
    title: string;
    category: string;
    content: string;
    tags?: string;
    project_id?: string | null;
    scope?: string;
    created: string;
  }): void {
    prepare(this.db, `
      INSERT OR REPLACE INTO sync_pending_adds
        (id, title, category, content, tags, project_id, scope, created, cleared_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      row.id,
      row.title,
      row.category,
      row.content,
      row.tags ?? "",
      row.project_id ?? null,
      row.scope ?? "project",
      row.created,
    );
  }

  listActivePendingAdds(): Array<{
    id: string;
    title: string;
    category: string;
    content: string;
    tags: string;
    project_id: string | null;
    scope: string;
    created: string;
  }> {
    return prepare(this.db, 
      "SELECT id, title, category, content, tags, project_id, scope, created FROM sync_pending_adds WHERE cleared_at IS NULL ORDER BY created ASC",
    ).all() as Array<{
      id: string;
      title: string;
      category: string;
      content: string;
      tags: string;
      project_id: string | null;
      scope: string;
      created: string;
    }>;
  }

  clearPendingAdd(id: string): void {
    prepare(this.db, 
      "UPDATE sync_pending_adds SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL",
    ).run(new Date().toISOString(), id);
  }

  getSnapshotManifest(): {
    epoch: number;
    seq: number;
    snapshot_path: string;
    published_at: string;
    checksum: string | null;
    size_bytes: number | null;
    heartbeat_at: string | null;
  } | null {
    const row = prepare(this.db, 
      "SELECT epoch, seq, snapshot_path, published_at, checksum, size_bytes, heartbeat_at FROM sync_snapshot_manifest WHERE singleton_id = 1",
    ).get();
    return (row as {
      epoch: number;
      seq: number;
      snapshot_path: string;
      published_at: string;
      checksum: string | null;
      size_bytes: number | null;
      heartbeat_at: string | null;
    }) ?? null;
  }

  publishSnapshotManifest(manifest: {
    epoch: number;
    seq: number;
    snapshotPath: string;
    publishedAt: string;
    checksum?: string | null;
    sizeBytes?: number | null;
    heartbeatAt?: string | null;
  }): void {
    prepare(this.db, `
      INSERT INTO sync_snapshot_manifest
        (singleton_id, epoch, seq, snapshot_path, published_at, checksum, size_bytes, heartbeat_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        epoch = excluded.epoch,
        seq = excluded.seq,
        snapshot_path = excluded.snapshot_path,
        published_at = excluded.published_at,
        checksum = excluded.checksum,
        size_bytes = excluded.size_bytes,
        heartbeat_at = excluded.heartbeat_at
    `).run(
      manifest.epoch,
      manifest.seq,
      manifest.snapshotPath,
      manifest.publishedAt,
      manifest.checksum ?? null,
      manifest.sizeBytes ?? null,
      manifest.heartbeatAt ?? null,
    );
  }

  touchSnapshotHeartbeat(at: string): void {
    prepare(this.db, 
      "UPDATE sync_snapshot_manifest SET heartbeat_at = ? WHERE singleton_id = 1",
    ).run(at);
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────

  close(): void {
    this.stmtCache.clear();
    if (this.db?.isOpen) this.db.close();
    this.available = false;
  }

  // ─── Migration Status ───────────────────────────────────────────────

  isMigrated(): boolean {
    if (!this.available) return false;
    const count = (prepare(this.db, "SELECT COUNT(*) as cnt FROM memories").get() as { cnt: number }).cnt;
    return count > 0;
  }

  getSchemaVersion(): number {
    if (!this.available) return 0;
    return (prepare(this.db, "PRAGMA user_version").get() as { user_version: number }).user_version;
  }
}

// ─── Migration Helper ─────────────────────────────────────────────────

export { fnv1a };
