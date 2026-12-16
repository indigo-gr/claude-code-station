#!/usr/bin/env node
/**
 * ccs-scan.ts - Parallel repository scan engine for ccs v0.2.0
 *
 * Responsibilities:
 *   A. Sync repos.yml -> DB (repos table + meta defaults)
 *   B. Parallel repo_stats scan with TTL-based invalidation, git/workspace data
 *   C. CLI entrypoint with --force / --no-sessions / --quiet flags
 *
 * Session indexing (~/.claude/projects/) lives in ccs-scan-sessions.ts
 * (review A-4); scan() orchestrates it BEFORE the repo pass (audit C-1).
 *
 * Source of truth: docs/design/sqlite-schema.md
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, readdir, realpath, stat } from "node:fs/promises";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";

import { loadConfig, getPaths, type RepoEntry } from "./ccs-config.ts";
import {
  openDb,
  upsertRepo,
  getAllRepos,
  deleteReposNotIn,
  setMeta,
  type RepoRow,
} from "./ccs-db.ts";
import { maskSecrets } from "./ccs-secrets.ts";
import { linesForTerminal, stripControlChars, textForTerminal } from "./ccs-sanitize.ts";
import { nowIso } from "./ccs-utils.ts";
import { scanSessions } from "./ccs-scan-sessions.ts";
import { pathToFileURL } from "node:url";
import { t } from "./ccs-i18n.ts";

const execFileP = promisify(execFile);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ScanOptions {
  force?: boolean;
  ttlSeconds?: number;
  parallelism?: number;
  scanSessions?: boolean;
  /**
   * The machine interface's scan (`ccs sessions`): repos.yml is read without
   * scaffolding (no template, no README; only the cache dir) and its
   * warnings are not printed.
   */
  quietConfig?: boolean;
}

export interface ScanResult {
  reposScanned: number;
  reposSkipped: number;
  reposErrored: number;
  sessionsIndexed: number;
  sessionsSkipped: number;
  durationMs: number;
  /** True when another scan held the advisory lock and this run did nothing. */
  lockSkipped?: boolean;
  /** repos.yml `defaults.update_check` (set even when lock-skipped). */
  updateCheck?: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TTL_SECONDS = 10;
const DEFAULT_PARALLELISM = 8;
const GIT_TIMEOUT_MS = 5000;
const MAX_FIRST_LINE_LEN = 100;
const PREVIEW_FILE_LIMIT = 10;

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

const SAFE_GIT_ARGS = [
  "--no-optional-locks",
  "-c",
  "diff.autoRefreshIndex=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
];

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string } | null> {
  try {
    // A repo's own .git/config can name programs. These are the ones a scan
    // would run: an fsmonitor, and the post-index-change hook when status or
    // diff rewrites the index. A scan only reads, so neither rewrites it.
    const res = await execFileP("git", [...SAFE_GIT_ARGS, ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: res.stdout, stderr: res.stderr };
  } catch {
    return null;
  }
}

/** Simple semaphore for bounded parallelism. */
function makeLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= limit) return;
    const run = queue.shift();
    if (run) {
      active++;
      run();
    }
  };
  return async function <T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      };
      queue.push(run);
      next();
    });
  };
}

// ---------------------------------------------------------------------------
// A. repos.yml -> DB sync
// ---------------------------------------------------------------------------

function syncReposToDb(
  db: Database.Database,
  entries: RepoEntry[],
): void {
  const tx = db.transaction(() => {
    entries.forEach((r, i) => {
      upsertRepo(db, {
        name: r.name,
        path: r.path,
        description: r.description,
        command: r.command,
        cwd: r.cwd && r.cwd !== r.path ? r.cwd : null,
        tags_json: JSON.stringify(r.tags),
        icon: r.icon,
        disabled: r.disabled ? 1 : 0,
        scan_enabled: r.scan ? 1 : 0,
        label: r.label,
        // 0 = not pinned; otherwise where the entry comes in repos.yml, which
        // is the order the list puts the pinned rows in (ccs-db RepoRow).
        pin: r.pin ? i + 1 : 0,
        custom_json: JSON.stringify(r.custom),
        config_hash: r.configHash,
      });
    });
    deleteReposNotIn(
      db,
      entries.map((e) => e.name),
    );
  });
  tx();
}

