/**
 * ccs-scan-sessions.ts — Session indexing for the ccs scan engine.
 *
 * Extracted from ccs-scan.ts (review A-4): walks ~/.claude/projects/,
 * parses session JSONL files with mtime-based caching, resolves each
 * session's cwd to a registered repo, and keeps the sessions table in sync
 * (upsert / delete-missing / remap-unmapped).
 *
 * ccs-scan.ts owns orchestration (repos.yml sync, repo_stats scan, CLI) and
 * calls scanSessions() BEFORE the repo pass so repo_stats aggregates see
 * fresh session data (audit C-1).
 *
 * Source of truth: docs/design/sqlite-schema.md
 */

import { type Dirent, closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import type Database from "better-sqlite3";

import { getAllRepos, type RepoRow } from "./ccs-db.ts";
import { maskSecrets } from "./ccs-secrets.ts";
import {
  linesForTerminal,
  sanitizeSessionCwd,
  stripControlChars,
  textForTerminal,
} from "./ccs-sanitize.ts";
import { extractText, nowIso, MAX_JSONL_SIZE, UUID_RE } from "./ccs-utils.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_TOPIC_LEN = 200;
const MAX_SUMMARY_LEN = 1000;
const SUMMARY_RE =
  /<!--\s*ECC:SUMMARY:START\s*-->([\s\S]*?)<!--\s*ECC:SUMMARY:END\s*-->/;
const SUMMARY_START_RE = /<!--\s*ECC:SUMMARY:START\s*-->/;

// ---------------------------------------------------------------------------
// JSONL parsing (from the top, or on from where the last scan stopped)
// ---------------------------------------------------------------------------

export interface SessionParseResult {
  uuid: string;
  project_dir: string;
  cwd: string;
  branch: string | null;
  started_at: string;
  last_activity_at: string;
  message_count: number;
  topic: string | null;
  summary: string | null;
  jsonl_size: number;
  jsonl_mtime: string;
  /** Where reading stopped and what going on needs (sessions.scan_state). */
  scan_state: string;
}

/**
 * What a scan keeps to read a session file on from where it stopped
 * (sessions.scan_state, JSON). Values found once never change (cwd, branch,
 * the first user text, the summary), so only "found or not" is kept; the
 * values themselves are the row's columns. A file that shrank, was replaced
 * (another inode), changed before `off`, or whose summary block is still
 * open is read from the top again — the result is always what a read from
 * the top gives.
 */
export interface ScanState {
  v: 1;
  /** Bytes read and taken: the next read starts here (a line start, or EOF). */
  off: number;
  /** The file's size when read (the row's jsonl_size at that time). */
  size: number;
  ino: number;
  /** The byte at off - 1 (-1 when off is 0). */
  last: number;
  /** sha1 of the first min(off, 4096) bytes. */
  head: string;
  cwd: boolean;
  branch: boolean;
  user: boolean;
  /** An ECC:SUMMARY:START with no END after it yet (and no summary). */
  open: boolean;
  /** Earliest and latest timestamp seen ("" for none). */
  first: string;
  latest: string;
  count: number;
}

const HEAD_BYTES = 4096;

/** The row's columns a read on from scan_state starts with. */
export interface SessionCarry {
  cwd: string;
  branch: string | null;
  topic: string | null;
  summary: string | null;
}

export function readScanState(raw: string | null | undefined): ScanState | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<ScanState>;
    if (s.v !== 1) return null;
    for (const k of ["off", "size", "ino", "last", "count"] as const) {
      if (typeof s[k] !== "number" || !Number.isFinite(s[k])) return null;
    }
    for (const k of ["cwd", "branch", "user", "open"] as const) {
      if (typeof s[k] !== "boolean") return null;
    }
    for (const k of ["head", "first", "latest"] as const) {
      if (typeof s[k] !== "string") return null;
    }
    return s as ScanState;
  } catch {
    return null;
  }
}

function sha1(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex");
}

