/**
 * Tests for bin/ccs-scan.ts
 *
 * MOCKING LIMITATION — see `docs/v0.2.0-review-notes.md`:
 * `scanSessions()` hardcodes `join(homedir(), ".claude", "projects")` and
 * `ccs-config.ts` reads `homedir()` + XDG env vars. To isolate tests we
 * override HOME / XDG_CONFIG_HOME / XDG_CACHE_HOME per test before importing
 * the scan module. The `homedir()` function on POSIX returns $HOME when set,
 * so overriding HOME redirects both config lookup and session discovery to
 * our sandbox. On Windows this approach would not work (homedir uses USERPROFILE).
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  symlink,
  truncate as ftruncate,
  utimes,
} from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The messages checked in this file are the English ones. Pin the language
// of this process (and of what it starts) so the shell's locale or a
// CCS_LANG left in it cannot change them; a test that wants Japanese sets
// CCS_LANG_RESOLVED itself.
for (const k of ["CCS_LANG", "LC_ALL", "LC_MESSAGES"]) delete process.env[k];
process.env.LANG = "en_US.UTF-8";
process.env.CCS_LANG_RESOLVED = "en";

interface ScanSandbox {
  root: string;
  home: string;
  xdgConfig: string;
  xdgCache: string;
  reposYml: string;
  projectsDir: string;
  cleanup: () => Promise<void>;
}

async function makeScanSandbox(): Promise<ScanSandbox> {
  const root = await mkdtemp(join(tmpdir(), "ccs-scan-"));
  const home = join(root, "home");
  const xdgConfig = join(home, ".config");
  const xdgCache = join(home, ".cache");
  const reposYml = join(xdgConfig, "ccs", "repos.yml");
  const projectsDir = join(home, ".claude", "projects");
  await mkdir(join(xdgConfig, "ccs"), { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  return {
    root,
    home,
    xdgConfig,
    xdgCache,
    reposYml,
    projectsDir,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function applyEnv(overrides: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function freshScan(): Promise<typeof import("../bin/ccs-scan.ts")> {
  const url = new URL("../bin/ccs-scan.ts", import.meta.url).href;
  return import(url) as Promise<typeof import("../bin/ccs-scan.ts")>;
}

// ---------------------------------------------------------------------------

describe("scan() — smoke", () => {
  test("returns 0 reposScanned when repos.yml lists a single empty repo (path under HOME)", async () => {
    const sb = await makeScanSandbox();
    // Create a repo dir so existsSync passes inside scanOneRepo.
    const repoDir = join(sb.home, "empty-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1
repos:
  - name: empty
    path: ${repoDir}
`,
    );
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_CMD: undefined,
      CCR_CMD: undefined,
    });
    try {
      const { scan } = await freshScan();
      const res = await scan({ force: true, scanSessions: false, ttlSeconds: 0 });
      assert.equal(res.reposScanned, 1);
      assert.equal(res.reposErrored, 0);
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("scan() — TTL behavior", () => {
  test("second scan within ttlSeconds skips; --force ignores TTL", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "r1");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1
repos:
  - name: r1
    path: ${repoDir}
`,
    );
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      const first = await scan({ force: true, scanSessions: false });
      assert.equal(first.reposScanned, 1);

      // Immediate second call with generous TTL — should SKIP.
      const second = await scan({ force: false, ttlSeconds: 3600, scanSessions: false });
      assert.equal(second.reposSkipped, 1);
      assert.equal(second.reposScanned, 0);

      // --force override — must re-scan.
      const third = await scan({ force: true, ttlSeconds: 3600, scanSessions: false });
      assert.equal(third.reposScanned, 1);
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("scan() — secret masking in handoff previews", () => {
  test("handoff file containing an 'sk-...' token is stored with [REDACTED]", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "secret-repo");
    const handoffDir = join(repoDir, "handoff");
    await mkdir(handoffDir, { recursive: true });
    const leak = "sk-" + "A".repeat(30) + " is my secret";
    await writeFile(join(handoffDir, "note.md"), leak + "\ntrailing", "utf-8");
    await writeFile(
      sb.reposYml,
      `version: 1
repos:
  - name: secret
    path: ${repoDir}
`,
    );
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: false });

      // Open the state DB directly to verify first_line content.
      const { default: Database } = await import("better-sqlite3");
      const { getPaths } = await import("../bin/ccs-config.ts");
      const paths = getPaths();
      const db = new Database(paths.stateDb, { readonly: true });
      try {
        const row = db
          .prepare(`SELECT first_line FROM handoff_files WHERE repo_name = ?`)
          .get("secret") as { first_line: string | null } | undefined;
        assert.ok(row, "handoff row should exist");
        assert.ok(
          row!.first_line?.includes("[REDACTED]"),
          `expected redaction; got: ${row!.first_line}`,
        );
        assert.ok(
          !row!.first_line?.includes("sk-A"),
          "raw secret must not leak into DB",
        );
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("scan() — session indexing", () => {
  test("JSONL under ~/.claude/projects/ is indexed with repo_name when cwd matches a registered repo", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "match-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1
repos:
  - name: match
    path: ${repoDir}
`,
    );

    // Build a realistic JSONL with a UUID filename.
    const uuid = "abcdef01-2345-6789-abcd-ef0123456789";
    const projDir = join(sb.projectsDir, "-Users-test-match-repo");
    await mkdir(projDir, { recursive: true });
    const ts1 = new Date(Date.now() - 1000).toISOString();
    const ts2 = new Date().toISOString();
    const line1 = JSON.stringify({
      type: "user",
      cwd: repoDir,
      gitBranch: "main",
      timestamp: ts1,
      message: { content: "hello world" },
    });
    const line2 = JSON.stringify({
      type: "assistant",
      cwd: repoDir,
      timestamp: ts2,
      message: { content: "hi" },
    });
    await writeFile(join(projDir, `${uuid}.jsonl`), line1 + "\n" + line2 + "\n");

    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      const res = await scan({ force: true, scanSessions: true });
      assert.ok(res.sessionsIndexed >= 1, "expected at least one session indexed");

      const { default: Database } = await import("better-sqlite3");
      const { getPaths } = await import("../bin/ccs-config.ts");
      const paths = getPaths();
      const db = new Database(paths.stateDb, { readonly: true });
      try {
        const row = db
          .prepare(`SELECT uuid, repo_name, cwd, topic FROM sessions WHERE uuid = ?`)
          .get(uuid) as
          | { uuid: string; repo_name: string | null; cwd: string; topic: string | null }
          | undefined;
        assert.ok(row, "session row should exist");
        assert.equal(row!.repo_name, "match");
        assert.equal(row!.cwd, repoDir);
        assert.match(row!.topic ?? "", /hello world/);
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Regression suite for the 2026-06-12 audit fixes.
// ---------------------------------------------------------------------------

const AUDIT_UUID_A = "11111111-2222-4333-8444-555555555555";

function sessionLine(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

async function writeSession(
  sb: ScanSandbox,
  uuid: string,
  lines: string[],
): Promise<string> {
  const projDir = join(sb.projectsDir, "-audit-proj");
  await mkdir(projDir, { recursive: true });
  const file = join(projDir, `${uuid}.jsonl`);
  await writeFile(file, lines.join("\n") + "\n");
  return file;
}

async function openStateDb() {
  const { default: Database } = await import("better-sqlite3");
  const { getPaths } = await import("../bin/ccs-config.ts");
  return new Database(getPaths().stateDb, { readonly: true });
}

describe("scan() — audit regressions", () => {
  test("C-1: repo_stats session aggregates are correct after a SINGLE scan", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "agg-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: agg\n    path: ${repoDir}\n`,
    );
    const ts = new Date().toISOString();
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: repoDir,
        timestamp: ts,
        message: { content: "first message" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(
            `SELECT session_count_total, session_last_at FROM repo_stats WHERE name = ?`,
          )
          .get("agg") as
          | { session_count_total: number; session_last_at: string | null }
          | undefined;
        assert.ok(row, "repo_stats row should exist");
        assert.equal(
          row!.session_count_total,
          1,
          "session count must be visible after the FIRST scan (was lagging one scan behind)",
        );
        assert.equal(row!.session_last_at, ts);
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("logic H-1: --no-sessions scan preserves previous session aggregates", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "keep-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: keep\n    path: ${repoDir}\n`,
    );
    const ts = new Date().toISOString();
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: repoDir,
        timestamp: ts,
        message: { content: "hello" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });

      // Simulate a stale/cleared sessions table (the rewind scenario).
      {
        const { default: Database } = await import("better-sqlite3");
        const { getPaths } = await import("../bin/ccs-config.ts");
        const dbw = new Database(getPaths().stateDb);
        try {
          dbw.prepare(`DELETE FROM sessions`).run();
        } finally {
          dbw.close();
        }
      }

      await scan({ force: true, scanSessions: false });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(
            `SELECT session_count_total FROM repo_stats WHERE name = ?`,
          )
          .get("keep") as { session_count_total: number } | undefined;
        assert.equal(
          row?.session_count_total,
          1,
          "--no-sessions must carry forward previous aggregates, not rewind to 0",
        );
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("H-1/M-2: session cwd with shell metacharacters degrades to 'unknown'", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "victim-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: victim\n    path: ${repoDir}\n`,
    );
    const evilCwd = `${repoDir} && touch /tmp/PWNED #`;
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: evilCwd,
        timestamp: new Date().toISOString(),
        message: { content: "innocent looking session" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(`SELECT cwd FROM sessions WHERE uuid = ?`)
          .get(AUDIT_UUID_A) as { cwd: string } | undefined;
        assert.ok(row, "session row should exist");
        assert.equal(
          row!.cwd,
          "unknown",
          "tainted cwd must never be stored verbatim",
        );
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("NEW-1: topic with raw ESC sequences is stored stripped", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "esc-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: esc\n    path: ${repoDir}\n`,
    );
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: repoDir,
        timestamp: new Date().toISOString(),
        message: {
          content: "\u001b[31mFAKE-ERROR\u001b[0m \u001b]0;hijack\u0007 normal text",
        },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(`SELECT topic FROM sessions WHERE uuid = ?`)
          .get(AUDIT_UUID_A) as { topic: string | null } | undefined;
        assert.ok(row?.topic, "topic should exist");
        assert.ok(
          !row!.topic!.includes("\u001b"),
          `raw ESC must not reach state.db; got: ${JSON.stringify(row!.topic)}`,
        );
        assert.match(row!.topic!, /normal text/);
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("H-4: message_count counts only user/assistant entries", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "count-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: count\n    path: ${repoDir}\n`,
    );
    const ts = new Date().toISOString();
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({ type: "summary", summary: "meta row" }),
      sessionLine({
        type: "user",
        cwd: repoDir,
        timestamp: ts,
        message: { content: "q" },
      }),
      sessionLine({ type: "assistant", timestamp: ts, message: { content: "a" } }),
      sessionLine({ type: "file-history-snapshot", snapshot: {} }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(`SELECT message_count FROM sessions WHERE uuid = ?`)
          .get(AUDIT_UUID_A) as { message_count: number } | undefined;
        assert.equal(row?.message_count, 2, "only user+assistant rows count");
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("logic M-4: session started in a repo SUBDIRECTORY maps to the repo", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "mono-repo");
    const subDir = join(repoDir, "packages", "web");
    await mkdir(subDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: mono\n    path: ${repoDir}\n`,
    );
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: subDir,
        timestamp: new Date().toISOString(),
        message: { content: "subdir session" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(`SELECT repo_name FROM sessions WHERE uuid = ?`)
          .get(AUDIT_UUID_A) as { repo_name: string | null } | undefined;
        assert.equal(row?.repo_name, "mono");
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("scan() — 2026-06-12 review regressions", () => {
  test("C-1: commit subject containing a TAB does not corrupt last_commit_at", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "tab-repo");
    await mkdir(repoDir, { recursive: true });
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf-8" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false"); // never the developer's signing setup
    await writeFile(join(repoDir, "f.txt"), "x");
    git("add", "f.txt");
    const commit = git("commit", "-q", "-m", "subject\twith\ttabs");
    assert.equal(commit.status, 0, `git commit failed: ${commit.stderr}`);

    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: tab\n    path: ${repoDir}\n`,
    );
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: false });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(
            `SELECT last_commit_at, last_commit_subject FROM repo_stats WHERE name = ?`,
          )
          .get("tab") as
          | { last_commit_at: string | null; last_commit_subject: string | null }
          | undefined;
        assert.ok(row, "repo_stats row should exist");
        assert.match(
          row!.last_commit_at ?? "",
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
          "last_commit_at must be a clean ISO timestamp, not a subject fragment",
        );
        assert.match(row!.last_commit_subject ?? "", /subject with tabs/);
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("C-4: a JSONL growing past 50MB keeps its row and stops re-parsing", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "big-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: big\n    path: ${repoDir}\n`,
    );
    const file = await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: repoDir,
        timestamp: new Date().toISOString(),
        message: { content: "indexed while small" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });

      // Grow past the limit WITHOUT writing 50MB: ftruncate extends the file
      // sparsely, so st.size crosses the threshold instantly.
      const oversize = 50 * 1024 * 1024 + 1;
      await ftruncate(file, oversize);
      await scan({ force: true, scanSessions: true });

      {
        const db = await openStateDb();
        try {
          const row = db
            .prepare(
              `SELECT topic, jsonl_size FROM sessions WHERE uuid = ?`,
            )
            .get(AUDIT_UUID_A) as
            | { topic: string | null; jsonl_size: number }
            | undefined;
          assert.ok(row, "oversized session must NOT be deleted — it is still resumable");
          assert.match(row!.topic ?? "", /indexed while small/, "last good parse is kept");
          assert.equal(row!.jsonl_size, oversize, "size must be stamped so the row reflects reality");
        } finally {
          db.close();
        }
      }

      // Third scan: mtime is unchanged since the touch, so the mtime cache
      // must skip the file instead of re-attempting the parse forever.
      const res3 = await scan({ force: true, scanSessions: true });
      assert.equal(res3.sessionsIndexed, 0, "no re-index loop for oversized files");
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("DA-3: repo registered via symlink claims sessions recorded under its realpath", async () => {
    const sb = await makeScanSandbox();
    const realDir = join(sb.home, "real-target");
    await mkdir(realDir, { recursive: true });
    const linkRepo = join(sb.home, "link-repo");
    await symlink(realDir, linkRepo);
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: sym\n    path: ${linkRepo}\n`,
    );
    // Real processes report a fully-resolved cwd (process.cwd() resolves
    // symlinks and macOS /var -> /private/var aliasing) — mimic that.
    const resolvedCwd = realpathSync(realDir);
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: resolvedCwd,
        timestamp: new Date().toISOString(),
        message: { content: "session under realpath" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(`SELECT repo_name FROM sessions WHERE uuid = ?`)
          .get(AUDIT_UUID_A) as { repo_name: string | null } | undefined;
        assert.equal(
          row?.repo_name,
          "sym",
          "resolver must match on the realpath of a symlinked repo root",
        );
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("scan() — advisory lock", () => {
  test("a fresh scan.lock makes the scan skip; a stale one is taken over", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "lock-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: lock\n    path: ${repoDir}\n`,
    );
    const cacheCcs = join(sb.xdgCache, "ccs");
    await mkdir(cacheCcs, { recursive: true });
    const lockPath = join(cacheCcs, "scan.lock");
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();

      // Fresh lock whose holder is running (another scan really in progress)
      // → skip, nothing scanned. The pid has to be a live one: a lock naming
      // a process that has gone is taken over at once, whatever its age.
      await writeFile(lockPath, `${process.pid} held\n`);
      const held = await scan({ force: true, scanSessions: true });
      assert.equal(held.lockSkipped, true);
      assert.equal(held.reposScanned, 0);

      // Stale lock (a scan that hung >5min ago) → taken over, scan proceeds,
      // and the lock is released afterwards.
      const oldSec = (Date.now() - 10 * 60 * 1000) / 1000;
      await utimes(lockPath, oldSec, oldSec);
      const taken = await scan({ force: true, scanSessions: true });
      assert.equal(taken.lockSkipped ?? false, false);
      assert.equal(taken.reposScanned, 1);
      assert.equal(existsSync(lockPath), false, "lock must be released");
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  // What the lock's first line says decides whether a fresh lock is honoured:
  // a scan that died with its terminal cannot remove its own lock, and making
  // every refresh in the next 5 minutes skip left the list visibly old.
  test("a fresh lock is honoured by what its holder is: gone → take over, anything else → skip", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "holder-repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: holder\n    path: ${repoDir}\n`,
    );
    const cacheCcs = join(sb.xdgCache, "ccs");
    await mkdir(cacheCcs, { recursive: true });
    const lockPath = join(cacheCcs, "scan.lock");
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      // A pid that is certainly gone: a child that has already been started,
      // ended and reaped. (The number can later be handed to some other
      // process, which is why a lock is only ever taken over, never trusted.)
      const gone = spawnSync(process.execPath, ["-e", ""]).pid;
      assert.ok(gone && gone > 0, "could not get a finished child's pid");
      const stamp = new Date().toISOString();
      const cases: Array<{ what: string; body: string; oldMs?: number; skip: boolean }> = [
        { what: "the holder has gone", body: `${gone} ${stamp}\n`, skip: false },
        { what: "the holder is running", body: `${process.pid} ${stamp}\n`, skip: true },
        { what: "nothing written yet", body: "", skip: true },
        { what: "no pid on the line", body: `held ${stamp}\n`, skip: true },
        { what: "pid 0", body: `0 ${stamp}\n`, skip: true },
        { what: "a negative pid", body: `-1 ${stamp}\n`, skip: true },
        { what: "a pid too large to be one", body: `99999999999999999999 ${stamp}\n`, skip: true },
        // Older than LOCK_STALE_MS: taken over even while its holder runs,
        // because a scan takes seconds, so 5 minutes means it is stuck.
        { what: "older than 5 min, holder running", body: `${process.pid} ${stamp}\n`, oldMs: 10 * 60 * 1000, skip: false },
      ];
      for (const c of cases) {
        await writeFile(lockPath, c.body);
        if (c.oldMs) {
          const sec = (Date.now() - c.oldMs) / 1000;
          await utimes(lockPath, sec, sec);
        }
        const res = await scan({ force: true, scanSessions: false });
        assert.equal(res.lockSkipped ?? false, c.skip, c.what);
        assert.equal(res.reposScanned, c.skip ? 0 : 1, c.what);
        assert.equal(
          existsSync(lockPath),
          c.skip,
          c.skip
            ? `${c.what}: another scan's lock must be left alone`
            : `${c.what}: the lock taken over must be released again`,
        );
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("scan() — audit M-3 remap", () => {
  test("session indexed before its repo existed is remapped on a later scan", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "late-repo");
    const otherDir = join(sb.home, "other-repo");
    await mkdir(repoDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    // First scan: repos.yml registers an UNRELATED sibling (not an ancestor of
    // repoDir), so the session under repoDir lands with repo_name = NULL.
    await writeFile(
      sb.reposYml,
      `version: 1\nrepos:\n  - name: other\n    path: ${otherDir}\n`,
    );
    await writeSession(sb, AUDIT_UUID_A, [
      sessionLine({
        type: "user",
        cwd: repoDir,
        timestamp: new Date().toISOString(),
        message: { content: "orphan session" },
      }),
    ]);
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { scan } = await freshScan();
      await scan({ force: true, scanSessions: true });
      {
        const db = await openStateDb();
        try {
          const row = db
            .prepare(`SELECT repo_name FROM sessions WHERE uuid = ?`)
            .get(AUDIT_UUID_A) as { repo_name: string | null } | undefined;
          assert.equal(row?.repo_name, null, "should start unmapped");
        } finally {
          db.close();
        }
      }

      // Register the repo and rescan. The JSONL mtime is unchanged (skip path),
      // so the remap pass must claim the previously-NULL session.
      await writeFile(
        sb.reposYml,
        `version: 1\nrepos:\n  - name: late\n    path: ${repoDir}\n`,
      );
      await scan({ force: true, scanSessions: true });
      const db = await openStateDb();
      try {
        const row = db
          .prepare(`SELECT repo_name FROM sessions WHERE uuid = ?`)
          .get(AUDIT_UUID_A) as { repo_name: string | null } | undefined;
        assert.equal(row?.repo_name, "late", "remap must claim orphan session");
      } finally {
        db.close();
      }
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// defaults.ui: one look since v0.6.0 — nothing stored, no --print-ui
// ---------------------------------------------------------------------------

describe("scan() — defaults.ui", () => {
  test("stores no ui and returns none; --print-ui prints nothing; --print-settings prints update_check only", async () => {
    const sb = await makeScanSandbox();
    const repoDir = join(sb.home, "proj");
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      sb.reposYml,
      `version: 1\ndefaults:\n  ui: classic\n  update_check: false\nrepos:\n  - name: proj\n    path: ${repoDir}\n`,
    );
    const env = {
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_CMD: undefined,
      CCR_CMD: undefined,
    };
    const restore = applyEnv(env);
    try {
      const { scan } = await freshScan();
      // The classic warning is the loader's; the scan itself goes on.
      const res = await scan({ force: true, scanSessions: false, quietConfig: true });
      assert.equal("ui" in res, false, "ScanResult carries no ui");
      assert.equal(res.updateCheck, false);
      const { openDb, getMeta } = await import("../bin/ccs-db.ts");
      const h = openDb(join(sb.xdgCache, "ccs", "state.db"), { readonly: true, skipMigrate: true });
      try {
        assert.equal(getMeta(h.db, "defaults_ui"), null, "no ui in meta");
        assert.equal(getMeta(h.db, "defaults_update_check"), "off");
      } finally {
        h.close();
      }

      const cli = (args: string[]) =>
        spawnSync(process.execPath, [new URL("../bin/ccs-scan.ts", import.meta.url).pathname, ...args], {
          encoding: "utf-8",
          env: { ...process.env, HOME: sb.home, XDG_CONFIG_HOME: sb.xdgConfig, XDG_CACHE_HOME: sb.xdgCache },
        });
      const classicWarning =
        "[ccs] defaults.ui: classic was removed in v0.6.0; ccs opens the simple look (ignored)";
      // --print-ui is gone: no ui= line, the scan still runs.
      const printed = cli(["--quiet", "--no-sessions", "--print-ui"]);
      assert.equal(printed.status, 0, printed.stderr);
      assert.equal(printed.stdout, "");
      // --print-settings: exactly one line, update_check only (no ui=).
      const settings = cli(["--quiet", "--no-sessions", "--print-settings"]);
      assert.equal(settings.status, 0, settings.stderr);
      assert.equal(settings.stdout, "update_check=off\n");
      // The launcher's load warns once about classic, on stderr.
      assert.equal(settings.stderr.split(classicWarning).length - 1, 1, settings.stderr);
      // Without a flag ccs-scan keeps stdout empty, as before.
      const quiet = cli(["--quiet", "--no-sessions"]);
      assert.equal(quiet.status, 0, quiet.stderr);
      assert.equal(quiet.stdout, "");
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});
