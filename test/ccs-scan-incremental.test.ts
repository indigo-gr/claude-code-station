/**
 * Reading a grown conversation on from where the last scan stopped
 * (sessions.scan_state, schema v5) gives the same row as reading it from the
 * top.
 *
 * Every case runs the real scan() twice on a sandbox HOME: once on the first
 * shape of the file, once after it changed. The row after the second scan is
 * then compared with
 *   - the row a scan from an empty cache gives (state.db removed), and
 *   - a reference reading of the whole file, written here the way the scan
 *     read files before scan_state (one pass over every line; the summary
 *     from the whole text).
 * The second scan's reads of the file are recorded (fs.readSync on the file's
 * descriptor), to tell a read on from a read from the top: a case that should
 * go on must not read the file's middle again, and a case that must start
 * over must read it from byte 0 to the end.
 *
 * Fictional data only (this folder ships with the package).
 */

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdtemp,
  rm,
  writeFile,
  appendFile,
  mkdir,
  rename,
  symlink,
  truncate as ftruncate,
  utimes,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { maskSecrets } from "../bin/ccs-secrets.ts";
import { sanitizeSessionCwd, stripControlChars } from "../bin/ccs-sanitize.ts";
import { extractText, MAX_JSONL_SIZE } from "../bin/ccs-utils.ts";

for (const k of ["CCS_LANG", "LC_ALL", "LC_MESSAGES"]) delete process.env[k];
process.env.LANG = "en_US.UTF-8";
process.env.CCS_LANG_RESOLVED = "en";

const UUID = "7e57da7a-0000-4000-8000-00000000000a";
const PROJ = "-work-sample";

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

interface Sandbox {
  root: string;
  home: string;
  repoDir: string;
  file: string;
  stateDb: string;
  restore: () => void;
}

const sandboxes: Sandbox[] = [];
after(async () => {
  for (const sb of sandboxes) {
    sb.restore();
    await rm(sb.root, { recursive: true, force: true });
  }
});