function readRange(fd: number, from: number, to: number): Buffer {
  const len = Math.max(0, to - from);
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, from + got);
    if (n === 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

/** The first user text as the topic keeps it (before masking). */
function userText(entry: Record<string, unknown>): string {
  if (entry.type !== "user" || !entry.message || typeof entry.message !== "object") return "";
  const raw = extractText((entry.message as { content?: unknown }).content);
  if (!raw || raw.includes("[Request interrupted by user")) return "";
  return raw
    .replace(/<[a-z_-]+>[\s\S]*?<\/[a-z_-]+>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse a session JSONL file, from the top or on from `prev` (the row's
 * scan_state and columns). `size` and `ino` come from the caller's stat;
 * bytes written after it are left for the next scan. Synchronous: the scan
 * runs the whole pass in one write transaction.
 */
export function parseSessionJsonl(
  filePath: string,
  projectDir: string,
  size: number,
  mtimeIso: string,
  ino = 0,
  prev?: { state: ScanState | null; carry: SessionCarry } | null,
): SessionParseResult | null {
  const fileBase = basename(filePath).replace(/\.jsonl$/, "");
  if (!UUID_RE.test(fileBase)) return null;
  if (size === 0 || size > MAX_JSONL_SIZE) return null;

  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return null;
  }
  try {
    // Go on from the last read only when the file is the same one, has only
    // grown, and still holds what was read (the byte before `off` and the
    // head). Anything else reads from the top.
    let st = prev?.state ?? null;
    if (st) {
      const ok =
        st.size <= size &&
        st.off <= size &&
        st.ino === ino &&
        !st.open &&
        (st.off === 0 ? st.last === -1 : readRange(fd, st.off - 1, st.off)[0] === st.last) &&
        sha1(readRange(fd, 0, Math.min(st.off, HEAD_BYTES))) === st.head;
      if (!ok) st = null;
    }
    const from = st ? st.off : 0;
    const buf = readRange(fd, from, size);
    // Taken without a newline at EOF last time: a line that goes on with
    // no newline first would read differently from the top.
    if (st && st.last !== 0x0a && buf.length > 0 && buf[0] !== 0x0a) {
      return parseSessionJsonl(filePath, projectDir, size, mtimeIso, ino, null);
    }

    let cwdRaw = "";
    let cwdFound = st?.cwd ?? false;
    let branch: string | null = null;
    let branchFound = st?.branch ?? false;
    let firstUserMsg = "";
    let userFound = st?.user ?? false;
    let firstTs = st?.first ?? "";
    let lastTs = st?.latest ?? "";
    let msgCount = st?.count ?? 0;

    // Lines by byte offset; a last line with no newline is taken only when
    // it is whole JSON (a read from the top parses it the same way); else
    // the next read starts at it.
    let pos = 0;
    let taken = 0;
    let nonBlank = false;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const end = nl === -1 ? buf.length : nl;
      const line = buf.toString("utf-8", pos, end);
      let entry: Record<string, unknown> | null = null;
      if (line.trim().length > 0) {
        nonBlank = true;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          entry = null;
        }
      }
      if (nl === -1) {
        if (entry === null && line.trim().length > 0) break; // partial: read again next time
        taken = buf.length;
      } else {
        taken = nl + 1;
      }
      pos = end + 1;
      if (!entry || typeof entry !== "object") continue;
      // message_count means CONVERSATION messages (audit logic H-4) — JSONL
      // also carries summary/meta/tool rows which must not inflate the count.
      // ccs-preview-session.ts counts the same way.
      if (entry.type === "user" || entry.type === "assistant") msgCount++;
      if (!cwdFound && typeof entry.cwd === "string" && entry.cwd) {
        cwdRaw = entry.cwd;
        cwdFound = true;
      }
      if (!branchFound && typeof entry.gitBranch === "string" && entry.gitBranch) {
        branch = entry.gitBranch;
        branchFound = true;
      }
      const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
      if (ts) {
        // min/max by value, not by line order (audit logic M-6): sidechain rows
        // can be appended out of chronological order. ISO 8601 (always Z here)
        // sorts lexicographically, so string comparison is safe.
        if (!firstTs || ts < firstTs) firstTs = ts;
        if (!lastTs || ts > lastTs) lastTs = ts;
      }
      if (!userFound) {
        const u = userText(entry);
        if (u) {
          firstUserMsg = u;
          userFound = true;
        }
      }
    }

    // A file with no line at all: nothing to list (as before).
    if (!st && !nonBlank) return null;

    // summary: the first START…END block in the file. Searched in what this
    // read saw (the unread tail too, as a read from the top does); a START
    // with no END yet makes the next read start from the top.
    // Pipeline order matters: strip control chars first so secret patterns see
    // clean text, mask BEFORE truncation so a token straddling the
    // MAX_SUMMARY_LEN/MAX_TOPIC_LEN boundary is still redacted intact.
    let summary: string | null = st ? prev!.carry.summary : null;
    let open = false;
    if (summary === null) {
      const text = buf.toString("utf-8");
      const m = SUMMARY_RE.exec(text);
      if (m) {
        summary = maskSecrets(stripControlChars(m[1].trim())).slice(0, MAX_SUMMARY_LEN);
      } else if (SUMMARY_START_RE.test(text)) {
        open = true;
      }
    }

    let topic: string | null;
    if (st && st.user) topic = prev!.carry.topic;
    else topic = firstUserMsg ? maskSecrets(stripControlChars(firstUserMsg)).slice(0, MAX_TOPIC_LEN) : null;

    // Trust boundary (audit H-1/M-2/NEW-1): the JSONL cwd field is attacker
    // controllable and later reaches the fzf row, the Ctrl-Y clipboard command
    // and a shell `cd`. Gate on the RAW value first — reject any shell
    // metacharacter / control char (a rejected cwd degrades to the "unknown"
    // sentinel, which bin/ccs treats as non-launchable) — then mask any secret
    // embedded in an otherwise-clean path before it is stored/displayed (M-2).
    let cwd: string;
    if (st && st.cwd) cwd = prev!.carry.cwd;
    else {
      const cleanCwd = cwdRaw ? sanitizeSessionCwd(cwdRaw) : null;
      cwd = (cleanCwd ? maskSecrets(cleanCwd) : null) ?? "unknown";
    }
    let branchOut: string | null;
    if (st && st.branch) branchOut = prev!.carry.branch;
    else branchOut = branch ? stripControlChars(branch) || null : null;

    const off = from + taken;
    const state: ScanState = {
      v: 1,
      off,
      size,
      ino,
      last: off === 0 ? -1 : (taken > 0 ? buf[taken - 1] : st!.last),
      head: sha1(readRange(fd, 0, Math.min(off, HEAD_BYTES))),
      cwd: cwdFound,
      branch: branchFound,
      user: userFound,
      open,
      first: firstTs,
      latest: lastTs,
      count: msgCount,
    };

    return {
      uuid: fileBase,
      project_dir: projectDir,
      cwd,
      branch: branchOut,
      started_at: firstTs || mtimeIso,
      last_activity_at: lastTs || mtimeIso,
      message_count: msgCount,
      topic,
      summary,
      jsonl_size: size,
      jsonl_mtime: mtimeIso,
      scan_state: JSON.stringify(state),
    };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// cwd → repo resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a session cwd to a registered repo by LONGEST prefix match
 * (audit logic M-4): a session started in ~/Workspace/foo/packages/bar must
 * map to the repo registered at ~/Workspace/foo, and when repos nest, the
 * deepest path wins. Exact matches naturally win via longest-first ordering.
 *
 * Each root is also registered under its realpath (review DA-3): sessions
 * record the cwd the process actually ran in, so a repo registered via a
 * symlinked path (or under macOS /var -> /private/var aliasing) would never
 * match its sessions on the lexical path alone.
 */
export function buildRepoResolver(
  repos: RepoRow[],
): (cwd: string) => string | null {
  const roots: Array<{ path: string; name: string }> = [];
  const seen = new Set<string>();
  const addRoot = (path: string, name: string) => {
    const key = `${path} ${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ path, name });
  };
  for (const r of repos) {
    for (const p of [r.path, r.cwd]) {
      if (!p) continue;
      addRoot(p, r.name);
      try {
        const real = realpathSync(p);
        if (real !== p) addRoot(real, r.name);
      } catch {
        // path absent — the lexical root above is all we can match on
      }
    }
  }
  roots.sort((a, b) => b.path.length - a.path.length);
  return (cwd: string) => {
    for (const root of roots) {
      if (cwd === root.path || cwd.startsWith(root.path + "/")) {
        return root.name;
      }
    }
    return null;
  };
}

// ---------------------------------------------------------------------------
// Sessions scan
// ---------------------------------------------------------------------------

export async function scanSessions(
  db: Database.Database,
): Promise<{ indexed: number; skipped: number }> {
  const projectsDir = join(homedir(), ".claude", "projects");
  if (!existsSync(projectsDir)) return { indexed: 0, skipped: 0 };

  const repos = getAllRepos(db);
  const resolveRepoName = buildRepoResolver(repos);

  // Existing session mtimes and sizes (the size says whether scan_state is
  // still about this row: an older ccs updates the row without it).
  const existing = new Map<string, { mtime: string; size: number }>();
  for (const row of db
    .prepare(`SELECT uuid, jsonl_mtime, jsonl_size FROM sessions`)
    .all() as Array<{ uuid: string; jsonl_mtime: string; jsonl_size: number }>) {
    existing.set(row.uuid, { mtime: row.jsonl_mtime, size: row.jsonl_size });
  }
  const prevStmt = db.prepare(
    `SELECT cwd, branch, topic, summary, jsonl_size, scan_state FROM sessions WHERE uuid = ?`,
  );

  const validUuids = new Set<string>();
  let indexed = 0;
  let skipped = 0;

  // Synchronous fs from here on (readdir with file types, one stat per
  // session file): the whole pass is one write transaction, and the scan is
  // a process of its own.
  let projectDirs: Dirent[];
  try {
    projectDirs = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return { indexed: 0, skipped: 0 };
  }

  // indexed_at is written as an explicit ISO 8601 value rather than
  // SQLite's naive `datetime('now')` so all timestamps in state.db share one
  // format (audit logic M-1).
  const upsertStmt = db.prepare(
    `INSERT INTO sessions (
       uuid, repo_name, project_dir, cwd, branch,
       started_at, last_activity_at, message_count,
       topic, summary, jsonl_size, jsonl_mtime, indexed_at, scan_state
     ) VALUES (
       @uuid, @repo_name, @project_dir, @cwd, @branch,
       @started_at, @last_activity_at, @message_count,
       @topic, @summary, @jsonl_size, @jsonl_mtime, @indexed_at, @scan_state
     )
     ON CONFLICT(uuid) DO UPDATE SET
       repo_name = excluded.repo_name,
       project_dir = excluded.project_dir,
       cwd = excluded.cwd,
       branch = excluded.branch,
       started_at = excluded.started_at,
       last_activity_at = excluded.last_activity_at,
       message_count = excluded.message_count,
       topic = excluded.topic,
       summary = excluded.summary,
       jsonl_size = excluded.jsonl_size,
       jsonl_mtime = excluded.jsonl_mtime,
       indexed_at = excluded.indexed_at,
       scan_state = excluded.scan_state`,
  );

  // Oversized JSONLs are still resumable sessions: keep the last good row
  // but stamp the new size/mtime so the mtime cache skips the file on the
  // next scan instead of re-attempting (and re-skipping) it forever
  // (review C-4). scan_state goes: the row no longer matches it.
  const touchStmt = db.prepare(
    `UPDATE sessions
        SET jsonl_size = @jsonl_size,
            jsonl_mtime = @jsonl_mtime,
            indexed_at = @indexed_at,
            scan_state = NULL
      WHERE uuid = @uuid`,
  );

  const pass = db.transaction(() => {
    for (const proj of projectDirs) {
      const projName = proj.name;
      const projPath = join(projectsDir, projName);
      // A symlink is followed, as stat() did.
      if (!proj.isDirectory()) {
        if (!proj.isSymbolicLink()) continue;
        try {
          if (!statSync(projPath).isDirectory()) continue;
        } catch {
          continue;
        }
      }

      let files: string[];
      try {
        files = readdirSync(projPath);
      } catch {
        continue;
      }

      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const uuid = f.replace(/\.jsonl$/, "");
        if (!UUID_RE.test(uuid)) continue;
        const full = join(projPath, f);

        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        validUuids.add(uuid);
        const mtimeIso = new Date(st.mtimeMs).toISOString();

        const had = existing.get(uuid);
        if (had && had.mtime === mtimeIso) {
          skipped++;
          continue;
        }

        if (st.size > MAX_JSONL_SIZE) {
          if (had) {
            touchStmt.run({
              jsonl_size: st.size,
              jsonl_mtime: mtimeIso,
              indexed_at: nowIso(),
              uuid,
            });
          }
          // Never indexed before it crossed the limit: nothing usable can be
          // extracted without reading 50MB+, so it stays unlisted by design.
          skipped++;
          continue;
        }

        try {
          let prev: { state: ScanState | null; carry: SessionCarry } | null = null;
          if (had) {
            const row = prevStmt.get(uuid) as
              | { cwd: string; branch: string | null; topic: string | null; summary: string | null; jsonl_size: number; scan_state: string | null }
              | undefined;
            const state = readScanState(row?.scan_state);
            if (row && state && state.size === row.jsonl_size) {
              prev = { state, carry: { cwd: row.cwd, branch: row.branch, topic: row.topic, summary: row.summary } };
            }
          }
          const parsed = parseSessionJsonl(full, projName, st.size, mtimeIso, st.ino, prev);
          if (!parsed) {
            skipped++;
            continue;
          }
          const repoName = resolveRepoName(parsed.cwd);
          upsertStmt.run({
            uuid: parsed.uuid,
            repo_name: repoName,
            project_dir: parsed.project_dir,
            cwd: parsed.cwd,
            branch: parsed.branch,
            started_at: parsed.started_at,
            last_activity_at: parsed.last_activity_at,
            message_count: parsed.message_count,
            topic: parsed.topic,
            summary: parsed.summary,
            jsonl_size: parsed.jsonl_size,
            jsonl_mtime: parsed.jsonl_mtime,
            indexed_at: nowIso(),
            scan_state: parsed.scan_state,
          });
          indexed++;
        } catch (err) {
          // Node names the file it could not read, so the conversation's own
          // folder — a name ccs did not write — ends up on this line.
          process.stderr.write(
            `[ccs-scan] session ${textForTerminal(uuid)}: ` +
              `${linesForTerminal(err instanceof Error ? err.message : String(err))}\n`,
          );
        }
      }
    }

    // Delete sessions whose JSONL no longer exists (chunked).
    const toDelete = Array.from(existing.keys()).filter((u) => !validUuids.has(u));
    const CHUNK = 500;
    for (let i = 0; i < toDelete.length; i += CHUNK) {
      const chunk = toDelete.slice(i, i + CHUNK);
      const ph = chunk.map(() => "?").join(",");
      db.prepare(`DELETE FROM sessions WHERE uuid IN (${ph})`).run(...chunk);
    }

    // Re-resolve unmapped sessions (audit logic M-3): mtime-skipped rows keep
    // the repo_name decided when they were first indexed, so a repo added to
    // repos.yml afterwards would never claim its past sessions. Cheap pass —
    // only rows still NULL are reconsidered.
    const nullRows = db
      .prepare(`SELECT uuid, cwd FROM sessions WHERE repo_name IS NULL`)
      .all() as Array<{ uuid: string; cwd: string }>;
    const updStmt = db.prepare(`UPDATE sessions SET repo_name = ? WHERE uuid = ?`);
    for (const row of nullRows) {
      const name = resolveRepoName(row.cwd);
      if (name) updStmt.run(name, row.uuid);
    }
  });
  pass();

  return { indexed, skipped };
}
