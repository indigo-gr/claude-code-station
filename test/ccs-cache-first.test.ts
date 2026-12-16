/**
 * The list first: with a cache from an earlier scan, bin/ccs shows the list
 * from it at once and runs the scan behind it; fzf reloads the list when the
 * scan is done. The first run (no cache) and --refresh scan first.
 *
 * Two kinds of test:
 *   - a stub fzf (records its arguments and the rows it was given, then picks
 *     a row or ends at once): which path ran, the reload bind, a pick made
 *     before the scan ends, the environment the launched command gets;
 *   - the real fzf on a pseudo-terminal (test/tty/ccs_tty.py): the cached
 *     rows on screen, the reload to the new rows with the typed text kept
 *     (and the cursor on the same row where fzf can tell rows apart), and the
 *     frame's warning when the scan fails.
 * The scan is made slow with a `node` first on PATH that sleeps before it
 * starts the scan module (and only that one), so "before the scan is done" is
 * a few seconds wide. It leaves a file while a scan runs, so a test waits for
 * every scan it started before its folder goes.
 *
 * Fictional data only (this folder ships with the package).
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, access } from "node:fs/promises";
import { openSync, closeSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEAD_REGISTRY } from "./tty/fake_registry.ts";

const BIN = fileURLToPath(new URL("../bin", import.meta.url));
const CCS_BIN = join(BIN, "ccs");
const HARNESS = fileURLToPath(new URL("./tty/ccs_tty.py", import.meta.url));
const REAL_NODE = process.execPath;

const ESC = "\u001b";
const DOWN = "\u001b[B";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** A folder can be made in `dir` (a sandbox may not allow /tmp). */
async function canMakeDirIn(dir: string): Promise<boolean> {
  try {
    await rm(await mkdtemp(join(dir, "ccs-probe-")), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function scansRunning(fakeDir: string): Promise<number> {
  return (await readdir(fakeDir)).filter((n) => n.startsWith("scan.") && n.endsWith(".run")).length;
}

async function waitUntil(pred: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pred();
}

// ---------------------------------------------------------------------------
// Sandbox: a HOME with repos.yml, a session, a stub claude and a slow git
// ---------------------------------------------------------------------------

interface Sb {
  root: string;
  home: string;
  tmp: string;
  stubBin: string;
  fakeDir: string;
  claudeLog: string;
  claudeEnv: string;
  stateDb: string;
  lock: string;
  reposYml: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

const SESSION = "cacecace-0000-4000-8000-000000000001";

const REPOS = `version: 1
repos:
  - name: Studio
    path: ~/studio
    description: 制作チーム
  - name: Studio-app
    path: ~/studio/app
    label: App team
  - name: Studio-web
    path: ~/studio/web
    label: Web team
  - name: notes
    path: ~/notes
`;

/** repos.yml with one more entry (appears only once a scan has run). */
const REPOS_PLUS = REPOS + "  - name: zebra-notes\n    path: ~/zebra\n";

const STUB_FZF = `#!/usr/bin/env bash
# --version and the --id-nth probe answer at once; a list is recorded and
# answered from FAKE_FZF_PICK (a row key, "restart:<query>" on the first
# list only, or none) after FAKE_FZF_SLEEP seconds.
if [[ "\${1:-}" == "--version" ]]; then echo "\${FAKE_FZF_VERSION:-0.74.5} (fake)"; exit 0; fi
for a in "$@"; do [[ "$a" == "--filter" || "$a" == --filter=* ]] && { cat >/dev/null; exit 1; }; done
n=$(( $(cat "$FAKE_DIR/n" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$FAKE_DIR/n"
printf '%s\\n' "$@" > "$FAKE_DIR/args.$n"
# The socket ccs asked it to listen on, and the folder it put it in, as they
# are while the list is open (ccs removes the folder when it ends).
sock="" prev=""
for a in "$@"; do
  [[ "$prev" == "--listen" ]] && { sock="$a"; break; }
  prev="$a"
done
if [[ -n "$sock" ]]; then
  { printf '%s\\n' "$sock"; ls -ld "\${sock%/*}"; } > "$FAKE_DIR/sock.$n"
fi
rows=$(cat)
printf '%s\\n' "$rows" > "$FAKE_DIR/rows.$n"
sleep "\${FAKE_FZF_SLEEP:-0}"
pick="\${FAKE_FZF_PICK:-none}"
if [[ "$pick" == restart:* && "$n" == 1 ]]; then
  printf '\\037ccs-restart\\t%s\\n' "\${pick#restart:}"; exit 0
fi
[[ "$pick" == restart:* ]] && pick="\${FAKE_FZF_PICK2:-none}"
while IFS= read -r row; do
  if [[ "$(printf '%s' "$row" | cut -f4)" == "$pick" ]]; then printf '%s\\n' "$row"; exit 0; fi
done <<< "$rows"
exit 1
`;

async function makeSb(): Promise<Sb> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "ccs-first-")));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const stubBin = join(root, "stub-bin");
  const fakeDir = join(root, "fake");
  for (const d of ["studio/app", "studio/web", "notes", "zebra", ".config/ccs", ".claude/projects/p1"]) {
    await mkdir(join(home, d), { recursive: true });
  }
  for (const d of [tmp, stubBin, fakeDir]) await mkdir(d, { recursive: true });
  const claudeLog = join(root, "claude.log");
  const claudeEnv = join(root, "claude.env");
  await writeFile(
    join(stubBin, "claude"),
    `#!/usr/bin/env bash\nprintf '%s|%s\\n' "$PWD" "$*" >> "${claudeLog}"\nenv > "${claudeEnv}"\n`,
    { mode: 0o755 },
  );
  await writeFile(
    join(stubBin, "node"),
    `#!/bin/bash
case " $* " in
  *"/ccs-scan.ts "*|*"/ccs-scan.js "*)
    run="${fakeDir}/scan.$$.run"; : > "$run"
    sleep "\${CCS_TEST_SCAN_DELAY:-0}"
    "${REAL_NODE}" "$@"; rc=$?
    rm -f "$run"; exit $rc ;;
esac
exec "${REAL_NODE}" "$@"
`,
    { mode: 0o755 },
  );
  await writeFile(join(home, ".config", "ccs", "repos.yml"), REPOS);
  const ts = new Date(Date.now() - 3 * 3600_000).toISOString();
  await writeFile(
    join(home, ".claude", "projects", "p1", `${SESSION}.jsonl`),
    [
      { type: "user", cwd: join(home, "studio", "web"), timestamp: ts, message: { role: "user", content: "トップの文字を大きくしたい" } },
      { type: "assistant", cwd: join(home, "studio", "web"), timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "直しました" }] } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [
    "CCS_LANG_RESOLVED", "LC_ALL", "LC_MESSAGES", "LANGUAGE", "CCS_UI", "CCS_CMD", "CCR_CMD",
    "FZF_DEFAULT_OPTS", "FZF_DEFAULT_COMMAND", "CCS_RESTART_QUERY",
  ]) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith("CCS_ACT_")) delete env[k];
  Object.assign(env, {
    PATH: `${stubBin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: tmp,
    LANG: "en_US.UTF-8",
    CCS_LANG: "ja",
    TERM: "xterm-256color",
    CCS_NO_UPDATE_CHECK: "1",
    CCS_UPDATE_REGISTRY: DEAD_REGISTRY,
    FAKE_DIR: fakeDir,
  });
  return {
    root, home, tmp, stubBin, fakeDir, claudeLog, claudeEnv,
    stateDb: join(home, ".cache", "ccs", "state.db"),
    lock: join(home, ".cache", "ccs", "scan.lock"),
    reposYml: join(home, ".config", "ccs", "repos.yml"),
    env,
    cleanup: async () => {
      // A scan left behind by a test must not outlive its folder's removal.
      await waitUntil(async () => (await scansRunning(fakeDir)) === 0, 30_000);
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Build the cache the way an earlier ccs run would (a scan, quick). */
function buildCache(sb: Sb): void {
  const r = spawnSync("bash", [join(BIN, "ccs-tsx.sh"), join(BIN, "ccs-scan.ts"), "--force", "--quiet"], {
    env: { ...sb.env, CCS_TEST_SCAN_DELAY: "0" },
    encoding: "utf-8",
  });
  assert.equal(r.status, 0, r.stderr);
}

async function useFzf(sb: Sb): Promise<void> {
  await writeFile(join(sb.stubBin, "fzf"), STUB_FZF, { mode: 0o755 });
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

/**
 * Run bin/ccs with the stub fzf. Output goes to files, not pipes: a scan left
 * running behind ccs holds no pipe of ours, and ccs's own end is what we time.
 */
async function runCcs(sb: Sb, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  const out = join(sb.root, `out-${Date.now()}-${Math.random()}`);
  const fo = openSync(out + ".1", "w");
  const fe = openSync(out + ".2", "w");
  const t0 = Date.now();
  const r = spawnSync("bash", [CCS_BIN, ...args], { env: { ...sb.env, ...env }, stdio: ["ignore", fo, fe], cwd: sb.home, timeout: 120_000 });
  const ms = Date.now() - t0;
  closeSync(fo);
  closeSync(fe);
  return { code: r.status ?? -1, stdout: readFileSync(out + ".1", "utf-8"), stderr: readFileSync(out + ".2", "utf-8"), ms };
}

async function fzfRun(sb: Sb, n: number): Promise<{ args: string[]; rows: string[] }> {
  return {
    args: (await readFile(join(sb.fakeDir, `args.${n}`), "utf-8")).split("\n"),
    rows: (await readFile(join(sb.fakeDir, `rows.${n}`), "utf-8")).split("\n").filter(Boolean),
  };
}

const keys = (rows: string[]) => rows.map((r) => r.split("\t")[3]).filter(Boolean);
/**
 * The list will be reloaded when the scan behind it ends: on fzf 0.71+ by the
 * scan itself, through the socket (--listen) and the key the reload is bound
 * to; on an older fzf by fzf's own load event (ccs-actions.sh bg-load).
 */
const hasBgBind = (args: string[]) =>
  args.some((a) => /^load:transform:bash '[^']*\/ccs-actions\.sh' bg-load$/.test(a)) ||
  (args.includes("--listen") &&
    args.some((a) => /^f12:reload\(bash '[^']*\/ccs-tsx\.sh' '[^']*\/ccs-list\.(ts|js)'/.test(a)));

async function reposInDb(sb: Sb, table: "repos" | "repo_stats" = "repos"): Promise<string[]> {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(sb.stateDb, { readonly: true });
  try {
    return (db.prepare(`SELECT name FROM ${table} ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Stub fzf
// ---------------------------------------------------------------------------

describe("bin/ccs: the list from the cache first (stub fzf)", () => {
  test("with a cache: the cached rows go to fzf at once and a load bind reloads them; the scan updates the cache behind it", async () => {
    const sb = await makeSb();
    try {
      await useFzf(sb);
      buildCache(sb);
      await writeFile(sb.reposYml, REPOS_PLUS);
      const r = await runCcs(sb, [], { CCS_TEST_SCAN_DELAY: "10" });
      assert.equal(r.code, 0, r.stderr);
      const { args, rows } = await fzfRun(sb, 1);
      assert.ok(hasBgBind(args), args.filter((a) => a.startsWith("load")).join("\n") || "no load bind");
      assert.ok(keys(rows).includes("new:Studio-web"));
      assert.ok(!keys(rows).includes("new:zebra-notes"), "the rows are the cached ones");
      assert.equal(r.stderr, "", "a scan that went well says nothing");
      assert.ok(await waitUntil(async () => (await scansRunning(sb.fakeDir)) === 0, 30_000));
      assert.ok((await reposInDb(sb, "repo_stats")).includes("zebra-notes"), "the scan behind the list updated the cache");
      assert.ok(!(await exists(sb.lock)));
    } finally {
      await sb.cleanup();
    }
  });

  test("the socket for the reload: in a folder only its owner can enter, gone afterwards, never --listen-unsafe", async (t) => {
    const sb = await makeSb();
    // A short TMPDIR: this machine's own tmpdir() can be long enough to take
    // the /tmp path itself (macOS /var/folders/...), so make one in /tmp where
    // that is allowed, and fall back to the sandbox's own.
    const tmpOk = await canMakeDirIn("/tmp");
    const shortTmp = tmpOk ? await mkdtemp("/tmp/ccs-t-") : sb.tmp;
    try {
      await useFzf(sb);
      buildCache(sb);
      // A TMPDIR too long for a Unix socket path (104 bytes on macOS) sends
      // the socket to /tmp instead; bin/ccs draws that line at 70 characters.
      const deepTmp = join(sb.tmp, "d".repeat(40), "e".repeat(40));
      await mkdir(deepTmp, { recursive: true });
      const under = (tmp: string) => (tmp.length > 70 ? "/tmp" : tmp);
      let n = 0;
      for (const tmp of [shortTmp, deepTmp]) {
        const where = under(tmp);
        const label = `TMPDIR ${tmp.length} chars -> ${where}`;
        if (where === "/tmp" && !tmpOk) {
          t.diagnostic(`${label}: skipped, /tmp cannot be written here`);
          continue;
        }
        const r = await runCcs(sb, [], { CCS_TEST_SCAN_DELAY: "1", TMPDIR: tmp });
        assert.equal(r.code, 0, `${label}: ${r.stderr}`);
        const { args } = await fzfRun(sb, ++n);
        assert.ok(args.includes("--listen"), `${label}:\n${args.join("\n")}`);
        assert.ok(!args.some((a) => a.startsWith("--listen-unsafe")), "nothing may run commands through the socket");
        // What the stub saw while the list was open.
        const seen = (await readFile(join(sb.fakeDir, `sock.${n}`), "utf-8")).split("\n");
        const sock = seen[0];
        assert.ok(sock.startsWith(where + "/"), `${label}: ${sock}`);
        assert.match(sock, /\/ccs-sock\.[^/]+\/fzf\.sock$/, label);
        assert.ok(Buffer.byteLength(sock) <= 103, `${label}: a Unix socket path must fit: ${sock}`);
        assert.match(seen[1] ?? "", /^drwx------/, `${label}: the socket's folder: ${seen[1]}`);
        // ccs took the folder with it when it ended.
        assert.equal(await exists(sock.replace(/\/fzf\.sock$/, "")), false, `${label}: the socket's folder is gone`);
        // Counting what is left only works where the folder is ours: /tmp is
        // shared with whatever else is running on this machine.
        if (where === tmp) {
          assert.deepEqual(
            (await readdir(tmp)).filter((x) => x.startsWith("ccs-sock.")),
            [],
            `${label}: nothing left behind`,
          );
        }
      }
      assert.ok(await waitUntil(async () => (await scansRunning(sb.fakeDir)) === 0, 30_000));
    } finally {
      await sb.cleanup();
      if (shortTmp !== sb.tmp) await rm(shortTmp, { recursive: true, force: true });
    }
  });

  test("no cache yet, --refresh, --no-scan: no scan behind the list", async () => {
    const sb = await makeSb();
    try {
      await useFzf(sb);
      // First run: no state.db, so the scan comes first and its rows are there.
      await writeFile(sb.reposYml, REPOS_PLUS);
      let r = await runCcs(sb, []);
      assert.equal(r.code, 0, r.stderr);
      let f = await fzfRun(sb, 1);
      assert.ok(!hasBgBind(f.args));
      assert.ok(keys(f.rows).includes("new:zebra-notes"), "scanned before the list");

      // --refresh with a cache: scans first as well.
      await writeFile(sb.reposYml, REPOS);
      r = await runCcs(sb, ["--refresh"]);
      assert.equal(r.code, 0, r.stderr);
      f = await fzfRun(sb, 2);
      assert.ok(!hasBgBind(f.args));
      assert.ok(!keys(f.rows).includes("new:zebra-notes"), "--refresh showed the new repos.yml");

      // --no-scan with a cache: no scan at all.
      await writeFile(sb.reposYml, REPOS_PLUS);
      r = await runCcs(sb, ["--no-scan"]);
      assert.equal(r.code, 0, r.stderr);
      f = await fzfRun(sb, 3);
      assert.ok(!hasBgBind(f.args));
      assert.ok(!keys(f.rows).includes("new:zebra-notes"));
      assert.ok(!(await reposInDb(sb)).includes("zebra-notes"), "--no-scan did not scan");
    } finally {
      await sb.cleanup();
    }
  });

  test("a cache with nothing to list: the scan is waited for, then the list opens with its rows", async () => {
    const sb = await makeSb();
    try {
      await useFzf(sb);
      // Nothing in the cache to open: it is built from a repos.yml with no
      // entry the list can show (one that is disabled) and no conversation.
      await writeFile(sb.reposYml, "version: 1\nrepos:\n  - name: Studio\n    path: ~/studio\n    disabled: true\n");
      await rm(join(sb.home, ".claude", "projects", "p1"), { recursive: true });
      buildCache(sb);
      await writeFile(sb.reposYml, REPOS_PLUS);
      const r = await runCcs(sb, [], { CCS_TEST_SCAN_DELAY: "1" });
      assert.equal(r.code, 0, r.stderr);
      const f = await fzfRun(sb, 1);
      assert.ok(keys(f.rows).includes("new:zebra-notes"), keys(f.rows).join(" "));
      assert.ok(!hasBgBind(f.args), "nothing left to reload");
    } finally {
      await sb.cleanup();
    }
  });

  test("a pick before the scan is done: ccs launches at once, the scan runs to the end, no lock and no temp file left", async () => {
    const sb = await makeSb();
    try {
      await useFzf(sb);
      buildCache(sb);
      await writeFile(sb.reposYml, REPOS_PLUS);
      const r = await runCcs(sb, [], { CCS_TEST_SCAN_DELAY: "10", FAKE_FZF_PICK: "new:Studio-web" });
      assert.equal(r.code, 0, r.stderr);
      assert.equal((await readFile(sb.claudeLog, "utf-8")).trim(), `${join(sb.home, "studio", "web")}|`);
      assert.equal(await scansRunning(sb.fakeDir), 1, "the scan is still running when ccs is done");
      assert.ok(!(await reposInDb(sb)).includes("zebra-notes"));
      assert.ok(await waitUntil(async () => (await scansRunning(sb.fakeDir)) === 0, 30_000), "the scan ends");
      assert.ok(!(await exists(sb.lock)), "and drops its lock");
      assert.ok((await reposInDb(sb, "repo_stats")).includes("zebra-notes"), "the scan ran to the end");
      const left = (await readdir(sb.tmp)).filter((n) => n.startsWith("ccs-"));
      assert.deepEqual(left, [], "temp files left behind");
    } finally {
      await sb.cleanup();
    }
  });

  test("the launched command gets no CCS_ACT_* and no CCS_RESTART_QUERY (also after a language switch)", async () => {
    const sb = await makeSb();
    try {
      await useFzf(sb);
      buildCache(sb);
      const r = await runCcs(sb, [], { CCS_TEST_SCAN_DELAY: "1", FAKE_FZF_PICK: "new:Studio-web" });
      assert.equal(r.code, 0, r.stderr);
      let env = await readFile(sb.claudeEnv, "utf-8");
      assert.ok(!/^CCS_ACT_/m.test(env), env.split("\n").filter((l) => l.startsWith("CCS_")).join("\n"));
      assert.ok(!/^CCS_RESTART_QUERY=/m.test(env));
      assert.ok(!/^CCS_PRODUCT_VERSION=/m.test(env), "the version ccs decided stays inside ccs");

      // The language switch ends fzf with the restart line; ccs starts again
      // (the scan of the first start may still be running) and then picks.
      await rm(join(sb.fakeDir, "n"));
      await rm(sb.claudeEnv);
      const r2 = await runCcs(sb, [], {
        CCS_TEST_SCAN_DELAY: "2",
        FAKE_FZF_PICK: "restart:web",
        FAKE_FZF_PICK2: "new:Studio-web",
      });
      assert.equal(r2.code, 0, r2.stderr);
      const second = await fzfRun(sb, 2);
      assert.ok(second.args.some((a) => a === "--query=web" || a === "web"), "the query came back after the restart");
      env = await readFile(sb.claudeEnv, "utf-8");
      assert.ok(!/^CCS_ACT_/m.test(env), env.split("\n").filter((l) => l.startsWith("CCS_")).join("\n"));
      assert.ok(!/^CCS_RESTART_QUERY=/m.test(env));
      assert.ok(!/^CCS_PRODUCT_VERSION=/m.test(env), "the version ccs decided stays inside ccs");
    } finally {
      await sb.cleanup();
    }
  });

  test("a failed scan behind the list: the list stays the cached one, the reason is explained after it closes", async () => {
    const sb = await makeSb();
    try {
      await useFzf(sb);
      buildCache(sb);
      await writeFile(sb.reposYml, "version: 2\nrepos: []\n");
      // fzf stays open until the scan has failed (a person looking at the list).
      const r = await runCcs(sb, [], { CCS_TEST_SCAN_DELAY: "0", FAKE_FZF_SLEEP: "10" });
      assert.equal(r.code, 0, r.stderr);
      const f = await fzfRun(sb, 1);
      assert.ok(hasBgBind(f.args));
      assert.ok(keys(f.rows).includes("new:Studio-web"), "the cached rows");
      assert.match(
        r.stderr,
        /設定ファイル（~\/\.config\/ccs\/repos\.yml）を読めなかったので、前の一覧を出しました。[^\n]*\n {4}\[ccs-scan\] fatal: .*repos\.yml: version: 2 は使えません（使えるのは 1 だけです）$/m,
      );
      assert.doesNotMatch(r.stderr, /continuing with stale DB|scan failed/);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("ccs-actions.sh bg-load / bg-list (fzf's load event while the scan runs)", () => {
  const act = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync("bash", [join(BIN, "ccs-actions.sh"), ...args], { env: { ...process.env, ...env }, encoding: "utf-8", timeout: 30_000 });

  test("first load: one reload-sync through bg-list; later loads: the label only when the scan failed", async () => {
    const root = await mkdtemp(join(tmpdir(), "ccs-bgload-"));
    try {
      const rc = join(root, "rc");
      const mark = join(root, "rc.reloaded");
      const env = { CCS_ACT_BG_RC: rc, CCS_ACT_BG_MARK: mark, CCS_ACT_BG_FAILED_LABEL: "LABEL-FAILED" };
      let r = act(env, "bg-load");
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^reload-sync\(bash '[^']*\/ccs-actions\.sh' bg-list\)\n$/);
      assert.ok(await exists(mark));
      r = act(env, "bg-load");
      assert.equal(r.stdout, "", "no result yet: nothing");
      await writeFile(rc, "0\n");
      r = act(env, "bg-load");
      assert.equal(r.stdout, "", "a scan that went well: nothing");
      await writeFile(rc, "1\n");
      r = act(env, "bg-load");
      assert.equal(r.stdout, "change-list-label(LABEL-FAILED)\n");
      // Not started from bin/ccs (no rc or mark): nothing.
      assert.equal(act({}, "bg-load").stdout, "");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("bg-list waits for the scan's result, then lists with the list's own flags", async () => {
    const root = await mkdtemp(join(tmpdir(), "ccs-bglist-"));
    try {
      const rc = join(root, "rc");
      // A stand-in list module (run by ccs-tsx.sh) that prints its arguments.
      const mod = join(root, "list.ts");
      await writeFile(mod, "console.log('LIST ' + process.argv.slice(2).join(' '));\n");
      setTimeout(() => void writeFile(rc, "0\n"), 1500);
      const t0 = Date.now();
      const r = await new Promise<{ stdout: string; status: number | null }>((resolve) => {
        const p = spawn("bash", [join(BIN, "ccs-actions.sh"), "bg-list"], {
          env: { ...process.env, CCS_ACT_BG_RC: rc, CCS_ACT_LIST_MOD: mod, CCS_ACT_LIST_ARGS: "--new --lang ja" },
        });
        let out = "";
        p.stdout.on("data", (d: Buffer) => (out += d.toString()));
        p.on("close", (status: number | null) => resolve({ stdout: out, status }));
      });
      assert.equal(r.status, 0);
      assert.ok(Date.now() - t0 >= 1400, "waited for the result file");
      assert.equal(r.stdout, "LIST --new --lang ja\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Real fzf on a pty
// ---------------------------------------------------------------------------

function skipReason(): string | false {
  if (spawnSync("python3", ["--version"]).status !== 0) return "python3 not on PATH";
  const v = spawnSync("fzf", ["--version"], { encoding: "utf-8" });
  const m = /^(\d+)\.(\d+)/.exec(v.stdout ?? "");
  if (v.status !== 0 || !m) return "fzf not on PATH";
  if (Number(m[1]) === 0 && Number(m[2]) < 61) return `fzf ${m[0]} < 0.61`;
  return false;
}

/** The fzf on PATH can keep the cursor on a row by its key (--id-nth). */
function fzfTracksById(): boolean {
  return spawnSync("fzf", ["--id-nth=4", "--filter", "x"], { input: "", encoding: "utf-8" }).status !== 2;
}

type Step =
  | { wait: string; timeout?: number }
  | { wait_gone: string; timeout?: number }
  | { send: string }
  | { settle: number; timeout?: number }
  | { snap: string }
  | { exit: number };

interface TtyResult {
  snaps: Record<string, string[]>;
  times: Record<string, number>;
  exit: number | null;
  tail: string[];
  error: string | null;
}

function runTty(sb: Sb, steps: Step[], env: NodeJS.ProcessEnv): TtyResult {
  const script = join(sb.root, `steps-${Date.now()}.json`);
  writeFileSync(script, JSON.stringify(steps));
  const r = spawnSync(
    "python3",
    ["-I", "-B", HARNESS, "--cols", "120", "--rows", "36", "--script", script, "--", "bash", CCS_BIN],
    { encoding: "utf-8", env: { ...sb.env, ...env }, cwd: sb.home, timeout: 150_000 },
  );
  assert.equal(r.status, 0, `harness failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as TtyResult;
}

/** The line holding the pointer (▶) in the list's column. */
function pointed(screen: string[]): string {
  return (screen.find((l) => l.split("││")[0].includes("▶")) ?? "").split("││")[0];
}

const ptyReason = skipReason();

describe("bin/ccs: the list from the cache first (real fzf, pty)", { skip: ptyReason }, () => {
  test("the cached rows at once; the new rows after the scan, with the typed text kept", async () => {
    const sb = await makeSb();
    try {
      buildCache(sb);
      await writeFile(sb.reposYml, REPOS_PLUS);
      const r = runTty(
        sb,
        [
          { wait: "えらぶ", timeout: 30 },
          { wait: "Web team", timeout: 30 },
          { snap: "cached" },
          { send: "note" },
          // Not "settle": fzf's spinner turns until the reload is done.
          { wait: "🔎 note", timeout: 10 },
          { snap: "typed" },
          { wait: "zebra-notes", timeout: 40 },
          { settle: 0.8 },
          { snap: "reloaded" },
          { send: ESC },
          { exit: 30 },
        ],
        { CCS_TEST_SCAN_DELAY: "15" },
      );
      assert.equal(r.error, null, r.tail.join("\n"));
      const text = (n: string) => r.snaps[n].join("\n");
      assert.ok(!text("cached").includes("zebra-notes"), text("cached"));
      assert.ok(!text("typed").includes("zebra-notes"), "typed before the scan was done:\n" + text("typed"));
      assert.ok(r.snaps.typed.some((l) => l.includes("🔎 note")), text("typed"));
      assert.ok(r.snaps.reloaded.some((l) => l.includes("🔎 note")), "the typed text stays:\n" + text("reloaded"));
      assert.ok(r.snaps.reloaded.some((l) => l.split("││")[0].includes("zebra-notes")), text("reloaded"));
      assert.equal(r.exit, 0);
      assert.ok(r.tail.some((l) => l.includes("やめました")));
      assert.ok(!r.tail.some((l) => l.includes("読めなかった")), r.tail.join("\n"));
      assert.ok(await waitUntil(async () => !(await exists(sb.lock)), 20_000));
    } finally {
      await sb.cleanup();
    }
  });

  test("the cursor stays on its row when the reload removes a row above it (fzf with --id-nth)", {
    skip: fzfTracksById() ? false : "fzf without --id-nth",
  }, async () => {
    const sb = await makeSb();
    try {
      buildCache(sb);
      // App team goes away: Web team moves up one row after the reload.
      // The cursor starts on the first project under the heading (notes), so
      // notes → Studio → App team → Web team is three presses.
      await writeFile(sb.reposYml, REPOS.replace("  - name: Studio-app\n    path: ~/studio/app\n    label: App team\n", ""));
      const r = runTty(
        sb,
        [
          { wait: "えらぶ", timeout: 30 },
          { wait: "Web team", timeout: 30 },
          { send: DOWN + DOWN + DOWN },
          { wait: "▶    📁 Web team", timeout: 10 },
          { snap: "before" },
          { wait_gone: "App team", timeout: 40 },
          { settle: 0.8 },
          { snap: "after" },
          { send: ESC },
          { exit: 30 },
        ],
        { CCS_TEST_SCAN_DELAY: "15" },
      );
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.match(pointed(r.snaps.before), /Web team/, r.snaps.before.join("\n"));
      assert.ok(r.snaps.before.join("\n").includes("App team"), "before the reload");
      assert.match(pointed(r.snaps.after), /Web team/, r.snaps.after.join("\n"));
    } finally {
      await sb.cleanup();
    }
  });

  test("Enter opens the row the cursor was on — before, during and after the reload behind the list", {
    skip: fzfTracksById() ? false : "fzf without --id-nth",
  }, async () => {
    const sb = await makeSb();
    try {
      buildCache(sb);
      // zebra-notes appears when the scan behind the list is done, so the rows
      // move under the cursor between "before" and "after".
      await writeFile(sb.reposYml, REPOS_PLUS);
      const web = join(sb.home, "studio", "web");
      /** Put the cursor on Web team, wait for `when`, press Enter. */
      const press = async (when: Step[], delay: string) => {
        await rm(sb.claudeLog, { force: true });
        const r = runTty(
          sb,
          [
            { wait: "えらぶ", timeout: 30 },
            { wait: "Web team", timeout: 30 },
            { send: DOWN + DOWN + DOWN },
            { wait: "▶    📁 Web team", timeout: 10 },
            ...when,
            { snap: "pressed" },
            { send: "\r" },
            { exit: 60 },
          ],
          { CCS_TEST_SCAN_DELAY: delay },
        );
        assert.equal(r.error, null, r.tail.join("\n"));
        assert.equal(r.exit, 0, r.tail.join("\n"));
        await waitUntil(async () => await exists(sb.claudeLog), 10_000);
        return { ...r, launched: (await readFile(sb.claudeLog, "utf-8")).trim() };
      };
      // Before the reload: the cached rows are what is on screen.
      let r = await press([], "15");
      assert.ok(!r.snaps.pressed.join("\n").includes("zebra-notes"), "the reload had not run yet");
      assert.match(pointed(r.snaps.pressed), /Web team/, r.snaps.pressed.join("\n"));
      assert.equal(r.launched, `${web}|`, "the row the cursor was on");
      // While the scan is still running, a moment later.
      r = await press([{ settle: 1.5 }], "15");
      assert.ok(!r.snaps.pressed.join("\n").includes("zebra-notes"), "the reload had not run yet");
      assert.match(pointed(r.snaps.pressed), /Web team/, r.snaps.pressed.join("\n"));
      assert.equal(r.launched, `${web}|`, "the row the cursor was on");
      // After the reload: the cursor is held on its row by the row's key.
      r = await press([{ wait: "zebra-notes", timeout: 40 }, { settle: 0.8 }], "2");
      assert.match(pointed(r.snaps.pressed), /Web team/, r.snaps.pressed.join("\n"));
      assert.equal(r.launched, `${web}|`, "the row the cursor was on after the reload");
      // A scan still running when the pty closes is not counted here: closing
      // the terminal is the harness ending, which is not what happens when
      // ccs hands the terminal to the command it launched. That a scan runs
      // to its end after a pick is covered with the stub fzf, where no
      // terminal goes away ("a pick before the scan is done …").
    } finally {
      await sb.cleanup();
    }
  });

  test("a broken repos.yml with a cache: the cached list opens, the frame warns, the reason comes after Esc", async () => {
    const sb = await makeSb();
    try {
      buildCache(sb);
      await writeFile(sb.reposYml, "version: 2\nrepos: []\n");
      const r = runTty(
        sb,
        [
          { wait: "えらぶ", timeout: 30 },
          { wait: "Web team", timeout: 30 },
          { wait: "設定ファイルを読めませんでした", timeout: 40 },
          { settle: 0.5 },
          { snap: "warned" },
          { send: ESC },
          { exit: 30 },
        ],
        { CCS_TEST_SCAN_DELAY: "1" },
      );
      assert.equal(r.error, null, r.tail.join("\n"));
      // The label is wider than the list's column here: it covers the corner.
      const top = r.snaps.warned.find((l) => l.includes("えらぶ") && l.includes("設定ファイル")) ?? "";
      assert.match(top, /えらぶ {2}⚠\uFE0F? 設定ファイルを読めませんでした/, r.snaps.warned.join("\n"));
      assert.ok(r.snaps.warned.join("\n").includes("Web team"), "the cached list stays");
      const tail = r.tail.join("\n");
      assert.match(tail, /設定ファイル（~\/\.config\/ccs\/repos\.yml）を読めなかったので、前の一覧を出しました/);
      assert.match(tail, /version: 2 は使えません/);
    } finally {
      await sb.cleanup();
    }
  });
});