async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "ccs-incr-"));
  const home = join(root, "home");
  const repoDir = join(home, "work", "sample");
  await mkdir(join(home, ".config", "ccs"), { recursive: true });
  await mkdir(join(home, ".claude", "projects", PROJ), { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await writeFile(
    join(home, ".config", "ccs", "repos.yml"),
    `version: 1\nrepos:\n  - name: sample\n    path: ${repoDir}\n`,
  );
  const prev: Record<string, string | undefined> = {};
  const set = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache") };
  for (const [k, v] of Object.entries(set)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  const sb: Sandbox = {
    root,
    home,
    repoDir,
    file: join(home, ".claude", "projects", PROJ, `${UUID}.jsonl`),
    stateDb: join(home, ".cache", "ccs", "state.db"),
    restore: () => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
  sandboxes.push(sb);
  return sb;
}

async function done(sb: Sandbox): Promise<void> {
  sb.restore();
  sandboxes.splice(sandboxes.indexOf(sb), 1);
  await rm(sb.root, { recursive: true, force: true });
}

async function scanOnce(): Promise<{ sessionsIndexed: number }> {
  const { scan } = await import("../bin/ccs-scan.ts");
  return scan({ force: true, scanSessions: true, ttlSeconds: 0 });
}

const COLS = [
  "uuid", "repo_name", "project_dir", "cwd", "branch", "started_at", "last_activity_at",
  "message_count", "topic", "summary", "jsonl_size", "jsonl_mtime",
] as const;

type Row = Record<(typeof COLS)[number], unknown>;

async function readRow(sb: Sandbox): Promise<(Row & { scan_state: string | null }) | undefined> {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(sb.stateDb, { readonly: true });
  try {
    return db.prepare(`SELECT ${COLS.join(", ")}, scan_state FROM sessions WHERE uuid = ?`).get(UUID) as
      | (Row & { scan_state: string | null })
      | undefined;
  } finally {
    db.close();
  }
}

function pick(row: Record<string, unknown> | undefined): Row | undefined {
  if (!row) return undefined;
  return Object.fromEntries(COLS.map((c) => [c, row[c]])) as Row;
}

async function dropCache(sb: Sandbox): Promise<void> {
  for (const f of ["", "-wal", "-shm"]) await rm(sb.stateDb + f, { force: true });
}

let clock = Date.UTC(2026, 0, 1, 0, 0, 0) / 1000;
/** A distinct mtime for each change, so the scan's mtime check sees it. */
async function stamp(file: string): Promise<void> {
  clock += 60;
  await utimes(file, clock, clock);
}

// ---------------------------------------------------------------------------
// Reads of the session file during one scan
// ---------------------------------------------------------------------------

interface Read {
  pos: number;
  len: number;
}

async function recordReads<T>(file: string, fn: () => Promise<T>): Promise<{ result: T; reads: Read[] }> {
  const realOpen = fs.openSync;
  const realRead = fs.readSync;
  const fds = new Set<number>();
  const reads: Read[] = [];
  (fs as { openSync: typeof fs.openSync }).openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    const fd = (realOpen as (...a: unknown[]) => number)(p, ...rest);
    if (String(p) === file) fds.add(fd);
    return fd;
  }) as typeof fs.openSync;
  (fs as { readSync: typeof fs.readSync }).readSync = ((fd: number, buf: unknown, off: unknown, len: unknown, pos: unknown) => {
    const n = (realRead as (...a: unknown[]) => number)(fd, buf, off, len, pos);
    if (fds.has(fd) && typeof len === "number" && typeof pos === "number") reads.push({ pos, len });
    return n;
  }) as typeof fs.readSync;
  syncBuiltinESMExports();
  try {
    const result = await fn();
    return { result, reads };
  } finally {
    (fs as { openSync: typeof fs.openSync }).openSync = realOpen;
    (fs as { readSync: typeof fs.readSync }).readSync = realRead;
    syncBuiltinESMExports();
  }
}

/** Bytes of the file the scan read, as [from, to) ranges merged. */
function covered(reads: Read[]): Array<[number, number]> {
  const r = reads.filter((x) => x.len > 0).map((x) => [x.pos, x.pos + x.len] as [number, number]);
  r.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of r) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

const HEAD_BYTES = 4096;

/** The scan went on: nothing between the head and the old offset was read again. */
function assertReadOn(reads: Read[], oldOff: number, size: number, label: string): void {
  assert.ok(oldOff > HEAD_BYTES + 1, `${label}: the case must read on past the head (old offset ${oldOff})`);
  assert.ok(reads.length > 0, `${label}: the file was not read at all`);
  for (const [a, b] of covered(reads)) {
    const overlapsMiddle = a < oldOff - 1 && b > HEAD_BYTES;
    assert.ok(!overlapsMiddle, `${label}: read [${a}, ${b}) again (old offset ${oldOff}, size ${size})`);
  }
}

/** The scan started over: bytes 0 to the end were read. */
function assertReadFromTop(reads: Read[], size: number, label: string): void {
  const c = covered(reads);
  assert.ok(
    c.some(([a, b]) => a === 0 && b >= size),
    `${label}: expected a read of [0, ${size}), got ${JSON.stringify(c)}`,
  );
}

// ---------------------------------------------------------------------------
// The reference reading (the whole file, every line, as before scan_state)
// ---------------------------------------------------------------------------

const SUMMARY_RE = /<!--\s*ECC:SUMMARY:START\s*-->([\s\S]*?)<!--\s*ECC:SUMMARY:END\s*-->/;

function reference(content: string, mtimeIso: string): Partial<Row> | null {
  const lines = content.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;
  let cwd = "";
  let branch: string | null = null;
  let firstTs = "";
  let lastTs = "";
  let firstUser = "";
  let count = 0;
  for (const line of lines) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object") continue;
    if (e.type === "user" || e.type === "assistant") count++;
    if (!cwd && typeof e.cwd === "string") cwd = e.cwd;
    if (!branch && typeof e.gitBranch === "string") branch = e.gitBranch || null;
    const ts = typeof e.timestamp === "string" ? e.timestamp : "";
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (!lastTs || ts > lastTs) lastTs = ts;
    }
    if (!firstUser && e.type === "user" && e.message && typeof e.message === "object") {
      const raw = extractText((e.message as { content?: unknown }).content);
      if (raw && !raw.includes("[Request interrupted by user")) {
        firstUser = raw
          .replace(/<[a-z_-]+>[\s\S]*?<\/[a-z_-]+>/gi, "")
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ")
          .trim();
      }
    }
  }
  const m = SUMMARY_RE.exec(content);
  const clean = cwd ? sanitizeSessionCwd(cwd) : null;
  return {
    cwd: (clean ? maskSecrets(clean) : null) ?? "unknown",
    branch: branch ? stripControlChars(branch) || null : null,
    started_at: firstTs || mtimeIso,
    last_activity_at: lastTs || mtimeIso,
    message_count: count,
    topic: firstUser ? maskSecrets(stripControlChars(firstUser)).slice(0, 200) : null,
    summary: m ? maskSecrets(stripControlChars(m[1].trim())).slice(0, 1000) : null,
  };
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

