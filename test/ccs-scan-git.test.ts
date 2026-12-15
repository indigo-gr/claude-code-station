/**
 * The git values in repo_stats when entries share one git repository.
 *
 * The scan asks git once per repository (its top folder) and gives the
 * answer to every entry in it, with three calls run side by side. These
 * tests build real repositories in a sandbox and check repo_stats against
 * what the five calls an entry used to run on its own folder say:
 *   git branch --show-current
 *   git log -1 --format=%H%x00%s%x00%cI
 *   git status --porcelain            (one line per changed path)
 *   git diff --shortstat HEAD
 * run here, in the test, from the entry's own folder (the branch and the
 * subject cleaned as the scan stores them: control characters stripped, the
 * subject masked).
 *
 * A logging `git` first on PATH records each call (folder and arguments), to
 * see the calls made once per repository and the slowest repository first.
 *
 * Fictional data only (this folder ships with the package).
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, readFile, symlink, unlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { maskSecrets } from "../bin/ccs-secrets.ts";
import { stripControlChars } from "../bin/ccs-sanitize.ts";

for (const k of ["CCS_LANG", "LC_ALL", "LC_MESSAGES"]) delete process.env[k];
process.env.LANG = "en_US.UTF-8";
process.env.CCS_LANG_RESOLVED = "en";

const REAL_GIT = (() => {
  const r = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf-8" });
  return r.stdout.trim();
})();

// Never the developer's git setup: no global or system config, no signing.
const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(dir: string, ...args: string[]): string {
  const r = spawnSync(REAL_GIT, ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...process.env, ...GIT_ENV },
  });
  assert.equal(r.status, 0, `git ${args.join(" ")} in ${dir}: ${r.stderr}`);
  return r.stdout;
}

interface GitValues {
  is_git: number;
  branch: string | null;
  last_commit_hash: string | null;
  last_commit_subject: string | null;
  last_commit_at: string | null;
  uncommitted_files: number;
  uncommitted_insertions: number;
  uncommitted_deletions: number;
}

/** What the per-entry calls say, run from the entry's own folder. */
function perEntry(dir: string): GitValues {
  const run = (...args: string[]) =>
    spawnSync(REAL_GIT, args, { cwd: dir, encoding: "utf-8", env: { ...process.env, ...GIT_ENV } });
  const inside = run("rev-parse", "--is-inside-work-tree");
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    return { is_git: 0, branch: null, last_commit_hash: null, last_commit_subject: null, last_commit_at: null,
      uncommitted_files: 0, uncommitted_insertions: 0, uncommitted_deletions: 0 };
  }
  const branch = run("branch", "--show-current");
  const log = run("log", "-1", "--format=%H%x00%s%x00%cI");
  const [hash, subject, at] = log.status === 0 && log.stdout.trim() ? log.stdout.trim().split("\0") : [];
  const status = run("status", "--porcelain");
  const short = run("diff", "--shortstat", "HEAD");
  const num = (re: RegExp) => {
    const m = short.status === 0 ? re.exec(short.stdout) : null;
    return m ? Number(m[1]) : 0;
  };
  return {
    is_git: 1,
    branch: branch.status === 0 ? stripControlChars(branch.stdout.trim()) || null : null,
    last_commit_hash: hash ?? null,
    last_commit_subject: subject ? stripControlChars(maskSecrets(subject)) : null,
    last_commit_at: at ?? null,
    uncommitted_files: status.status === 0 ? status.stdout.split("\n").filter((l) => l.length > 0).length : 0,
    uncommitted_insertions: num(/(\d+) insertion/),
    uncommitted_deletions: num(/(\d+) deletion/),
  };
}

interface Sb {
  root: string;
  home: string;
  log: string;
  env: Record<string, string>;
}

async function makeSb(): Promise<Sb> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "ccs-git-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const log = join(root, "git-calls.log");
  await mkdir(join(home, ".config", "ccs"), { recursive: true });
  await mkdir(join(home, ".claude", "projects"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "git"),
    `#!/bin/bash\nprintf '%s\\t%s\\n' "$PWD" "$*" >> "${log}"\nexec "${REAL_GIT}" "$@"\n`,
    { mode: 0o755 },
  );
  return {
    root,
    home,
    log,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      ...(GIT_ENV as Record<string, string>),
    },
  };
}

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function writeRepos(sb: Sb, entries: Array<[string, string]>): Promise<void> {
  await writeFile(
    join(sb.home, ".config", "ccs", "repos.yml"),
    `version: 1\nrepos:\n${entries.map(([n, p]) => `  - name: ${n}\n    path: ${p}\n`).join("")}`,
  );
}

async function scanRepos(sb: Sb, parallelism?: number) {
  return withEnv(sb.env, async () => {
    const { scan } = await import("../bin/ccs-scan.ts");
    return scan({ force: true, scanSessions: false, ttlSeconds: 0, ...(parallelism ? { parallelism } : {}) });
  });
}

const GIT_COLS = [
  "is_git", "branch", "last_commit_hash", "last_commit_subject", "last_commit_at",
  "uncommitted_files", "uncommitted_insertions", "uncommitted_deletions",
] as const;

