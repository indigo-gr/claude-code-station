/**
 * Tests for bin/ccs-db.ts
 *
 * Verifies openDb() secure defaults, migrate() idempotency, schema version
 * tracking, repo upsert semantics, and foreign-key cascade behavior.
 */

import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
import {
  openDb,
  migrate,
  getCurrentSchemaVersion,
  upsertRepo,
  getAllRepos,
  deleteReposNotIn,
  setMeta,
  getMeta,
  reposAddedColumns,
  CURRENT_SCHEMA_VERSION,
  type DbHandle,
} from "../bin/ccs-db.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface DbSandbox {
  dir: string;
  dbPath: string;
  cleanup: () => Promise<void>;
}

async function makeDbSandbox(): Promise<DbSandbox> {
  const dir = await mkdtemp(join(tmpdir(), "ccs-db-"));
  // Parent dir is created by openDb; exercise the "nested" case.
  const dbPath = join(dir, "nested", "state.db");
  return {
    dir,
    dbPath,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function baseRepoInsert(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    name: "alpha",
    path: "/home/u/alpha",
    description: "",
    command: "claude",
    cwd: null,
    tags_json: "[]",
    icon: "📁",
    disabled: 0 as 0 | 1,
    scan_enabled: 1 as 0 | 1,
    custom_json: "{}",
    config_hash: "hash-v1",
    ...overrides,
  };
}

const openHandles: DbHandle[] = [];
afterEach(() => {
  while (openHandles.length) {
    const h = openHandles.pop();
    try {
      h?.close();
    } catch {
      // ignore
    }
  }
});

// ---------------------------------------------------------------------------
// openDb()
// ---------------------------------------------------------------------------

describe("openDb()", () => {
  test("creates parent dir, sets WAL + foreign_keys ON, chmod 0600", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      const jm = h.db.pragma("journal_mode", { simple: true });
      assert.equal(String(jm).toLowerCase(), "wal");
      const fk = h.db.pragma("foreign_keys", { simple: true });
      assert.equal(Number(fk), 1);
      const st = await stat(sb.dbPath);
      // Permission bits — best effort on macOS/Linux.
      assert.equal(st.mode & 0o777, 0o600);
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// migrate() + schema_version
// ---------------------------------------------------------------------------

describe("migrate()", () => {
  test("getCurrentSchemaVersion returns 0 on a fresh (unmigrated) DB", async () => {
    const sb = await makeDbSandbox();
    try {
      // Open via better-sqlite3 directly to skip automatic migration.
      // openDb() would auto-create the parent dir, but we bypass it here,
      // so create the parent dir ourselves first.
      const { default: Database } = await import("better-sqlite3");
      const { mkdir } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      await mkdir(dirname(sb.dbPath), { recursive: true });
      const raw = new Database(sb.dbPath);
      try {
        assert.equal(getCurrentSchemaVersion(raw), 0);
      } finally {
        raw.close();
      }
    } finally {
      await sb.cleanup();
    }
  });

  test("is idempotent (double-call is a no-op)", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath); // migrates once
      openHandles.push(h);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      // Second call must not throw and must not re-apply. One schema_version
      // row per applied migration.
      migrate(h.db);
      const rows = h.db
        .prepare(`SELECT COUNT(*) AS c FROM schema_version`)
        .get() as { c: number };
      assert.equal(rows.c, CURRENT_SCHEMA_VERSION);
    } finally {
      await sb.cleanup();
    }
  });

  test("after migrate, CURRENT_SCHEMA_VERSION is recorded", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      const row = h.db
        .prepare(`SELECT version FROM schema_version ORDER BY version DESC LIMIT 1`)
        .get() as { version: number };
      assert.equal(row.version, CURRENT_SCHEMA_VERSION);
    } finally {
      await sb.cleanup();
    }
  });

  test("all 7 tables exist after migrate", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      const expected = [
        "schema_version",
        "repos",
        "repo_stats",
        "sessions",
        "handoff_files",
        "pending_items",
        "meta",
      ];
      const rows = h.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      const names = new Set(rows.map((r) => r.name));
      for (const t of expected) {
        assert.ok(names.has(t), `missing table: ${t}`);
      }
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// meta table (migration v2 — review A-8)
// ---------------------------------------------------------------------------

describe("setMeta / getMeta", () => {
  test("round-trips a key and overwrites on conflict", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      assert.equal(getMeta(h.db, "defaults_command"), null);
      setMeta(h.db, "defaults_command", "claude");
      assert.equal(getMeta(h.db, "defaults_command"), "claude");
      setMeta(h.db, "defaults_command", "opr claude");
      assert.equal(getMeta(h.db, "defaults_command"), "opr claude");
    } finally {
      await sb.cleanup();
    }
  });

  test("getMeta returns null (not throw) when the meta table is absent", async () => {
    // ccs-list opens readonly+skipMigrate and can hit a schema-v1 cache that
    // predates migration v2 — a missing table must degrade, not crash.
    const sb = await makeDbSandbox();
    try {
      const { default: Database } = await import("better-sqlite3");
      const { mkdir } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      await mkdir(dirname(sb.dbPath), { recursive: true });
      const raw = new Database(sb.dbPath); // no migrations applied
      try {
        assert.equal(getMeta(raw, "defaults_command"), null);
      } finally {
        raw.close();
      }
    } finally {
      await sb.cleanup();
    }
  });

  test("migrating a v1 database up to v2 adds the meta table", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      // Simulate a v1-era cache: drop the v2..v6 artifacts, rewind the version.
      // (launch and lead are not there to drop: v6 took them away again.)
      h.db.exec(`
        DROP TABLE meta;
        ALTER TABLE repos DROP COLUMN label;
        ALTER TABLE repos DROP COLUMN pin;
        ALTER TABLE sessions DROP COLUMN scan_state;
        DELETE FROM schema_version WHERE version >= 2;
      `);
      assert.equal(getCurrentSchemaVersion(h.db), 1);
      migrate(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      setMeta(h.db, "k", "v");
      assert.equal(getMeta(h.db, "k"), "v");
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// repos.label (migration v3 — display names; its `launch` went in v6)
// ---------------------------------------------------------------------------

/**
 * Rewind a freshly migrated DB to an older schema. v6 took `launch` and
 * `lead` away again, so the older shapes are rebuilt with the columns of
 * their day (same DDL as the migrations that added them).
 */
function rewindToV2(db: Database.Database): void {
  db.exec(`
    ALTER TABLE repos DROP COLUMN label;
    ALTER TABLE repos DROP COLUMN pin;
    ALTER TABLE sessions DROP COLUMN scan_state;
    DELETE FROM schema_version WHERE version >= 3;
  `);
}

function rewindToV4(db: Database.Database): void {
  db.exec(`
    ALTER TABLE repos ADD COLUMN launch INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE repos ADD COLUMN lead INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE repos DROP COLUMN pin;
    ALTER TABLE sessions DROP COLUMN scan_state;
    DELETE FROM schema_version WHERE version >= 5;
  `);
}

/** A v5 DB: the group mechanism's columns are back, v6 is not applied. */
function rewindToV5(db: Database.Database): void {
  db.exec(`
    ALTER TABLE repos ADD COLUMN launch INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE repos ADD COLUMN lead INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE repos DROP COLUMN pin;
    DELETE FROM schema_version WHERE version >= 6;
  `);
}

/** A v6 DB: before repos.yml `pin` had a column. */
function rewindToV6(db: Database.Database): void {
  db.exec(`
    ALTER TABLE repos DROP COLUMN pin;
    DELETE FROM schema_version WHERE version >= 7;
  `);
}

function sessionColumns(db: Database.Database): string[] {
  return (db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>)
    .map((c) => c.name);
}

function repoColumns(db: Database.Database): string[] {
  return (db.prepare(`PRAGMA table_info(repos)`).all() as Array<{ name: string }>)
    .map((c) => c.name);
}

describe("migration v3 (repos.label)", () => {
  test("a fresh DB has the column; an omitted label defaults to none", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      assert.equal(CURRENT_SCHEMA_VERSION, 7);
      assert.equal(getCurrentSchemaVersion(h.db), 7);
      const cols = repoColumns(h.db);
      assert.ok(cols.includes("label"), cols.join(","));
      assert.ok(!cols.includes("launch") && !cols.includes("lead"), cols.join(","));
      upsertRepo(h.db, baseRepoInsert()); // no label given
      const [row] = getAllRepos(h.db);
      assert.equal(row.label, "");
    } finally {
      await sb.cleanup();
    }
  });

  test("upgrading a v2 DB keeps existing rows and gives them the defaults", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      rewindToV2(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), 2);
      // A row written by a v2-era build (explicit v2 column list).
      h.db
        .prepare(
          `INSERT INTO repos (name, path, description, command, cwd, tags_json, icon,
                              disabled, scan_enabled, custom_json, config_hash)
           VALUES ('old', '/home/u/old', 'd', 'claude', NULL, '[]', '📁', 0, 1, '{}', 'h')`,
        )
        .run();
      migrate(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      const [row] = getAllRepos(h.db);
      assert.equal(row.name, "old");
      assert.equal(row.description, "d");
      assert.equal(row.label, "");
    } finally {
      await sb.cleanup();
    }
  });

  test("upsertRepo round-trips the label and updates it on conflict", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert({ label: "Alpha" }));
      let [row] = getAllRepos(h.db);
      assert.equal(row.label, "Alpha");
      upsertRepo(h.db, baseRepoInsert({ label: "" }));
      [row] = getAllRepos(h.db);
      assert.equal(row.label, "");
    } finally {
      await sb.cleanup();
    }
  });

  test("an older build's v2-shaped INSERT and SELECT still work against a v3 DB", async () => {
    // Older ccs (<= 0.2.3) name explicit columns in every repos statement, so
    // a v3 cache must accept their writes (new columns take the defaults)
    // and serve their reads (new columns are simply not selected).
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert({ name: "hdr", label: "Header" }));
      const v2Upsert = h.db.prepare(
        `INSERT INTO repos (name, path, description, command, cwd, tags_json, icon,
                            disabled, scan_enabled, custom_json, config_hash,
                            created_at, updated_at)
         VALUES (?, '/home/u/x', '', 'claude', NULL, '[]', '📁', 0, 1, '{}', 'h2',
                 datetime('now'), datetime('now'))
         ON CONFLICT(name) DO UPDATE SET config_hash = excluded.config_hash`,
      );
      v2Upsert.run("legacy"); // new row from an old build
      v2Upsert.run("hdr"); // old build re-syncing a row a v3 build wrote
      const legacy = h.db
        .prepare(
          `SELECT name, path, description, command, cwd, tags_json, icon,
                  disabled, scan_enabled, custom_json, config_hash, created_at, updated_at
           FROM repos ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(legacy.map((r) => r.name), ["hdr", "legacy"]);
      const all = getAllRepos(h.db);
      assert.equal(all.find((r) => r.name === "legacy")!.label, "");
      const hdr = all.find((r) => r.name === "hdr")!;
      assert.equal(hdr.label, "Header", "v3 values survive");
    } finally {
      await sb.cleanup();
    }
  });

  test("reposAddedColumns selects the real columns on v7 and synthesizes the defaults on v2", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert({ label: "L" }));
      assert.equal(reposAddedColumns(h.db, "r"), "r.label, r.pin");
      assert.equal(reposAddedColumns(h.db), "label, pin");
      let row = h.db
        .prepare(`SELECT r.name, ${reposAddedColumns(h.db, "r")} FROM repos r`)
        .get() as { label: string; pin: number };
      assert.deepEqual([row.label, row.pin], ["L", 0]);

      rewindToV2(h.db);
      assert.equal(reposAddedColumns(h.db, "r"), "'' AS label, 0 AS pin");
      row = h.db
        .prepare(`SELECT r.name, ${reposAddedColumns(h.db, "r")} FROM repos r`)
        .get() as { label: string; pin: number };
      assert.deepEqual([row.label, row.pin], ["", 0]);
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// upsertRepo
// ---------------------------------------------------------------------------

describe("upsertRepo()", () => {
  test("inserts a new row", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert());
      const all = getAllRepos(h.db);
      assert.equal(all.length, 1);
      assert.equal(all[0].name, "alpha");
      assert.equal(all[0].config_hash, "hash-v1");
    } finally {
      await sb.cleanup();
    }
  });

  test("updated_at bumps only when config_hash changes", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert());
      const first = getAllRepos(h.db)[0];
      const firstUpdated = first.updated_at;

      // Wait a full second so datetime('now') granularity differs.
      await new Promise((r) => setTimeout(r, 1100));

      // Same hash: updated_at should NOT change.
      upsertRepo(h.db, baseRepoInsert({ description: "new desc" }));
      const second = getAllRepos(h.db)[0];
      assert.equal(second.updated_at, firstUpdated);
      assert.equal(second.description, "new desc"); // other fields do update

      await new Promise((r) => setTimeout(r, 1100));

      // Different hash: updated_at must change.
      upsertRepo(h.db, baseRepoInsert({ config_hash: "hash-v2" }));
      const third = getAllRepos(h.db)[0];
      assert.notEqual(third.updated_at, firstUpdated);
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// getAllRepos / deleteReposNotIn
// ---------------------------------------------------------------------------

describe("getAllRepos / deleteReposNotIn", () => {
  test("returns rows ordered by name", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert({ name: "gamma" }));
      upsertRepo(h.db, baseRepoInsert({ name: "alpha" }));
      upsertRepo(h.db, baseRepoInsert({ name: "beta" }));
      const names = getAllRepos(h.db).map((r) => r.name);
      assert.deepEqual(names, ["alpha", "beta", "gamma"]);
    } finally {
      await sb.cleanup();
    }
  });

  test("deleteReposNotIn([]) deletes all rows", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert({ name: "a" }));
      upsertRepo(h.db, baseRepoInsert({ name: "b" }));
      const deleted = deleteReposNotIn(h.db, []);
      assert.equal(deleted, 2);
      assert.equal(getAllRepos(h.db).length, 0);
    } finally {
      await sb.cleanup();
    }
  });

  test("deleteReposNotIn(['a','b']) keeps a/b, removes others", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      upsertRepo(h.db, baseRepoInsert({ name: "a" }));
      upsertRepo(h.db, baseRepoInsert({ name: "b" }));
      upsertRepo(h.db, baseRepoInsert({ name: "c" }));
      const deleted = deleteReposNotIn(h.db, ["a", "b"]);
      assert.equal(deleted, 1);
      const names = getAllRepos(h.db).map((r) => r.name);
      assert.deepEqual(names, ["a", "b"]);
    } finally {
      await sb.cleanup();
    }
  });

  test("deleteReposNotIn handles large name arrays (>999 elements) via json_each", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      // Insert 1200 repos
      for (let i = 0; i < 1200; i++) {
        upsertRepo(
          h.db,
          baseRepoInsert({
            name: `repo_${i}`,
            path: `/tmp/repo_${i}`,
            config_hash: `hash_${i}`,
          }),
        );
      }
      // Keep only repo_0..repo_999 (1000 names) — above the classic SQLite
      // 999-variable bind limit. The json_each() implementation must not trip.
      const keep = Array.from({ length: 1000 }, (_, i) => `repo_${i}`);
      const deleted = deleteReposNotIn(h.db, keep);
      assert.equal(deleted, 200);
      assert.equal(getAllRepos(h.db).length, 1000);
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// FK cascade behavior
// ---------------------------------------------------------------------------

describe("foreign key cascades", () => {
  test("deleting a repo cascades to repo_stats, handoff_files, pending_items; nulls sessions.repo_name", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      const db = h.db;

      upsertRepo(db, baseRepoInsert({ name: "zed" }));

      db.prepare(
        `INSERT INTO repo_stats (name) VALUES (?)`,
      ).run("zed");
      db.prepare(
        `INSERT INTO handoff_files (repo_name, filename, mtime)
         VALUES (?, ?, ?)`,
      ).run("zed", "h1.md", new Date().toISOString());
      db.prepare(
        `INSERT INTO pending_items (repo_name, filename, mtime)
         VALUES (?, ?, ?)`,
      ).run("zed", "p1.md", new Date().toISOString());
      db.prepare(
        `INSERT INTO sessions (uuid, repo_name, project_dir, cwd, started_at, last_activity_at, jsonl_mtime)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "11111111-2222-3333-4444-555555555555",
        "zed",
        "pd",
        "/home/u/zed",
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
      );

      // Delete
      db.prepare(`DELETE FROM repos WHERE name = ?`).run("zed");

      assert.equal(
        (db.prepare(`SELECT COUNT(*) AS c FROM repo_stats`).get() as { c: number }).c,
        0,
        "repo_stats should cascade-delete",
      );
      assert.equal(
        (db.prepare(`SELECT COUNT(*) AS c FROM handoff_files`).get() as { c: number }).c,
        0,
        "handoff_files should cascade-delete",
      );
      assert.equal(
        (db.prepare(`SELECT COUNT(*) AS c FROM pending_items`).get() as { c: number }).c,
        0,
        "pending_items should cascade-delete",
      );

      const sess = db.prepare(`SELECT repo_name FROM sessions`).get() as { repo_name: string | null };
      assert.equal(sess.repo_name, null, "sessions.repo_name should be set NULL");
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// sessions.scan_state (migration v5 — where the last scan stopped reading)
// ---------------------------------------------------------------------------

describe("migration v5 (sessions.scan_state)", () => {
  test("a fresh DB has the column, NULL when a row is written without it", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      assert.ok(sessionColumns(h.db).includes("scan_state"), sessionColumns(h.db).join(","));
      h.db
        .prepare(
          `INSERT INTO sessions (uuid, project_dir, cwd, started_at, last_activity_at, jsonl_mtime)
           VALUES ('u1', 'p', '/w', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run();
      const row = h.db.prepare(`SELECT scan_state FROM sessions WHERE uuid = 'u1'`).get() as { scan_state: string | null };
      assert.equal(row.scan_state, null);
    } finally {
      await sb.cleanup();
    }
  });

  test("upgrading a v4 DB keeps the session rows and leaves scan_state NULL (read from the top next time)", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      rewindToV4(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), 4);
      assert.ok(!sessionColumns(h.db).includes("scan_state"));
      // A row written by a v4-era build (no scan_state column).
      h.db
        .prepare(
          `INSERT INTO sessions (uuid, project_dir, cwd, branch, started_at, last_activity_at,
                                 message_count, topic, summary, jsonl_size, jsonl_mtime)
           VALUES ('u4', 'p', '/w', 'main', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z',
                   3, 'topic', 'sum', 120, '2026-01-02T00:00:00Z')`,
        )
        .run();
      migrate(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      const row = h.db
        .prepare(`SELECT uuid, cwd, branch, message_count, topic, summary, jsonl_size, scan_state FROM sessions`)
        .get() as Record<string, unknown>;
      assert.deepEqual(row, {
        uuid: "u4", cwd: "/w", branch: "main", message_count: 3, topic: "topic", summary: "sum",
        jsonl_size: 120, scan_state: null,
      });
      // Migrating again is a no-op.
      migrate(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("migration v6 (the group mechanism is gone)", () => {
  /** A repo row as a v5-era build wrote it, with the group columns. */
  const insertV5Repo = (db: Database.Database, name: string, launch: 0 | 1, lead: 0 | 1) =>
    db
      .prepare(
        `INSERT INTO repos (name, path, label, description, command, cwd, tags_json, icon,
                            disabled, scan_enabled, custom_json, launch, lead, config_hash)
         VALUES (?, ?, '', '', 'claude', NULL, '[]', '📁', 0, 1, '{}', ?, ?, 'h')`,
      )
      .run(name, `/home/u/${name}`, launch, lead);

  const insertSession = (db: Database.Database, uuid: string, repo: string) =>
    db
      .prepare(
        `INSERT INTO sessions (uuid, project_dir, cwd, repo_name, started_at, last_activity_at, jsonl_mtime)
         VALUES (?, 'p', '/w', ?, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`,
      )
      .run(uuid, repo);

  for (const from of [4, 5] as const) {
    test(`upgrading a v${from} DB drops launch and lead and the groups it had matched, keeping every row`, async () => {
      const sb = await makeDbSandbox();
      try {
        const h = openDb(sb.dbPath);
        openHandles.push(h);
        if (from === 4) rewindToV4(h.db);
        else rewindToV5(h.db);
        assert.equal(getCurrentSchemaVersion(h.db), from);
        assert.ok(repoColumns(h.db).includes("launch") && repoColumns(h.db).includes("lead"));
        // A heading entry (launch 0, the group's row) and a lead member.
        insertV5Repo(h.db, "Studio", 0, 0);
        insertV5Repo(h.db, "Studio-web", 1, 1);
        insertSession(h.db, "11111111-1111-4111-8111-111111111111", "Studio-web");
        insertSession(h.db, "22222222-2222-4222-8222-222222222222", "Studio-web");
        setMeta(h.db, "logical_groups", JSON.stringify([{ id: "studio", members: ["Studio-web"] }]));
        setMeta(h.db, "last_scan_at", "2026-01-02T00:00:00Z");

        migrate(h.db);

        assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
        const cols = repoColumns(h.db);
        assert.ok(!cols.includes("launch") && !cols.includes("lead"), cols.join(","));
        assert.equal(getMeta(h.db, "logical_groups"), null, "the groups the scan matched are gone");
        assert.equal(getMeta(h.db, "last_scan_at"), "2026-01-02T00:00:00Z", "other meta stays");
        // Every entry is still there, the heading one included: it is a
        // project now, and nothing was dropped with the columns.
        assert.deepEqual(getAllRepos(h.db).map((r) => r.name), ["Studio", "Studio-web"]);
        const sessions = h.db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get() as { c: number };
        assert.equal(sessions.c, 2, "the conversations are untouched");
        // Migrating again is a no-op.
        migrate(h.db);
        assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      } finally {
        await sb.cleanup();
      }
    });
  }
});

describe("migration v7 (repos.pin)", () => {
  test("a fresh DB has the column; an entry written without it is not pinned", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      assert.ok(repoColumns(h.db).includes("pin"), repoColumns(h.db).join(","));
      upsertRepo(h.db, baseRepoInsert()); // no pin given
      assert.equal(getAllRepos(h.db)[0].pin, 0);
    } finally {
      await sb.cleanup();
    }
  });

  test("upgrading a v6 DB keeps its rows and leaves them unpinned", async () => {
    const sb = await makeDbSandbox();
    try {
      const h = openDb(sb.dbPath);
      openHandles.push(h);
      rewindToV6(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), 6);
      assert.ok(!repoColumns(h.db).includes("pin"));
      // A row written by a v6-era build (no pin column).
      h.db
        .prepare(
          `INSERT INTO repos (name, path, label, description, command, cwd, tags_json, icon,
                              disabled, scan_enabled, custom_json, config_hash)
           VALUES ('old', '/home/u/old', 'Old', 'd', 'claude', NULL, '[]', '📁', 0, 1, '{}', 'h')`,
        )
        .run();
      migrate(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
      const [row] = getAllRepos(h.db);
      assert.deepEqual({ name: row.name, label: row.label, pin: row.pin }, { name: "old", label: "Old", pin: 0 });
      // upsertRepo can pin it afterwards, and reading it back says so.
      upsertRepo(h.db, baseRepoInsert({ name: "old", path: "/home/u/old", pin: 1 }));
      assert.equal(getAllRepos(h.db)[0].pin, 1);
      // Migrating again is a no-op.
      migrate(h.db);
      assert.equal(getCurrentSchemaVersion(h.db), CURRENT_SCHEMA_VERSION);
    } finally {
      await sb.cleanup();
    }
  });
});