// ---------------------------------------------------------------------------
// B. Per-repo scan
// ---------------------------------------------------------------------------

interface PreviewFile {
  filename: string;
  size: number;
  mtime: string;
  first_line: string | null;
}

interface RepoStatsRow {
  name: string;
  is_git: 0 | 1;
  branch: string | null;
  last_commit_hash: string | null;
  last_commit_subject: string | null;
  last_commit_at: string | null;
  uncommitted_files: number;
  uncommitted_insertions: number;
  uncommitted_deletions: number;
  handoff_count: number;
  pending_count: number;
  claude_room_latest: string | null;
  claude_room_latest_at: string | null;
  session_count_total: number;
  session_last_at: string | null;
  scanned_at: string;
  scan_duration_ms: number;
  scan_error: string | null;
}

// Only the first line is ever displayed, so reading whole files (which can be
// large walkthrough docs) is wasted I/O — read just the head of the file.
const FIRST_LINE_READ_BYTES = 4096;

async function readFirstLine(filePath: string): Promise<string | null> {
  let fh;
  try {
    fh = await open(filePath, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(FIRST_LINE_READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, FIRST_LINE_READ_BYTES, 0);
    const text = buf.subarray(0, bytesRead).toString("utf-8");
    return text.split("\n", 1)[0] ?? "";
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** A symlink is followed only when it ends up inside the repo. */
async function realPathInside(path: string, realRoot: string): Promise<string | null> {
  const real = await realpath(path);
  return real === realRoot || real.startsWith(`${realRoot}/`) ? real : null;
}

async function listDirPreview(
  dirPath: string,
  repoPath: string,
): Promise<{ count: number; previews: PreviewFile[] }> {
  if (!existsSync(dirPath)) return { count: 0, previews: [] };
  let entries: string[];
  let realRoot: string;
  try {
    realRoot = await realpath(repoPath);
    if ((await realPathInside(dirPath, realRoot)) === null) {
      return { count: 0, previews: [] };
    }
    entries = await readdir(dirPath);
  } catch {
    return { count: 0, previews: [] };
  }
  const visible = entries.filter((n) => !n.startsWith("."));

  const results = await Promise.all(
    visible.map(async (name): Promise<PreviewFile | null> => {
      try {
        const full = await realPathInside(join(dirPath, name), realRoot);
        if (full === null) return null;
        const st = await stat(full);
        if (!st.isFile()) return null;
        const line = await readFirstLine(full);
        const firstLine =
          line === null
            ? null
            : stripControlChars(maskSecrets(line)).slice(0, MAX_FIRST_LINE_LEN);
        return {
          filename: name,
          size: st.size,
          mtime: new Date(st.mtimeMs).toISOString(),
          first_line: firstLine,
        };
      } catch {
        return null;
      }
    }),
  );
  const statted = results.filter((p): p is PreviewFile => p !== null);

  statted.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  return {
    count: statted.length,
    previews: statted.slice(0, PREVIEW_FILE_LIMIT),
  };
}

async function getClaudeRoomLatest(
  roomDir: string,
): Promise<{ path: string | null; mtime: string | null }> {
  if (!existsSync(roomDir)) return { path: null, mtime: null };
  let entries: string[];
  try {
    entries = await readdir(roomDir);
  } catch {
    return { path: null, mtime: null };
  }
  let latest: { name: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    try {
      const st = await stat(join(roomDir, name));
      if (!st.isFile()) continue;
      if (!latest || st.mtimeMs > latest.mtimeMs) {
        latest = { name, mtimeMs: st.mtimeMs };
      }
    } catch {
      // skip
    }
  }
  if (!latest) return { path: null, mtime: null };
  return {
    path: join(roomDir, latest.name),
    mtime: new Date(latest.mtimeMs).toISOString(),
  };
}

interface GitInfo {
  branch: string | null;
  last_commit_hash: string | null;
  last_commit_subject: string | null;
  last_commit_at: string | null;
  uncommitted_files: number;
  uncommitted_insertions: number;
  uncommitted_deletions: number;
}

/**
 * The git values of one repository, from its top folder: status (branch and
 * changed files), the last commit and the line counts, run side by side.
 */
async function readGitInfo(top: string): Promise<GitInfo> {
  const info: GitInfo = {
    branch: null,
    last_commit_hash: null,
    last_commit_subject: null,
    last_commit_at: null,
    uncommitted_files: 0,
    uncommitted_insertions: 0,
    uncommitted_deletions: 0,
  };
  const [status, log, shortstat] = await Promise.all([
    // v2 with --branch: the branch line and one line per changed path — the
    // lines `status --porcelain` gives, and `branch --show-current`'s name
    // ("(detached)" there is no branch, as an empty answer was).
    runGit(top, ["status", "--porcelain=v2", "--branch", "--no-ahead-behind"]),
    // NUL separators (%x00), not tabs: a commit subject can legally contain
    // a literal TAB, which would shift the split and persist subject
    // fragments into last_commit_at (review C-1). Git forbids NUL in commit
    // messages, so the field boundaries are unambiguous.
    runGit(top, ["log", "-1", "--format=%H%x00%s%x00%cI"]),
    // shortstat needs HEAD; may fail on "no commits yet" -> leave zeros
    runGit(top, ["diff", "--shortstat", "HEAD"]),
  ]);
  if (status) {
    let files = 0;
    for (const l of status.stdout.split("\n")) {
      if (l.length === 0) continue;
      if (l.startsWith("# branch.head ")) {
        const head = l.slice("# branch.head ".length).trim();
        // Branch names land in fzf badges (--ansi) — strip control chars so a
        // hostile branch name cannot smuggle terminal escapes (audit NEW-1).
        if (head && head !== "(detached)") info.branch = stripControlChars(head) || null;
        continue;
      }
      if (l.startsWith("#")) continue;
      files++;
    }
    info.uncommitted_files = files;
  }
  if (log && log.stdout.trim()) {
    const [hash, subject, at] = log.stdout.trim().split("\0");
    info.last_commit_hash = hash ?? null;
    // Mask before persisting: a developer could accidentally commit a
    // secret in a commit message subject, and we must not replicate it
    // into state.db (even though the file is mode 0600). Control chars
    // are stripped because the subject is rendered in the preview pane.
    info.last_commit_subject = subject ? stripControlChars(maskSecrets(subject)) : null;
    info.last_commit_at = at ?? null;
  }
  if (shortstat && shortstat.stdout.trim()) {
    const text = shortstat.stdout;
    const ins = /(\d+) insertion/.exec(text);
    const del = /(\d+) deletion/.exec(text);
    // \d+ guarantees a numeric capture today; Number.isFinite guards the
    // DB write in case the regex is ever loosened (audit logic L-1).
    if (ins) {
      const n = parseInt(ins[1], 10);
      if (Number.isFinite(n)) info.uncommitted_insertions = n;
    }
    if (del) {
      const n = parseInt(del[1], 10);
      if (Number.isFinite(n)) info.uncommitted_deletions = n;
    }
  }
  return info;
}

async function scanOneRepo(
  db: Database.Database,
  repo: RepoRow,
  opts: { preserveSessionAgg: boolean; gitByTop: Map<string, Promise<GitInfo>> },
): Promise<void> {
  const start = Date.now();
  const stats: RepoStatsRow = {
    name: repo.name,
    is_git: 0,
    branch: null,
    last_commit_hash: null,
    last_commit_subject: null,
    last_commit_at: null,
    uncommitted_files: 0,
    uncommitted_insertions: 0,
    uncommitted_deletions: 0,
    handoff_count: 0,
    pending_count: 0,
    claude_room_latest: null,
    claude_room_latest_at: null,
    session_count_total: 0,
    session_last_at: null,
    scanned_at: nowIso(),
    scan_duration_ms: 0,
    scan_error: null,
  };

  let handoffPreviews: PreviewFile[] = [];
  let pendingPreviews: PreviewFile[] = [];

  try {
    if (!existsSync(repo.path)) {
      throw new Error(`path not found: ${repo.path}`);
    }

    // --- Git data (all best-effort) ---
    // One rev-parse per entry; the rest once per git repository (several
    // entries — a group's member folders — often sit in one), shared
    // through gitByTop. Run in the top folder: status, diff and log answer
    // for the whole repository from any folder in it, so the values are the
    // same as when each entry ran them itself.
    const top = await runGit(repo.path, [
      "rev-parse",
      "--is-inside-work-tree",
      "--show-toplevel",
    ]);
    const topLines = top ? top.stdout.split("\n") : [];
    if (topLines[0]?.trim() === "true" && topLines[1]) {
      stats.is_git = 1;
      const topDir = topLines[1];
      let info = opts.gitByTop.get(topDir);
      if (!info) {
        info = readGitInfo(topDir);
        opts.gitByTop.set(topDir, info);
      }
      const g = await info;
      stats.branch = g.branch;
      stats.last_commit_hash = g.last_commit_hash;
      stats.last_commit_subject = g.last_commit_subject;
      stats.last_commit_at = g.last_commit_at;
      stats.uncommitted_files = g.uncommitted_files;
      stats.uncommitted_insertions = g.uncommitted_insertions;
      stats.uncommitted_deletions = g.uncommitted_deletions;
    }

    // --- Workspace dirs ---
    const handoff = await listDirPreview(join(repo.path, "handoff"), repo.path);
    stats.handoff_count = handoff.count;
    handoffPreviews = handoff.previews;

    const pending = await listDirPreview(join(repo.path, "pendings"), repo.path);
    stats.pending_count = pending.count;
    pendingPreviews = pending.previews;

    const room = await getClaudeRoomLatest(join(repo.path, "claude-room"));
    stats.claude_room_latest = room.path;
    stats.claude_room_latest_at = room.mtime;
  } catch (err) {
    // Mask before persisting AND before logging: git subprocess errors can
    // contain remote URLs with embedded credentials
    // (an https remote whose userinfo part holds a user and a token).
    const errMsg = err instanceof Error ? err.message : String(err);
    const maskedErr = maskSecrets(errMsg);
    stats.scan_error = maskedErr;
    // repo.name is a repos.yml value, kept as written everywhere it is a
    // key, so here it is escaped down to one inert word; git's own message
    // may be several lines and keeps them.
    process.stderr.write(
      `[ccs-scan] ${textForTerminal(repo.name)}: ${linesForTerminal(maskedErr)}\n`,
    );
  }

  stats.scan_duration_ms = Date.now() - start;

  // --- Single transaction: aggregate sessions + upsert stats + previews ---
  const tx = db.transaction(() => {
    // Sessions aggregation INSIDE the write transaction (backlog: COUNT(*)
    // outside tx): a concurrent ccs process committing session changes
    // between this read and the upsert below would persist a stale count.
    // better-sqlite3 statements are synchronous, so the read is atomic with
    // the write here.
    //
    // When this scan skipped the sessions pass (--no-sessions), the sessions
    // table may be stale or empty; recomputing from it would rewind the
    // aggregates (audit logic H-1). Carry the previous repo_stats values
    // forward instead. scan() runs scanSessions BEFORE this point in the
    // normal path (audit C-1), so the recompute sees fresh data.
    if (opts.preserveSessionAgg) {
      const prev = db
        .prepare(
          `SELECT session_count_total, session_last_at
           FROM repo_stats WHERE name = ?`,
        )
        .get(repo.name) as
        | { session_count_total: number; session_last_at: string | null }
        | undefined;
      stats.session_count_total = prev?.session_count_total ?? 0;
      stats.session_last_at = prev?.session_last_at ?? null;
    } else {
      const sessRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt, MAX(last_activity_at) AS last_at
           FROM sessions WHERE repo_name = ?`,
        )
        .get(repo.name) as { cnt: number; last_at: string | null };
      stats.session_count_total = sessRow?.cnt ?? 0;
      stats.session_last_at = sessRow?.last_at ?? null;
    }

    db.prepare(
      `INSERT INTO repo_stats (
         name, is_git, branch, last_commit_hash, last_commit_subject,
         last_commit_at, uncommitted_files, uncommitted_insertions,
         uncommitted_deletions, handoff_count, pending_count,
         claude_room_latest, claude_room_latest_at,
         session_count_total, session_last_at,
         scanned_at, scan_duration_ms, scan_error
       ) VALUES (
         @name, @is_git, @branch, @last_commit_hash, @last_commit_subject,
         @last_commit_at, @uncommitted_files, @uncommitted_insertions,
         @uncommitted_deletions, @handoff_count, @pending_count,
         @claude_room_latest, @claude_room_latest_at,
         @session_count_total, @session_last_at,
         @scanned_at, @scan_duration_ms, @scan_error
       )
       ON CONFLICT(name) DO UPDATE SET
         is_git = excluded.is_git,
         branch = excluded.branch,
         last_commit_hash = excluded.last_commit_hash,
         last_commit_subject = excluded.last_commit_subject,
         last_commit_at = excluded.last_commit_at,
         uncommitted_files = excluded.uncommitted_files,
         uncommitted_insertions = excluded.uncommitted_insertions,
         uncommitted_deletions = excluded.uncommitted_deletions,
         handoff_count = excluded.handoff_count,
         pending_count = excluded.pending_count,
         claude_room_latest = excluded.claude_room_latest,
         claude_room_latest_at = excluded.claude_room_latest_at,
         session_count_total = excluded.session_count_total,
         session_last_at = excluded.session_last_at,
         scanned_at = excluded.scanned_at,
         scan_duration_ms = excluded.scan_duration_ms,
         scan_error = excluded.scan_error`,
    ).run(stats);

    db.prepare(`DELETE FROM handoff_files WHERE repo_name = ?`).run(
      repo.name,
    );
    db.prepare(`DELETE FROM pending_items WHERE repo_name = ?`).run(
      repo.name,
    );

    const hInsert = db.prepare(
      `INSERT INTO handoff_files (repo_name, filename, size, mtime, first_line)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const p of handoffPreviews) {
      hInsert.run(repo.name, p.filename, p.size, p.mtime, p.first_line);
    }
    const pInsert = db.prepare(
      `INSERT INTO pending_items (repo_name, filename, size, mtime, first_line)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const p of pendingPreviews) {
      pInsert.run(repo.name, p.filename, p.size, p.mtime, p.first_line);
    }
  });
  tx();
}

interface ReposScanSummary {
  scanned: number;
  skipped: number;
  errored: number;
}

async function scanAllRepos(
  db: Database.Database,
  opts: {
    force: boolean;
    ttlSeconds: number;
    parallelism: number;
    preserveSessionAgg: boolean;
  },
): Promise<ReposScanSummary> {
  const allRepos = getAllRepos(db).filter(
    (r) => r.disabled === 0 && r.scan_enabled === 1,
  );

  // TTL check: read existing scanned_at per repo
  const ttlMs = opts.ttlSeconds * 1000;
  const nowMs = Date.now();
  const skipSet = new Set<string>();
  if (!opts.force) {
    const rows = db
      .prepare(`SELECT name, scanned_at FROM repo_stats`)
      .all() as Array<{ name: string; scanned_at: string }>;
    for (const r of rows) {
      const t = Date.parse(r.scanned_at);
      if (!isNaN(t) && nowMs - t < ttlMs) skipSet.add(r.name);
    }
  }

  // The slowest last time first, so one slow repository does not start
  // last and keep the whole scan waiting (repo_stats.scan_duration_ms).
  const lastMs = new Map<string, number>();
  for (const r of db.prepare(`SELECT name, scan_duration_ms FROM repo_stats`).all() as Array<{
    name: string;
    scan_duration_ms: number | null;
  }>) {
    lastMs.set(r.name, r.scan_duration_ms ?? 0);
  }
  const toScan = allRepos
    .filter((r) => !skipSet.has(r.name))
    .sort((a, b) => (lastMs.get(b.name) ?? 0) - (lastMs.get(a.name) ?? 0));
  const limit = makeLimiter(opts.parallelism);
  const gitByTop = new Map<string, Promise<GitInfo>>();

  const results = await Promise.allSettled(
    toScan.map((r) =>
      limit(() =>
        scanOneRepo(db, r, { preserveSessionAgg: opts.preserveSessionAgg, gitByTop }),
      ),
    ),
  );

  let errored = 0;
  for (const res of results) {
    if (res.status === "rejected") {
      errored++;
      process.stderr.write(
        `[ccs-scan] unexpected rejection: ${linesForTerminal(String(res.reason))}\n`,
      );
    }
  }

  return {
    scanned: toScan.length,
    skipped: skipSet.size,
    errored,
  };
}

// ---------------------------------------------------------------------------
// Advisory scan lock
// ---------------------------------------------------------------------------

// Two concurrent scans (Ctrl-R right after `ccs --refresh`, or two terminals)
// can race on the sessions DELETE-not-in cleanup and the repo_stats writes
// (backlog: concurrent scan race / original H3). WAL keeps the DB consistent,
// but the UX race ("session disappears for one reload") is real — so a second
// scan simply skips while the first holds the lock.
const LOCK_STALE_MS = 5 * 60 * 1000; // scans run in seconds; 5min = crashed

/**
 * Whether the process a lock names is gone: a scan killed half way (its terminal
 * was closed) cannot remove its lock, and waiting out LOCK_STALE_MS would leave
 * every list opened meanwhile on the old cache. A lock with no pid to read (its
 * writer has only just created it) and a pid that is alive, even another
 * user's, count as held.
 */
function lockHolderGone(lockPath: string): boolean {
  const pid = Number(/^(\d+) /.exec(readFileSync(lockPath, "utf-8"))?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0: only asks whether it is there
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function acquireScanLock(cacheDir: string): (() => void) | null {
  const lockPath = join(cacheDir, "scan.lock");
  // Two attempts: the second runs only after removing a dead or stale lock. If yet
  // another process wins the recreate race in between, its lock is fresh and
  // we correctly yield.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx"); // O_EXCL — fails when held
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // already gone (stale takeover by a later process) — nothing to do
        }
      };
    } catch {
      try {
        const st = statSync(lockPath);
        const stale = Date.now() - st.mtimeMs > LOCK_STALE_MS;
        if (!stale && !lockHolderGone(lockPath)) return null; // held
        unlinkSync(lockPath); // a crashed or killed scan's — take over
      } catch {
        // lock vanished between open and stat — loop and retry the create
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

export async function scan(opts: ScanOptions = {}): Promise<ScanResult> {
  const started = Date.now();
  const force = opts.force ?? false;
  const ttlSeconds = opts.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const parallelism = opts.parallelism ?? DEFAULT_PARALLELISM;
  const scanSessionsFlag = opts.scanSessions ?? true;

  // loadConfig() runs ensureConfigDir() (or, quiet, creates the cache dir),
  // so cacheDir exists before the lock.
  const config = opts.quietConfig
    ? loadConfig({ scaffold: false, sink: () => {} })
    : loadConfig();
  const paths = getPaths();

  const releaseLock = acquireScanLock(paths.cacheDir);
  if (!releaseLock) {
    process.stderr.write(
      `${t("scan_locked")}\n`,
    );
    return {
      reposScanned: 0,
      reposSkipped: 0,
      reposErrored: 0,
      sessionsIndexed: 0,
      sessionsSkipped: 0,
      durationMs: Date.now() - started,
      lockSkipped: true,
      updateCheck: config.settings.updateCheck,
    };
  }

  // A DB that cannot open must not leave the lock behind: every later scan
  // would say "another scan is in progress" and hide the real error.
  let handle: ReturnType<typeof openDb>;
  try {
    handle = openDb(paths.stateDb);
  } catch (err) {
    releaseLock();
    throw err;
  }

  try {
    syncReposToDb(handle.db, config.repos);
    // Persist the resolved launch-command fallback (defaults.command >
    // CCS_CMD > "claude") so ccs-list can apply the same chain to sessions
    // that map to no repo (review A-8). Validated at load time (review A-6).
    setMeta(handle.db, "defaults_command", config.defaults.command);
    // repos.yml `defaults.update_check`, for the `ccs --no-scan` path
    // (bin/ccs reads it back through `ccs-list --print-settings` when no scan
    // ran this launch).
    setMeta(handle.db, "defaults_update_check", config.settings.updateCheck ? "on" : "off");
    // repos.yml `defaults.hide_sessions_under`, for the list (which never
    // parses repos.yml itself, to stay fast): a change takes effect from the
    // next launch, like defaults_update_check.
    setMeta(handle.db, "defaults_hide_sessions_under", JSON.stringify(config.settings.hideSessionsUnder));
    // Order matters (audit C-1): scanOneRepo aggregates session counts FROM
    // the sessions table, so sessions must be refreshed first — otherwise
    // repo_stats lags one full scan behind (all repos showed "💤 未使用" on a
    // fresh DB until the second --refresh).
    let sessionsIndexed = 0;
    let sessionsSkipped = 0;
    if (scanSessionsFlag) {
      const s = await scanSessions(handle.db);
      sessionsIndexed = s.indexed;
      sessionsSkipped = s.skipped;
    }

    const repoSummary = await scanAllRepos(handle.db, {
      force,
      ttlSeconds,
      parallelism,
      preserveSessionAgg: !scanSessionsFlag,
    });

    return {
      reposScanned: repoSummary.scanned,
      reposSkipped: repoSummary.skipped,
      reposErrored: repoSummary.errored,
      sessionsIndexed,
      sessionsSkipped,
      durationMs: Date.now() - started,
      updateCheck: config.settings.updateCheck,
    };
  } finally {
    handle.close();
    releaseLock();
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): {
  force: boolean;
  noSessions: boolean;
  quiet: boolean;
  printSettings: boolean;
} {
  return {
    force: argv.includes("--force"),
    noSessions: argv.includes("--no-sessions"),
    quiet: argv.includes("--quiet"),
    printSettings: argv.includes("--print-settings"),
  };
}

/**
 * Exit status plus the stdout text to flush before exiting.
 * `--print-settings` prints `update_check=<on|off>` (the only stdout output
 * ccs-scan has): bin/ccs runs the pre-scan anyway, so the launcher learns the
 * setting without paying for one more Node start on every launch.
 */
async function main(): Promise<{ code: number; out: string }> {
  const args = parseArgs(process.argv.slice(2));
  try {
    const res = await scan({
      force: args.force,
      scanSessions: !args.noSessions,
    });
    if (!args.quiet) {
      const secs = (res.durationMs / 1000).toFixed(1);
      process.stderr.write(
        `[ccs-scan] ${res.reposScanned} repos scanned ` +
          `(${res.reposSkipped} skipped, ${res.reposErrored} errors), ` +
          `${res.sessionsIndexed} sessions indexed ` +
          `(${res.sessionsSkipped} cached) in ${secs}s\n`,
      );
    }
    // --print-settings: `update_check=` (bin/ccs's pre-scan).
    const out = args.printSettings
      ? `update_check=${res.updateCheck === false ? "off" : "on"}\n`
      : "";
    return { code: 0, out };
  } catch (err) {
    process.stderr.write(
      `[ccs-scan] fatal: ${linesForTerminal(err instanceof Error ? err.message : String(err))}\n`,
    );
    return { code: 1, out: "" };
  }
}

// pathToFileURL, not `file://${argv[1]}`: a folder with a space (or any
// character a URL escapes) in its name would never match.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    ({ code, out }) => {
      // Exit only after stdout drained: pipe writes are async on macOS, and
      // bin/ccs reads this line through a pipe (see ccs-list's EPIPE note).
      if (out) process.stdout.write(out, () => process.exit(code));
      else process.exit(code);
    },
    (err) => {
      process.stderr.write(
        `[ccs-scan] fatal: ${linesForTerminal(err instanceof Error ? err.message : String(err))}\n`,
      );
      process.exit(1);
    },
  );
}