let tsN = 0;
function ts(offsetMin = 0): string {
  tsN += 1;
  return new Date(Date.UTC(2026, 0, 2, 9, 0, tsN) + offsetMin * 60_000).toISOString();
}
const PAD = "x".repeat(5000); // pushes the offset past the 4KB head

function L(o: Record<string, unknown>): string {
  return JSON.stringify(o) + "\n";
}

function meta(extra: Record<string, unknown> = {}): string {
  return L({ type: "system", subtype: "meta", note: PAD, timestamp: ts(), ...extra });
}

function user(text: string, extra: Record<string, unknown> = {}): string {
  return L({ type: "user", message: { role: "user", content: text }, timestamp: ts(), ...extra });
}

function asst(text: string, extra: Record<string, unknown> = {}): string {
  return L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, timestamp: ts(), ...extra });
}

// ---------------------------------------------------------------------------
// One case: first shape → scan → change → scan (recorded) → compare
// ---------------------------------------------------------------------------

interface Outcome {
  row: Row | undefined;
  fresh: Row | undefined;
  ref: Partial<Row> | null;
  reads: Read[];
  oldOff: number;
  size: number;
  state: Record<string, unknown> | null;
}

async function runCase(
  sb: Sandbox,
  first: string | Buffer,
  change: (file: string) => Promise<void>,
): Promise<Outcome> {
  await writeFile(sb.file, first);
  await stamp(sb.file);
  await scanOnce();
  const before = await readRow(sb);
  assert.ok(before, "the first scan lists the session");
  const oldState = before.scan_state ? (JSON.parse(before.scan_state) as { off: number }) : null;

  await change(sb.file);
  await stamp(sb.file);
  const { reads } = await recordReads(sb.file, scanOnce);
  const after = await readRow(sb);
  const size = fs.statSync(sb.file).size;
  const mtimeIso = new Date(fs.statSync(sb.file).mtimeMs).toISOString();

  await dropCache(sb);
  await scanOnce();
  const fresh = await readRow(sb);

  return {
    row: pick(after),
    fresh: pick(fresh),
    ref: reference(await readFile(sb.file, "utf-8"), mtimeIso),
    reads,
    oldOff: oldState?.off ?? -1,
    size,
    state: after?.scan_state ? JSON.parse(after.scan_state) : null,
  };
}

