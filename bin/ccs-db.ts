/**
 * ccs-db.ts - SQLite initialization & migration module for ccs v0.2.0
 *
 * Responsibilities:
 *   - Open better-sqlite3 connection with secure defaults
 *   - Apply idempotent schema migrations inside per-migration transactions
 *   - Provide prepared-statement helpers for repo sync (upsert/list/delete)
 *
 * Source of truth: docs/design/sqlite-schema.md
 */

import Database from "better-sqlite3";
import { mkdirSync, chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { t } from "./ccs-i18n.ts";
import { linesForTerminal, textForTerminal } from "./ccs-sanitize.ts";

export const CURRENT_SCHEMA_VERSION = 7;

export interface DbHandle {
  db: Database.Database;
  close(): void;
}

export interface OpenDbOptions {
  /** Skip migrate() — useful for hot preview paths on an already-initialized DB. */
  skipMigrate?: boolean;
  /** Open the SQLite connection in read-only mode. */
  readonly?: boolean;
}

export interface RepoRow {
  name: string;
  path: string;
  description: string;
  command: string;
  cwd: string | null;
  tags_json: string;
  icon: string;
  disabled: 0 | 1;
  scan_enabled: 0 | 1;
  /** schema v3: repos.yml `label` ("" = display `name`). */
  label: string;
  /**
   * schema v7: 0 = an ordinary row; otherwise repos.yml `pin: true`, and the
   * number is where the entry comes in repos.yml (1 = first), so the list can
   * put the pinned rows on top in the order the file writes them. One column
   * for both, because a pinned row is only ever shown in that order.
   */
  pin: number;
  custom_json: string;
  config_hash: string;
  created_at: string;
  updated_at: string;
}

interface Migration {
  version: number;
  up: string;
}

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS repos (
  name            TEXT PRIMARY KEY,
  path            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  command         TEXT NOT NULL DEFAULT '',
  cwd             TEXT,
  tags_json       TEXT NOT NULL DEFAULT '[]',
  icon            TEXT NOT NULL DEFAULT '📁',
  disabled        INTEGER NOT NULL DEFAULT 0,
  scan_enabled    INTEGER NOT NULL DEFAULT 1,
  custom_json     TEXT NOT NULL DEFAULT '{}',
  config_hash     TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_repos_path ON repos(path);
CREATE INDEX IF NOT EXISTS idx_repos_disabled ON repos(disabled);

CREATE TABLE IF NOT EXISTS repo_stats (
  name                   TEXT PRIMARY KEY,
  is_git                 INTEGER NOT NULL DEFAULT 0,
  branch                 TEXT,
  last_commit_hash       TEXT,
  last_commit_subject    TEXT,
  last_commit_at         TEXT,
  uncommitted_files      INTEGER NOT NULL DEFAULT 0,
  uncommitted_insertions INTEGER NOT NULL DEFAULT 0,
  uncommitted_deletions  INTEGER NOT NULL DEFAULT 0,
  handoff_count          INTEGER NOT NULL DEFAULT 0,
  pending_count          INTEGER NOT NULL DEFAULT 0,
  claude_room_latest     TEXT,
  claude_room_latest_at  TEXT,
  session_count_total    INTEGER NOT NULL DEFAULT 0,
  session_last_at        TEXT,
  scanned_at             TEXT NOT NULL DEFAULT (datetime('now')),
  scan_duration_ms       INTEGER NOT NULL DEFAULT 0,
  scan_error             TEXT,
  FOREIGN KEY (name) REFERENCES repos(name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_repo_stats_scanned_at ON repo_stats(scanned_at);
CREATE INDEX IF NOT EXISTS idx_repo_stats_session_last_at ON repo_stats(session_last_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  uuid             TEXT PRIMARY KEY,
  repo_name        TEXT,
  project_dir      TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  branch           TEXT,
  started_at       TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  message_count    INTEGER NOT NULL DEFAULT 0,
  topic            TEXT,
  summary          TEXT,
  jsonl_size       INTEGER NOT NULL DEFAULT 0,
  jsonl_mtime      TEXT NOT NULL,
  indexed_at       TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (repo_name) REFERENCES repos(name) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_repo ON sessions(repo_name, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);

CREATE TABLE IF NOT EXISTS handoff_files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_name  TEXT NOT NULL,
  filename   TEXT NOT NULL,
  size       INTEGER NOT NULL DEFAULT 0,
  mtime      TEXT NOT NULL,
  first_line TEXT,
  FOREIGN KEY (repo_name) REFERENCES repos(name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_handoff_repo ON handoff_files(repo_name, mtime DESC);

CREATE TABLE IF NOT EXISTS pending_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_name  TEXT NOT NULL,
  filename   TEXT NOT NULL,
  size       INTEGER NOT NULL DEFAULT 0,
  mtime      TEXT NOT NULL,
  first_line TEXT,
  FOREIGN KEY (repo_name) REFERENCES repos(name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pending_repo ON pending_items(repo_name, mtime DESC);
`;

// v2: key/value store for scan-time resolved settings. First consumer is
// `defaults_command` — the resolved launch-command fallback (defaults.command
// > CCS_CMD > "claude") that ccs-list needs for sessions not mapped to any
// repo (review A-8). ccs-list opens the DB readonly+skipMigrate, so it must
// tolerate this table being absent on a not-yet-migrated cache (getMeta).
const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// v3: `launch` (gone again in v6) and repos.yml `label` (display names).
// Plain ADD COLUMN with defaults, so older ccs builds keep working against a
// v3 cache: their INSERTs name explicit columns (the new ones take the
// defaults) and their SELECTs name explicit columns (the new ones are never
// read). The other direction — a v3 reader (ccs-list/ccs-preview,
// readonly+skipMigrate) meeting a not-yet-migrated v2 cache — goes through
// reposAddedColumns(). The two migrations stay as they were written: a cache
// older than v3 is brought up through them, then v6 takes `launch` away.
const MIGRATION_V3 = `
ALTER TABLE repos ADD COLUMN launch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE repos ADD COLUMN label  TEXT    NOT NULL DEFAULT '';
`;

// v4: `lead` (gone again in v6). Same plain ADD COLUMN pattern as v3.
const MIGRATION_V4 = `
ALTER TABLE repos ADD COLUMN lead INTEGER NOT NULL DEFAULT 0;
`;

// v5: sessions.scan_state — where the last scan stopped reading a session
// file and what reading on needs (ccs-scan-sessions.ts ScanState, JSON).
// NULL reads the file from the top. Same plain ADD COLUMN pattern: older
// builds never read it, and a row they update keeps a scan_state whose size
// no longer matches jsonl_size, which the scan takes as NULL.
const MIGRATION_V5 = `
ALTER TABLE sessions ADD COLUMN scan_state TEXT;
`;

// v6: the group mechanism is gone, so `repos.launch` (v3) and `repos.lead`
// (v4) go with it, and the groups the scan had matched (`logical_groups`)
// leave the meta table. Unlike v3-v5 this one takes columns away, so an
// older ccs (0.6.0 and before), whose SELECTs and INSERTs name them, stops
// on a cache this ccs has migrated; deleting the cache
// (`rm ~/.cache/ccs/state.db`) lets that ccs build its own again.
const MIGRATION_V6 = `
ALTER TABLE repos DROP COLUMN launch;
ALTER TABLE repos DROP COLUMN lead;
DELETE FROM meta WHERE key = 'logical_groups';
`;

// v7: repos.yml `pin` — the rows the list puts above the heading, in the
// order repos.yml writes them (0 = not pinned, 1 = the file's first entry).
// Plain ADD COLUMN with a default, so an older ccs keeps working against a
// v7 cache, and a reader meeting an older cache gets the default through
// reposAddedColumns().
const MIGRATION_V7 = `
ALTER TABLE repos ADD COLUMN pin INTEGER NOT NULL DEFAULT 0;
`;

const migrations: Migration[] = [
  { version: 1, up: MIGRATION_V1 },
  { version: 2, up: MIGRATION_V2 },
  { version: 3, up: MIGRATION_V3 },
  { version: 4, up: MIGRATION_V4 },
  { version: 5, up: MIGRATION_V5 },
  { version: 6, up: MIGRATION_V6 },
  { version: 7, up: MIGRATION_V7 },
];

// ---------------------------------------------------------------------------
// Migration runner
// ---------------------------------------------------------------------------

export function getCurrentSchemaVersion(db: Database.Database): number {
  const row = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'`,
    )
    .get() as { name?: string } | undefined;
  if (!row) return 0;
  const v = db
    .prepare(`SELECT MAX(version) AS v FROM schema_version`)
    .get() as { v: number | null } | undefined;
  return v?.v ?? 0;
}

export function migrate(db: Database.Database): void {
  const current = getCurrentSchemaVersion(db);
  const pending = migrations.filter((m) => m.version > current);
  for (const m of pending) {
    try {
      db.transaction(() => {
        db.exec(m.up);
        db.prepare(`INSERT INTO schema_version (version) VALUES (?)`).run(
          m.version,
        );
      })();
      process.stderr.write(`${linesForTerminal(t("db_migrated", { version: m.version }))}\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`[ccs-db] migration v${m.version} failed: ${msg}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Open / close
// ---------------------------------------------------------------------------

export function openDb(
  stateDbPath: string,
  opts: OpenDbOptions = {},
): DbHandle {
  const readOnly = opts.readonly === true;

  if (readOnly) {
    if (!existsSync(stateDbPath)) {
      throw new Error(
        `[ccs-db] state.db not found at ${stateDbPath} — run \`ccs --refresh\` first`,
      );
    }
  } else {
    // Ensure parent directory exists with restrictive permissions.
    const parent = dirname(stateDbPath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }

  const db = readOnly
    ? new Database(stateDbPath, { readonly: true })
    : new Database(stateDbPath);

  // PRAGMAs: foreign keys must be ON before migrations.
  // journal_mode/synchronous are session-scoped write pragmas — skip on readonly.
  if (!readOnly) {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    // Scan-workload throughput pragmas (backlog: PRAGMA tuning). Negative
    // cache_size is KiB (≈8MB page cache); temp_store=MEMORY keeps sort/temp
    // b-trees off disk; mmap_size lets reads go through the page cache
    // mapping (64MB ≫ any ccs-sized DB). All session-scoped, write path only.
    db.pragma("cache_size = -8000");
    db.pragma("temp_store = MEMORY");
    db.pragma("mmap_size = 67108864");
  }
  db.pragma("foreign_keys = ON");
  // WAL allows one writer at a time; concurrent `--force` scans (Ctrl-R right
  // after `ccs --refresh`, or two terminals) would otherwise fail immediately
  // with SQLITE_BUSY (audit NEW-4). 3s is ample for ccs-sized transactions.
  db.pragma("busy_timeout = 3000");

  if (!readOnly) {
    // Tighten file permissions, including WAL side files which inherit the
    // main DB's content. Best-effort, but a failure is no longer silent
    // (audit L-4): on umask-hostile or foreign filesystems the cache may stay
    // group/world-readable, and the user should know.
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = stateDbPath + suffix;
      if (suffix !== "" && !existsSync(p)) continue;
      try {
        chmodSync(p, 0o600);
      } catch {
        // The cache's path comes from the environment ($XDG_CACHE_HOME, $HOME).
        process.stderr.write(
          `${t("db_chmod_failed", { file: textForTerminal(p) })}\n`,
        );
      }
    }
  }

  if (!opts.skipMigrate && !readOnly) {
    migrate(db);
  }

  return {
    db,
    close() {
      try {
        // Passive checkpoint flushes WAL pages back to the main DB without
        // blocking other readers. Safe to ignore errors (checkpoint is hygiene,
        // not correctness). Readonly connections cannot checkpoint — skip.
        if (!readOnly) {
          db.pragma("wal_checkpoint(PASSIVE)");
        }
      } catch {
        // ignore
      }
      db.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Repo helpers (used by ccs-scan.ts to sync repos.yml -> DB)
// ---------------------------------------------------------------------------

// label (schema v3) and pin (v7) are optional and default to "" and 0,
// matching the columns.
type RepoInsert = Omit<RepoRow, "created_at" | "updated_at" | "label" | "pin"> &
  Partial<Pick<RepoRow, "label" | "pin">>;

export function upsertRepo(db: Database.Database, row: RepoInsert): void {
  // Update updated_at only when config_hash changes; created_at is preserved
  // on conflict via excluded.created_at being ignored.
  const stmt = db.prepare(`
    INSERT INTO repos (
      name, path, description, command, cwd, tags_json, icon,
      disabled, scan_enabled, label, pin, custom_json, config_hash,
      created_at, updated_at
    ) VALUES (
      @name, @path, @description, @command, @cwd, @tags_json, @icon,
      @disabled, @scan_enabled, @label, @pin, @custom_json, @config_hash,
      datetime('now'), datetime('now')
    )
    ON CONFLICT(name) DO UPDATE SET
      path         = excluded.path,
      description  = excluded.description,
      command      = excluded.command,
      cwd          = excluded.cwd,
      tags_json    = excluded.tags_json,
      icon         = excluded.icon,
      disabled     = excluded.disabled,
      scan_enabled = excluded.scan_enabled,
      label        = excluded.label,
      pin          = excluded.pin,
      custom_json  = excluded.custom_json,
      config_hash  = excluded.config_hash,
      updated_at   = CASE
        WHEN repos.config_hash != excluded.config_hash
          THEN datetime('now')
        ELSE repos.updated_at
      END
  `);
  stmt.run({ ...row, label: row.label ?? "", pin: row.pin ?? 0 });
}

export function getAllRepos(db: Database.Database): RepoRow[] {
  return db
    .prepare(
      `SELECT name, path, description, command, cwd, tags_json, icon,
              disabled, scan_enabled, label, pin, custom_json, config_hash,
              created_at, updated_at
       FROM repos
       ORDER BY name`,
    )
    .all() as RepoRow[];
}

/**
 * SELECT-list fragment for the repos columns added after v2 that are still
 * read — `label` (v3) and `pin` (v7) — qualified with `alias` when given.
 *
 * ccs-list and ccs-preview open the DB readonly+skipMigrate, so they can meet
 * an older cache (`ccs --no-scan` right after an upgrade, or a pre-scan that
 * failed). There a column is synthesized with its default, and every repo
 * renders as it did then: no label, not pinned. Same degrade-don't-crash rule
 * as getMeta() for the v2 meta table.
 */
export function reposAddedColumns(db: Database.Database, alias = ""): string {
  const have = new Set(
    (db.prepare(`PRAGMA table_info(repos)`).all() as Array<{ name: string }>)
      .map((c) => c.name),
  );
  const q = alias ? `${alias}.` : "";
  return [
    have.has("label") ? `${q}label` : `'' AS label`,
    have.has("pin") ? `${q}pin` : `0 AS pin`,
  ].join(", ");
}

/**
 * Delete a single session row by UUID using a bound parameter.
 *
 * Exists so shell callers (ccs-delete.sh via ccs-delete-session.ts) never
 * have to assemble SQL strings themselves (audit M-3 — the old sqlite3 CLI
 * one-liner interpolated the UUID into the statement; safe only as long as
 * the upstream regex gate held).
 *
 * Returns the number of rows removed (0 when the UUID was not cached).
 */
export function deleteSession(db: Database.Database, uuid: string): number {
  const res = db.prepare(`DELETE FROM sessions WHERE uuid = ?`).run(uuid);
  return res.changes;
}

/** Upsert one key into the meta table (schema v2). */
export function setMeta(
  db: Database.Database,
  key: string,
  value: string,
): void {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/**
 * Read one key from the meta table. Returns null when the key is absent OR
 * when the table itself does not exist yet — readonly/skipMigrate consumers
 * (ccs-list) can hit a schema-v1 cache that predates migration v2, and a
 * missing setting must degrade to the caller's default, not crash the list.
 */
export function getMeta(db: Database.Database, key: string): string | null {
  try {
    const row = db
      .prepare(`SELECT value FROM meta WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export function deleteReposNotIn(
  db: Database.Database,
  names: string[],
): number {
  if (names.length === 0) {
    // Preserve existing semantic: empty array deletes all repos.
    const res = db.prepare(`DELETE FROM repos`).run();
    return res.changes;
  }
  // Use json_each(JSON array) to avoid SQLite's 999-variable bind limit
  // when syncing large numbers of repos. JSON1 is default-enabled since
  // SQLite 3.38 (bundled with better-sqlite3).
  const res = db
    .prepare(
      `DELETE FROM repos
       WHERE name NOT IN (SELECT value FROM json_each(?))`,
    )
    .run(JSON.stringify(names));
  return res.changes;
}