async function stats(sb: Sb, name: string): Promise<Record<string, unknown>> {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(join(sb.home, ".cache", "ccs", "state.db"), { readonly: true });
  try {
    const row = db.prepare(`SELECT ${GIT_COLS.join(", ")} FROM repo_stats WHERE name = ?`).get(name) as
      | Record<string, unknown>
      | undefined;
    assert.ok(row, `repo_stats has ${name}`);
    return row;
  } finally {
    db.close();
  }
}

async function calls(sb: Sb): Promise<Array<{ cwd: string; args: string }>> {
  let text = "";
  try {
    text = await readFile(sb.log, "utf-8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf("\t");
      return { cwd: l.slice(0, i), args: l.slice(i + 1) };
    });
}

/** A repository with a commit and every kind of change status shows. */
async function busyRepo(dir: string): Promise<void> {
  await mkdir(join(dir, "packages", "a"), { recursive: true });
  await mkdir(join(dir, "packages", "b"), { recursive: true });
  git(dir, "init", "-q");
  await writeFile(join(dir, "README.md"), "one\ntwo\nthree\n");
  await writeFile(join(dir, "packages", "a", "x.txt"), "a1\na2\n");
  await writeFile(join(dir, "packages", "b", "y.txt"), "b1\n");
  await writeFile(join(dir, "gone.txt"), "bye\n");
  await writeFile(join(dir, "old-name.txt"), "rename me\nplease\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first commit: subject with a\ttab");
  // modified (unstaged), staged new file, untracked, deleted, renamed (staged)
  await writeFile(join(dir, "README.md"), "one\nTWO\nthree\nfour\n");
  await writeFile(join(dir, "packages", "a", "new.txt"), "n1\nn2\nn3\n");
  git(dir, "add", "packages/a/new.txt");
  await writeFile(join(dir, "packages", "b", "untracked.txt"), "u\n");
  await unlink(join(dir, "gone.txt"));
  git(dir, "mv", "old-name.txt", "new-name.txt");
}