function assertSame(o: Outcome, label: string): void {
  assert.ok(o.row, `${label}: the row is listed after the change`);
  assert.deepEqual(o.row, o.fresh, `${label}: read on != read from an empty cache`);
  assert.ok(o.ref, `${label}: the reference lists it`);
  for (const [k, v] of Object.entries(o.ref!)) {
    assert.deepEqual(o.row![k as keyof Row], v, `${label}: ${k} != the reference reading of the whole file`);
  }
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

describe("scan: a grown conversation read on = read from the top", () => {
  test("(a) lines added at a line boundary are read on", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta({ cwd: sb.repoDir, gitBranch: "main" }) + user("first question") + asst("first answer");
      const o = await runCase(sb, first, (f) => appendFile(f, user("second question") + asst("second answer")));
      assertSame(o, "(a)");
      assert.equal(o.row!.message_count, 4);
      assert.equal(o.row!.topic, "first question");
      assertReadOn(o.reads, o.oldOff, o.size, "(a)");
      assert.equal(o.state!.off, o.size);
    } finally {
      await done(sb);
    }
  });

  test("(b) a last line cut in the middle is left, then read whole once it is finished", async () => {
    const sb = await makeSandbox();
    try {
      const whole = user("question written in two goes", { cwd: sb.repoDir });
      const cut = Math.floor(whole.length / 2);
      const first = meta() + asst("hello") + whole.slice(0, cut);
      const o = await runCase(sb, first, (f) => appendFile(f, whole.slice(cut) + asst("answer")));
      assertSame(o, "(b)");
      assert.equal(o.row!.message_count, 3);
      assert.equal(o.row!.topic, "question written in two goes");
      assert.equal(o.row!.cwd, sb.repoDir);
      assertReadOn(o.reads, o.oldOff, o.size, "(b)");
    } finally {
      await done(sb);
    }
  });

  test("(b2) a cut inside a multi-byte character is left for the next scan", async () => {
    const sb = await makeSandbox();
    try {
      const whole = user("日本語の質問です", { cwd: sb.repoDir });
      const bytes = Buffer.from(whole, "utf-8");
      const idx = bytes.indexOf(Buffer.from("語", "utf-8")) + 1; // inside the 3-byte character
      const first = Buffer.concat([Buffer.from(meta() + asst("hello"), "utf-8"), bytes.subarray(0, idx)]);
      const o = await runCase(sb, first, (f) => appendFile(f, bytes.subarray(idx)));
      assertSame(o, "(b2)");
      assert.equal(o.row!.topic, "日本語の質問です");
      assertReadOn(o.reads, o.oldOff, o.size, "(b2)");
    } finally {
      await done(sb);
    }
  });

  test("(c) a whole JSON last line with no newline, then a newline and more lines", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("question", { cwd: sb.repoDir }) + asst("answer one").trimEnd();
      const o = await runCase(sb, first, (f) => appendFile(f, "\n" + asst("answer two").trimEnd() + "\n" + user("more")));
      assertSame(o, "(c)");
      assert.equal(o.row!.message_count, 4);
      assertReadOn(o.reads, o.oldOff, o.size, "(c)");
    } finally {
      await done(sb);
    }
  });

  test("(c2) a whole JSON last line with no newline, then text glued onto that line", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("question", { cwd: sb.repoDir }) + asst("answer one").trimEnd();
      // The last line becomes `{…}{…}`: no longer JSON, so a read from the top drops it.
      const o = await runCase(sb, first, (f) => appendFile(f, asst("answer two")));
      assertSame(o, "(c2)");
      assert.equal(o.row!.message_count, 1, "the glued line is not JSON");
      assertReadFromTop(o.reads, o.size, "(c2)");
    } finally {
      await done(sb);
    }
  });

  test("(c3) spaces with no newline at the end, then a line glued onto them", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("question", { cwd: sb.repoDir }) + "   ";
      const o = await runCase(sb, first, (f) => appendFile(f, asst("answer")));
      assertSame(o, "(c3)");
      assert.equal(o.row!.message_count, 2, "`   {…}` is JSON with spaces before it");
    } finally {
      await done(sb);
    }
  });

  test("(d) the first user text, cwd and gitBranch only come later", async () => {
    const sb = await makeSandbox();
    try {
      const first =
        meta() +
        asst("warming up") +
        user("<command-name>/clear</command-name>") + // only tags: no text left
        user("[Request interrupted by user]") +
        L({ type: "user", message: { role: "user", content: "" }, cwd: "", gitBranch: "", timestamp: ts() });
      const o = await runCase(sb, first, (f) =>
        appendFile(f, user("the real question", { cwd: sb.repoDir, gitBranch: "feature/x" }) + user("later", { cwd: "/elsewhere", gitBranch: "other" })),
      );
      assertSame(o, "(d)");
      assert.equal(o.row!.topic, "the real question");
      assert.equal(o.row!.cwd, sb.repoDir);
      assert.equal(o.row!.branch, "feature/x");
      assert.equal(o.row!.repo_name, "sample");
      assertReadOn(o.reads, o.oldOff, o.size, "(d)");
    } finally {
      await done(sb);
    }
  });

  test("(d2) found values are kept: a later cwd, branch or user text does not replace them", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("one; rm -rf ~", { cwd: `${sb.repoDir};echo x`, gitBranch: "\u001b[31mred" });
      const o = await runCase(sb, first, (f) => appendFile(f, user("two", { cwd: sb.repoDir, gitBranch: "main" })));
      assertSame(o, "(d2)");
      assert.equal(o.row!.cwd, "unknown", "the first cwd (refused) stays the first");
      assert.equal(o.row!.branch, "[31mred");
      assertReadOn(o.reads, o.oldOff, o.size, "(d2)");
    } finally {
      await done(sb);
    }
  });

  test("(e) a summary whose START came in one scan and END in the next", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("q", { cwd: sb.repoDir }) + asst("<!-- ECC:SUMMARY:START -->\nwhat was done");
      const o = await runCase(sb, first, (f) => appendFile(f, asst("and more\n<!-- ECC:SUMMARY:END -->") + user("next")));
      assertSame(o, "(e)");
      assert.match(String(o.row!.summary), /what was done/);
      assertReadFromTop(o.reads, o.size, "(e) an open summary starts over");
    } finally {
      await done(sb);
    }
  });

  test("(e2) a whole summary added later is found when reading on; a second one does not replace the first", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("q", { cwd: sb.repoDir }) + asst("no summary yet");
      const o = await runCase(sb, first, (f) =>
        appendFile(f, asst("<!-- ECC:SUMMARY:START -->first summary<!-- ECC:SUMMARY:END -->")),
      );
      assertSame(o, "(e2)");
      assert.equal(o.row!.summary, "first summary");
      assertReadOn(o.reads, o.oldOff, o.size, "(e2)");

      await appendFile(sb.file, asst("<!-- ECC:SUMMARY:START -->second summary<!-- ECC:SUMMARY:END -->"));
      await stamp(sb.file);
      await scanOnce();
      const again = pick(await readRow(sb));
      await dropCache(sb);
      await scanOnce();
      assert.deepEqual(again, pick(await readRow(sb)));
      assert.equal(again!.summary, "first summary");
    } finally {
      await done(sb);
    }
  });

  test("(e3) a summary with a secret is masked the same way", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("q", { cwd: sb.repoDir });
      const secret = "sk-ant-api03-" + "A".repeat(40);
      const o = await runCase(sb, first, (f) =>
        appendFile(f, asst(`<!-- ECC:SUMMARY:START -->key ${secret} used<!-- ECC:SUMMARY:END -->`)),
      );
      assertSame(o, "(e3)");
      assert.doesNotMatch(String(o.row!.summary), /AAAAAAAAAA/);
    } finally {
      await done(sb);
    }
  });

  test("(f) a line with an older timestamp added later moves started_at back", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("q", { cwd: sb.repoDir }) + asst("a");
      const o = await runCase(sb, first, (f) =>
        appendFile(f, L({ type: "assistant", isSidechain: true, message: { content: "side" }, timestamp: "2025-12-31T23:00:00.000Z" })),
      );
      assertSame(o, "(f)");
      assert.equal(o.row!.started_at, "2025-12-31T23:00:00.000Z");
      assertReadOn(o.reads, o.oldOff, o.size, "(f)");
    } finally {
      await done(sb);
    }
  });

  test("(f2) no timestamp at all: both times follow the file's mtime", async () => {
    const sb = await makeSandbox();
    try {
      const strip = (s: string) => L(Object.fromEntries(Object.entries(JSON.parse(s)).filter(([k]) => k !== "timestamp")));
      const first = strip(meta()) + strip(user("q", { cwd: sb.repoDir }));
      const o = await runCase(sb, first, (f) => appendFile(f, strip(asst("a"))));
      assertSame(o, "(f2)");
      assert.equal(o.row!.started_at, o.row!.jsonl_mtime);
    } finally {
      await done(sb);
    }
  });

  test("(g) the file written again smaller is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("long one", { cwd: sb.repoDir }) + asst("a") + asst("b") + asst("c");
      const o = await runCase(sb, first, (f) => writeFile(f, user("short", { cwd: "/tmp/other" })));
      assertSame(o, "(g)");
      assert.equal(o.row!.topic, "short");
      assert.equal(o.row!.message_count, 1);
      assertReadFromTop(o.reads, o.size, "(g)");
    } finally {
      await done(sb);
    }
  });

  test("(h) another file under the same name (another inode) is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("q", { cwd: sb.repoDir }) + asst("one");
      // Same head, same byte before the old offset, longer: only the inode tells.
      const swapped = first.replace('"one"', '"ONE"') + asst("two");
      const o = await runCase(sb, first, async (f) => {
        const tmp = f + ".new";
        await writeFile(tmp, swapped);
        await rename(tmp, f);
      });
      assertSame(o, "(h)");
      assert.equal(o.row!.message_count, 3);
      assertReadFromTop(o.reads, o.size, "(h)");
    } finally {
      await done(sb);
    }
  });

  test("(i) the first 4KB written over at the same length, then grown, is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      const first = user("alpha question", { cwd: sb.repoDir }) + meta() + asst("a");
      const o = await runCase(sb, first, async (f) => {
        const text = await readFile(f, "utf-8");
        assert.ok(text.indexOf("alpha") < HEAD_BYTES);
        await writeFile(f, text.replace("alpha", "omega") + asst("b"));
      });
      assertSame(o, "(i)");
      assert.equal(o.row!.topic, "omega question");
      assertReadFromTop(o.reads, o.size, "(i)");
    } finally {
      await done(sb);
    }
  });

  test("(i2) the byte before the old offset changed is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      const first = meta() + user("q", { cwd: sb.repoDir }) + asst("a").trimEnd() + "\n";
      const o = await runCase(sb, first, async (f) => {
        const text = await readFile(f, "utf-8");
        // The last newline becomes a space and a new line follows: the last two lines join.
        await writeFile(f, text.slice(0, -1) + " " + asst("b"));
      });
      assertSame(o, "(i2)");
      assertReadFromTop(o.reads, o.size, "(i2)");
    } finally {
      await done(sb);
    }
  });

  test("(j) past 50MB the row is kept as it was and not read; back under it is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      await writeFile(sb.file, meta() + user("small question", { cwd: sb.repoDir }));
      await stamp(sb.file);
      await scanOnce();
      const small = await readRow(sb);
      assert.ok(small?.scan_state);

      const big = MAX_JSONL_SIZE + 1;
      await ftruncate(sb.file, big); // sparse: no 50MB written
      await stamp(sb.file);
      const { reads } = await recordReads(sb.file, scanOnce);
      assert.deepEqual(reads, [], "a file past the limit is not read");
      const kept = await readRow(sb);
      assert.equal(kept!.topic, "small question");
      assert.equal(kept!.message_count, small!.message_count);
      assert.equal(kept!.jsonl_size, big);
      assert.equal(kept!.scan_state, null);
      assert.equal((await scanOnce()).sessionsIndexed, 0, "the next scan skips it");

      // A file past the limit with no row is not listed (as before).
      await dropCache(sb);
      await scanOnce();
      assert.equal(await readRow(sb), undefined);

      // Back under the limit: read from the top, same as a fresh cache.
      await writeFile(sb.file, meta() + user("small question", { cwd: sb.repoDir }) + asst("answer"));
      await stamp(sb.file);
      await scanOnce();
      const back = pick(await readRow(sb));
      await dropCache(sb);
      await scanOnce();
      assert.deepEqual(back, pick(await readRow(sb)));
      assert.equal(back!.message_count, 2);
    } finally {
      await done(sb);
    }
  });

  test("(k) a row an older ccs wrote after the last scan (its size no longer the state's) is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      await writeFile(sb.file, meta() + user("q", { cwd: sb.repoDir }));
      await stamp(sb.file);
      await scanOnce();
      // The file grows; an older ccs re-reads it and writes the row without scan_state.
      await appendFile(sb.file, asst("a1") + asst("a2"));
      await stamp(sb.file);
      const st = fs.statSync(sb.file);
      const ref = reference(await readFile(sb.file, "utf-8"), new Date(st.mtimeMs).toISOString())!;
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(sb.stateDb);
      db.prepare(
        `UPDATE sessions SET message_count = ?, last_activity_at = ?, jsonl_size = ?, jsonl_mtime = ? WHERE uuid = ?`,
      ).run(ref.message_count, ref.last_activity_at, st.size, new Date(st.mtimeMs).toISOString(), UUID);
      db.close();
      // It grows again; this ccs must not go on from its own old state.
      await appendFile(sb.file, asst("a3"));
      await stamp(sb.file);
      const { reads } = await recordReads(sb.file, scanOnce);
      const row = pick(await readRow(sb));
      const size = fs.statSync(sb.file).size;
      assertReadFromTop(reads, size, "(k)");
      await dropCache(sb);
      await scanOnce();
      assert.deepEqual(row, pick(await readRow(sb)));
      assert.equal(row!.message_count, 4);
    } finally {
      await done(sb);
    }
  });

  test("(k2) a broken or foreign scan_state is read from the top", async () => {
    const sb = await makeSandbox();
    try {
      for (const bad of ["{", "null", '{"v":2}', '{"v":1,"off":"x"}', "[]"]) {
        await writeFile(sb.file, meta() + user("q", { cwd: sb.repoDir }));
        await stamp(sb.file);
        await scanOnce();
        const { default: Database } = await import("better-sqlite3");
        const db = new Database(sb.stateDb);
        db.prepare(`UPDATE sessions SET scan_state = ? WHERE uuid = ?`).run(bad, UUID);
        db.close();
        await appendFile(sb.file, asst("a"));
        await stamp(sb.file);
        const { reads } = await recordReads(sb.file, scanOnce);
        const row = pick(await readRow(sb));
        assertReadFromTop(reads, fs.statSync(sb.file).size, `(k2) ${bad}`);
        await dropCache(sb);
        await scanOnce();
        assert.deepEqual(row, pick(await readRow(sb)), `(k2) ${bad}`);
        await dropCache(sb);
      }
    } finally {
      await done(sb);
    }
  });

  test("(l) CRLF lines, blank lines and JSON that is not an object read the same", async () => {
    const sb = await makeSandbox();
    try {
      const crlf = (s: string) => s.replace(/\n$/, "\r\n");
      const first = meta() + crlf(user("q", { cwd: sb.repoDir })) + "\n\n" + "[1,2]\n" + '"text"\n' + "42\n";
      const o = await runCase(sb, first, (f) => appendFile(f, crlf(asst("a")) + "\n" + "{not json}\n" + crlf(user("more"))));
      assertSame(o, "(l)");
      assert.equal(o.row!.message_count, 3);
      assertReadOn(o.reads, o.oldOff, o.size, "(l)");
    } finally {
      await done(sb);
    }
  });

  test("(m) a file that was only a cut line at first", async () => {
    const sb = await makeSandbox();
    try {
      const whole = user("only line", { cwd: sb.repoDir, note: PAD });
      const o = await runCase(sb, whole.slice(0, 100), (f) => appendFile(f, whole.slice(100) + asst("a")));
      assertSame(o, "(m)");
      assert.equal(o.row!.message_count, 2);
    } finally {
      await done(sb);
    }
  });

  test("(n) several grows in a row stay equal to one read of the whole file", async () => {
    const sb = await makeSandbox();
    try {
      await writeFile(sb.file, meta() + user("start", { cwd: sb.repoDir }));
      await stamp(sb.file);
      await scanOnce();
      const parts = [
        asst("one"),
        asst("two").slice(0, 20),
        asst("two").slice(20) + L({ type: "assistant", message: { content: "old" }, timestamp: "2025-01-01T00:00:00.000Z" }),
        asst("<!-- ECC:SUMMARY:START -->s"),
        asst("<!-- ECC:SUMMARY:END -->"),
        user("tail", { gitBranch: "late" }),
      ];
      for (const [i, part] of parts.entries()) {
        await appendFile(sb.file, part);
        await stamp(sb.file);
        await scanOnce();
        const row = pick(await readRow(sb));
        const st = fs.statSync(sb.file);
        const ref = reference(await readFile(sb.file, "utf-8"), new Date(st.mtimeMs).toISOString())!;
        for (const [k, v] of Object.entries(ref)) {
          assert.deepEqual(row![k as keyof Row], v, `step ${i}: ${k}`);
        }
      }
      const row = pick(await readRow(sb));
      await dropCache(sb);
      await scanOnce();
      assert.deepEqual(row, pick(await readRow(sb)));
    } finally {
      await done(sb);
    }
  });
});

describe("scan: the folder walk (readdir with file types, one stat per file)", () => {
  test("a project folder that is a symlink is followed; a symlink to a file and other names are not sessions", async () => {
    const sb = await makeSandbox();
    try {
      const realDir = join(sb.root, "elsewhere");
      await mkdir(realDir, { recursive: true });
      const linked = "7e57da7a-0000-4000-8000-00000000000b";
      await writeFile(join(realDir, `${linked}.jsonl`), user("through a link", { cwd: sb.repoDir }));
      await symlink(realDir, join(sb.home, ".claude", "projects", "-linked"));
      await writeFile(join(sb.root, "plain.txt"), "x");
      await symlink(join(sb.root, "plain.txt"), join(sb.home, ".claude", "projects", "-file-link"));
      await writeFile(join(sb.home, ".claude", "projects", PROJ, "not-a-uuid.jsonl"), user("no"));
      await writeFile(join(sb.home, ".claude", "projects", PROJ, `${UUID}.txt`), user("no"));
      await scanOnce();
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(sb.stateDb, { readonly: true });
      try {
        const rows = db.prepare(`SELECT uuid, project_dir, topic FROM sessions ORDER BY uuid`).all();
        assert.deepEqual(rows, [{ uuid: linked, project_dir: "-linked", topic: "through a link" }]);
      } finally {
        db.close();
      }
    } finally {
      await done(sb);
    }
  });

  test("a session file that is gone is removed; an unchanged one is skipped", async () => {
    const sb = await makeSandbox();
    try {
      await writeFile(sb.file, user("q", { cwd: sb.repoDir }));
      await stamp(sb.file);
      assert.equal((await scanOnce()).sessionsIndexed, 1);
      assert.equal((await scanOnce()).sessionsIndexed, 0, "same mtime: not read again");
      await rm(sb.file);
      await scanOnce();
      assert.equal(await readRow(sb), undefined);
    } finally {
      await done(sb);
    }
  });
});