describe("scan: git values shared by the entries of one repository", () => {
  test("(a) two entries in sub-folders of one repository (and its top) get the values each would get alone", async () => {
    const sb = await makeSb();
    try {
      const repo = join(sb.home, "studio");
      await busyRepo(repo);
      await writeRepos(sb, [
        ["studio", repo],
        ["studio-a", join(repo, "packages", "a")],
        ["studio-b", join(repo, "packages", "b")],
      ]);
      await scanRepos(sb);
      for (const [name, dir] of [["studio", repo], ["studio-a", join(repo, "packages", "a")], ["studio-b", join(repo, "packages", "b")]]) {
        const want = perEntry(dir);
        assert.equal(want.uncommitted_files, 5, "the fixture has 5 changed paths");
        assert.ok(want.uncommitted_insertions > 0 && want.uncommitted_deletions > 0);
        assert.deepEqual(await stats(sb, name), want, name);
      }
      // status, log and diff once for the repository, from its top folder.
      const c = await calls(sb);
      for (const cmd of ["status", "log", "diff"]) {
        const these = c.filter((x) => x.args.split(" ").includes(cmd));
        assert.equal(these.length, 1, `${cmd}: ${JSON.stringify(these)}`);
        assert.equal(these[0].cwd, repo);
      }
      assert.equal(c.filter((x) => x.args.includes("rev-parse")).length, 3, "one rev-parse per entry");
      assert.ok(!c.some((x) => x.args.includes("branch --show-current")), "no separate branch call");
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(b) a git worktree entry (another top folder) gets its own values", async () => {
    const sb = await makeSb();
    try {
      const repo = join(sb.home, "app");
      await busyRepo(repo);
      git(repo, "commit", "-q", "-m", "second");
      const wt = join(sb.home, "app-feature");
      git(repo, "worktree", "add", "-q", "-b", "feature/wt", wt);
      await writeFile(join(wt, "README.md"), "worktree change\n");
      await writeFile(join(wt, "wt-only.txt"), "w\n");
      await writeRepos(sb, [["app", repo], ["app-wt", wt]]);
      await scanRepos(sb);
      const main = perEntry(repo);
      const other = perEntry(wt);
      assert.equal(other.branch, "feature/wt");
      assert.notDeepEqual(main, other);
      assert.deepEqual(await stats(sb, "app"), main);
      assert.deepEqual(await stats(sb, "app-wt"), other);
      const status = (await calls(sb)).filter((x) => x.args.split(" ").includes("status"));
      assert.deepEqual(status.map((x) => x.cwd).sort(), [repo, wt].sort());
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(c) a folder that is not in git: is_git 0 and no git values", async () => {
    const sb = await makeSb();
    try {
      const plain = join(sb.home, "notes");
      await mkdir(plain, { recursive: true });
      await writeFile(join(plain, "a.txt"), "x\n");
      await writeRepos(sb, [["notes", plain]]);
      await scanRepos(sb);
      assert.deepEqual(await stats(sb, "notes"), perEntry(plain));
      assert.equal((await stats(sb, "notes")).is_git, 0);
      const c = await calls(sb);
      assert.ok(!c.some((x) => ["status", "log", "diff"].some((cmd) => x.args.split(" ").includes(cmd))), JSON.stringify(c));
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(d) a detached HEAD has no branch", async () => {
    const sb = await makeSb();
    try {
      const repo = join(sb.home, "detached");
      await busyRepo(repo);
      git(repo, "commit", "-q", "-m", "second");
      git(repo, "checkout", "-q", "--detach", "HEAD~1");
      await writeRepos(sb, [["detached", repo]]);
      await scanRepos(sb);
      const want = perEntry(repo);
      assert.equal(want.branch, null);
      assert.deepEqual(await stats(sb, "detached"), want);
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(e) a repository with no commit yet: the branch's name, untracked files counted, no commit and no line counts", async () => {
    const sb = await makeSb();
    try {
      const repo = join(sb.home, "fresh");
      await mkdir(join(repo, "sub"), { recursive: true });
      git(repo, "init", "-q");
      await writeFile(join(repo, "a.txt"), "a\n");
      await writeFile(join(repo, "sub", "b.txt"), "b\n");
      git(repo, "add", "a.txt");
      await writeRepos(sb, [["fresh", repo], ["fresh-sub", join(repo, "sub")]]);
      await scanRepos(sb);
      const want = perEntry(repo);
      assert.equal(want.branch, "main");
      assert.equal(want.last_commit_hash, null);
      assert.equal(want.uncommitted_files, 2);
      assert.equal(want.uncommitted_insertions, 0);
      assert.deepEqual(await stats(sb, "fresh"), want);
      assert.deepEqual(await stats(sb, "fresh-sub"), perEntry(join(repo, "sub")));
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(f) a merge with a conflict: each unmerged path counts once", async () => {
    const sb = await makeSb();
    try {
      const repo = join(sb.home, "conflict");
      await mkdir(repo, { recursive: true });
      git(repo, "init", "-q");
      await writeFile(join(repo, "f.txt"), "base\n");
      git(repo, "add", "f.txt");
      git(repo, "commit", "-q", "-m", "base");
      git(repo, "checkout", "-q", "-b", "other");
      await writeFile(join(repo, "f.txt"), "other\n");
      git(repo, "commit", "-q", "-am", "other");
      git(repo, "checkout", "-q", "main");
      await writeFile(join(repo, "f.txt"), "main\n");
      git(repo, "commit", "-q", "-am", "main");
      spawnSync(REAL_GIT, ["merge", "-q", "other"], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
      await writeRepos(sb, [["conflict", repo]]);
      await scanRepos(sb);
      const want = perEntry(repo);
      assert.equal(want.uncommitted_files, 1);
      assert.deepEqual(await stats(sb, "conflict"), want);
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(g) a repository inside another one's folder, and an entry reached through a symlink", async () => {
    const sb = await makeSb();
    try {
      const outer = join(sb.home, "outer");
      await busyRepo(outer);
      const inner = join(outer, "packages", "inner");
      await mkdir(inner, { recursive: true });
      git(inner, "init", "-q");
      await writeFile(join(inner, "i.txt"), "i\n");
      git(inner, "add", "i.txt");
      git(inner, "commit", "-q", "-m", "inner commit");
      await writeFile(join(inner, "i.txt"), "i changed\n");
      const link = join(sb.home, "outer-link");
      await symlink(join(outer, "packages", "a"), link);
      await writeRepos(sb, [["outer", outer], ["inner", inner], ["outer-a-link", link]]);
      await scanRepos(sb);
      assert.deepEqual(await stats(sb, "outer"), perEntry(outer));
      assert.deepEqual(await stats(sb, "inner"), perEntry(inner));
      assert.deepEqual(await stats(sb, "outer-a-link"), perEntry(link));
      assert.equal((await stats(sb, "inner")).last_commit_subject, "inner commit");
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });

  test("(h) the repository that took longest last time starts first", async () => {
    const sb = await makeSb();
    try {
      const dirs: Array<[string, string]> = [];
      for (const n of ["r1", "r2", "r3"]) {
        const d = join(sb.home, n);
        await mkdir(d, { recursive: true });
        git(d, "init", "-q");
        dirs.push([n, d]);
      }
      await writeRepos(sb, dirs);
      await scanRepos(sb, 1);
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(join(sb.home, ".cache", "ccs", "state.db"));
      for (const [n, ms] of [["r1", 10], ["r2", 300], ["r3", 50]] as const) {
        db.prepare(`UPDATE repo_stats SET scan_duration_ms = ? WHERE name = ?`).run(ms, n);
      }
      db.close();
      await unlink(sb.log);
      await scanRepos(sb, 1);
      const order = (await calls(sb)).filter((x) => x.args.includes("rev-parse")).map((x) => x.cwd);
      assert.deepEqual(order, [join(sb.home, "r2"), join(sb.home, "r3"), join(sb.home, "r1")]);
    } finally {
      await rm(sb.root, { recursive: true, force: true });
    }
  });
});
