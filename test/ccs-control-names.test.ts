/**
 * Names that carry characters a terminal acts on: DEL, C1
 * (U+0080-U+009F) and the marks that reorder displayed text (U+061C,
 * U+200E-U+200F, U+202A-U+202E, U+2066-U+2069).
 *
 * What a caller relies on, and what these tests hold:
 *  - ccs never writes such a name: `repo add` refuses it like a label or a
 *    description (invalid_value), and `ccs init --auto-discover` does not
 *    suggest such a folder. C0 stays unsafe_characters. A ZWJ emoji is fine;
 *  - a name written by hand is still read, and stays the key as
 *    written (the hidden key column, `--repo`, the `list --json` value);
 *  - what is drawn (the shown columns of the list, the preview, a
 *    header without a label) never carries those characters;
 *  - JSON on stdout writes them (and U+2028-U+2029) as \uXXXX: the parsed
 *    value is the same, the raw bytes on a terminal are not there.
 *
 * No real repos.yml or Claude Code is touched: HOME / XDG / TMPDIR are a temp
 * directory, fzf and claude are stubs, values are made up.
 *
 * CCS_TEST_BIN: run the same cases against another build's bin/ccs.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const CCS_BIN = process.env.CCS_TEST_BIN ?? fileURLToPath(new URL("../bin/ccs", import.meta.url));
const BIN_DIR = dirname(CCS_BIN);
// The modules run on Node itself (it strips the types of the .ts sources).
const NODE = process.execPath;

const RLO = "\u202e";
const LRI = "\u2066";
const ALM = "\u061c";
const C1 = "\u009b";
const DEL = "\u007f";
const LS = "\u2028";
/** Everything a terminal acts on that JSON.stringify leaves raw (C0 it already escapes). */
const RAW = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069]/;

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

const FAKE_FZF = `#!/usr/bin/env bash
if [[ "\${1:-}" == "--version" ]]; then echo "0.65.0 (fake)"; exit 0; fi
cat > "$FAKE_FZF_ROWS"
exit 130
`;

interface Box {
  root: string;
  home: string;
  reposYml: string;
  stubBin: string;
  tmp: string;
  fzfRows: string;
  cleanup: () => Promise<void>;
}

async function makeBox(): Promise<Box> {
  const root = await mkdtemp(join(tmpdir(), "ccs-ctl-"));
  const home = join(root, "home");
  const stubBin = join(root, "stub-bin");
  const tmp = join(root, "tmp");
  for (const d of [home, stubBin, tmp, join(home, ".config", "ccs")]) await mkdir(d, { recursive: true });
  await writeFile(join(stubBin, "fzf"), FAKE_FZF, { mode: 0o755 });
  await writeFile(join(stubBin, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  return {
    root,
    home,
    reposYml: join(home, ".config", "ccs", "repos.yml"),
    stubBin,
    tmp,
    fzfRows: join(root, "fzf-rows.txt"),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function dirs(box: Box, ...names: string[]): Promise<void> {
  for (const d of names) await mkdir(join(box.home, d), { recursive: true });
}

type Lang = "ja" | "en";
const LANGS: readonly Lang[] = ["ja", "en"];

/**
 * The language is set by each test, never taken from the shell that runs it:
 * the language variables are dropped and LANG is fixed. A test that reads
 * the words passes CCS_LANG (bin/ccs) or CCS_LANG_RESOLVED (a module alone).
 */
function envFor(box: Box, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LANG: "en_US.UTF-8",
    PATH: `${box.stubBin}:${process.env.PATH ?? ""}`,
    HOME: box.home,
    XDG_CONFIG_HOME: join(box.home, ".config"),
    XDG_CACHE_HOME: join(box.home, ".cache"),
    TMPDIR: box.tmp,
    COLUMNS: "120",
    FAKE_FZF_ROWS: box.fzfRows,
    CCS_NO_UPDATE_CHECK: "1",
    CCS_TSX_REAL: NODE,
  };
  for (const k of ["CCS_CMD", "CCR_CMD", "CCS_UI", "CCS_UPDATE_REGISTRY", "CCS_TEST_EDIT_PAUSE_MS"]) delete env[k];
  for (const k of ["CCS_LANG", "CCS_LANG_RESOLVED", "LC_ALL", "LC_MESSAGES"]) delete env[k];
  return { ...env, ...extra };
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function run(box: Box, args: string[], lang?: Lang): Result {
  const res = spawnSync("bash", [CCS_BIN, ...args], {
    encoding: "utf-8",
    env: envFor(box, lang ? { CCS_LANG: lang } : {}),
    cwd: box.root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

interface Answer {
  status: string;
  reasons: { code: string }[];
  [key: string]: unknown;
}

function json(res: Result, what: string): Answer {
  try {
    return JSON.parse(res.stdout) as Answer;
  } catch {
    assert.fail(`${what}: stdout is not one JSON object: ${res.stdout}\n${res.stderr}`);
  }
}

/** `ccs <args> --json` with this exit code and reason word. */
function expect(box: Box, args: string[], code: number, word: string): Answer {
  const res = run(box, [...args, "--json"]);
  const a = json(res, args.join(" "));
  assert.deepEqual([res.code, a.reasons.map((r) => r.code)], [code, [word]], `ccs ${args.join(" ")}: ${res.stdout}${res.stderr}`);
  return a;
}

/** The rows the picker hands to fzf, split into columns. */
async function rows(box: Box): Promise<string[][]> {
  await rm(box.fzfRows, { force: true });
  const res = run(box, []);
  assert.equal(res.code, 0, res.stderr);
  const text = await readFile(box.fzfRows, "utf-8");
  return text.split("\n").filter((l) => l !== "").map((l) => l.split("\t"));
}

/** What fzf runs for the preview pane: ccs-preview.ts {4} {5} (the card), in the language bin/ccs passes on. */
function preview(box: Box, key: string, lang: Lang): Result {
  const args = [join(BIN_DIR, "ccs-tsx.sh"), join(BIN_DIR, "ccs-preview.ts"), key, ""];
  const res = spawnSync("bash", args, {
    encoding: "utf-8",
    env: envFor(box, { CCS_LANG_RESOLVED: lang }),
    cwd: box.root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const TWO = "version: 1\nrepos:\n  - name: web\n    path: ~/w/web\n  - name: api\n    path: ~/w/api\n";

// ---------------------------------------------------------------------------
// What ccs writes
// ---------------------------------------------------------------------------

describe("names ccs writes", () => {
  test("repo add --name with a text-direction mark, C1 or DEL: exit 6, invalid_value, repos.yml untouched", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api", "q/new");
      await writeFile(box.reposYml, TWO);
      for (const [label, name] of [
        ["U+202E", `a${RLO}b`],
        ["U+2066", `a${LRI}b`],
        ["U+061C", `a${ALM}b`],
        ["U+009B", `a${C1}b`],
        ["U+007F", `a${DEL}b`],
      ] as const) {
        expect(box, ["repo", "add", join(box.home, "q", "new"), "--name", name], 6, "invalid_value");
        assert.equal(await readFile(box.reposYml, "utf-8"), TWO, label);
      }
    } finally {
      await box.cleanup();
    }
  });

  test("repo add --name with a tab (C0): exit 6, unsafe_characters, repos.yml untouched", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api", "q/new");
      await writeFile(box.reposYml, TWO);
      expect(box, ["repo", "add", join(box.home, "q", "new"), "--name", "a\tb"], 6, "unsafe_characters");
      assert.equal(await readFile(box.reposYml, "utf-8"), TWO);
    } finally {
      await box.cleanup();
    }
  });

  test("repo add --name with a ZWJ emoji is accepted (the joiner is not refused)", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api", "q/new");
      await writeFile(box.reposYml, TWO);
      const family = "\u{1F468}\u200d\u{1F469}";
      const a = expect(box, ["repo", "add", join(box.home, "q", "new"), "--name", family], 0, "ok");
      assert.deepEqual(a.repo, { name: family, created_config: false });
      const listed = json(run(box, ["list", "--json"]), "list --json");
      assert.ok((listed.repos as { name: string }[]).some((r) => r.name === family));
    } finally {
      await box.cleanup();
    }
  });

  test("repo add without --name in a folder whose name has U+202E: exit 6, invalid_value", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api", `q/x${RLO}y`);
      await writeFile(box.reposYml, TWO);
      expect(box, ["repo", "add", join(box.home, "q", `x${RLO}y`)], 6, "invalid_value");
      assert.equal(await readFile(box.reposYml, "utf-8"), TWO);
    } finally {
      await box.cleanup();
    }
  });

  test("ccs init --auto-discover does not suggest a folder whose name has U+202E or U+009B; the others still are", async () => {
    const { buildCandidates } = (await import(pathToFileURL(join(BIN_DIR, "ccs-init.ts")).href)) as {
      buildCandidates: (found: string[], existing: { names: Set<string>; paths: Set<string> }, home: string) => { name: string; path: string }[];
    };
    const home = "/home/someone";
    const write = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write; // the skip notices
    let got: { name: string; path: string }[];
    try {
      got = buildCandidates(
        [`${home}/w/a${RLO}b`, `${home}/w/c${C1}d`, `${home}/w/plain`, `${home}/w/café`],
        { names: new Set(), paths: new Set() },
        home,
      );
    } finally {
      process.stderr.write = write;
    }
    assert.deepEqual(got, [
      { name: "plain", path: "~/w/plain" },
      { name: "café", path: "~/w/café" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// What ccs reads and draws
// ---------------------------------------------------------------------------

describe("a name written by hand", () => {
  test("is read; list --json keeps the value, and the bytes on stdout carry no U+202E", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api");
      await writeFile(box.reposYml, `version: 1\nrepos:\n  - name: "x${RLO}y"\n    path: ~/w/web\n  - name: api\n    path: ~/w/api\n`);
      const res = run(box, ["list", "--json"]);
      assert.equal(res.code, 0, res.stderr);
      assert.doesNotMatch(res.stdout, RAW, "no raw control or reordering character on stdout");
      assert.match(res.stdout, /\\u202e/i, "written as an escape");
      assert.deepEqual((json(res, "list --json").repos as { name: string }[]).map((r) => r.name), [`x${RLO}y`, "api"]);
    } finally {
      await box.cleanup();
    }
  });

  test("the picker draws it without U+202E in columns 1-3; the key in column 4 stays as written", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api");
      await writeFile(box.reposYml, `version: 1\nrepos:\n  - name: "x${RLO}y"\n    path: ~/w/web\n  - name: api\n    path: ~/w/api\n`);
      const all = await rows(box);
      const row = all.find((r) => r[3] === `new:x${RLO}y`);
      assert.ok(row, `the row keeps its key: ${JSON.stringify(all.map((r) => r[3]))}`);
      for (const r of all) assert.doesNotMatch(r.slice(0, 3).join("\t"), RAW, `shown columns of ${JSON.stringify(r[3])}`);
      assert.match(row.slice(0, 3).join(" "), /x y/, "the name is drawn without the mark");
    } finally {
      await box.cleanup();
    }
  });

  test("the card draws it without U+202E, with a label or without", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api");
      for (const [what, entry] of [
        ["no label", `  - name: "x${RLO}y"\n    path: ~/w/web\n`],
        ["with a label", `  - name: "x${RLO}y"\n    path: ~/w/web\n    label: Web front\n`],
      ] as const) {
        await writeFile(box.reposYml, `version: 1\nrepos:\n${entry}  - name: api\n    path: ~/w/api\n`);
        await rows(box); // scan, so the preview reads a fresh cache
        const shown = what === "no label" ? "x y" : "Web front";
        for (const lang of LANGS) {
          const res = preview(box, `new:x${RLO}y`, lang);
          assert.equal(res.code, 0, `${what} ${lang}: ${res.stderr}`);
          assert.doesNotMatch(res.stdout, RAW, `${what} ${lang}: ${JSON.stringify(res.stdout.slice(0, 300))}`);
          // The card's title is the label, or the name cleaned when there is none.
          const title = lang === "ja" ? `✨ ${shown} で、新しく Claude Code を始めます` : `✨ Start Claude Code in ${shown}`;
          assert.ok(res.stdout.includes(title), `${what} ${lang}: the title ${JSON.stringify(title)}: ${JSON.stringify(res.stdout.slice(0, 300))}`);
        }
      }
    } finally {
      await box.cleanup();
    }
  });
});

describe("JSON on stdout", () => {
  test("list, doctor and sessions write DEL, C1, reordering marks and U+2028 as escapes; the parsed values are the same", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w/web", "w/api");
      const description = `odd ${DEL} ${C1} ${RLO} ${LS} text`;
      await writeFile(
        box.reposYml,
        `version: 1\nrepos:\n  - name: web\n    path: ~/w/web\n    description: "odd \\x7F \\x9B \\u202E \\u2028 text"\n  - name: api\n    path: ~/w/api\n`,
      );
      const listed = run(box, ["list", "--json"]);
      assert.equal(listed.code, 0, listed.stderr);
      assert.doesNotMatch(listed.stdout, RAW, "list --json");
      const web = (json(listed, "list --json").repos as { name: string; description: string }[]).find((r) => r.name === "web");
      assert.equal(web?.description, description, "the parsed description is what repos.yml says");

      const project = join(box.home, ".claude", "projects", "-made-up-web");
      await mkdir(project, { recursive: true });
      await writeFile(
        join(project, "00000001-1111-4222-8333-444444444444.jsonl"),
        JSON.stringify({ type: "user", cwd: join(box.home, "w", "web"), timestamp: new Date().toISOString(), message: { content: `first ${DEL}${C1}${RLO}${LS} line` } }) + "\n",
      );
      for (const args of [["doctor", "--json"], ["sessions", "--json", "--with-titles"], ["sessions", "--json"]]) {
        const res = run(box, args);
        assert.ok([0, 1].includes(res.code), `${args.join(" ")}: ${res.stdout}${res.stderr}`);
        assert.doesNotMatch(res.stdout, RAW, args.join(" "));
        json(res, args.join(" "));
      }
    } finally {
      await box.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// The notices on stderr
// ---------------------------------------------------------------------------
// A notice names what repos.yml says — a name, a path, the text of a YAML
// error — and those are shown as they were written, not cleaned. So the line
// itself escapes what a terminal acts on (C0 with ESC, DEL, C1, the marks
// that reorder text, U+2028-U+2029) as \uXXXX, and leaves everything else —
// Japanese, emoji, the em dash in the notice — exactly as it is.

/** C0 too: what a plain stderr line must not pass on as written. */
const RAW_TEXT = new RegExp(
  "[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f" +
    "\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2028\\u2029\\u2066-\\u2069]",
);
const esc = (c: string) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0");

describe("notices on stderr", () => {
  test("a name written with U+202E: the warning and the scan's line escape it, nothing raw is left", async () => {
    const box = await makeBox();
    try {
      // The folder is not made: the entry warns (its name is in the line)
      // and the scan of that entry fails (its name is in that line too).
      await writeFile(
        box.reposYml,
        `version: 1\nrepos:\n  - name: lock${RLO}ed\n    path: ~/gone\n`,
      );
      const res = run(box, [], "en");
      assert.equal(res.code, 0, res.stderr);
      assert.doesNotMatch(res.stderr, RAW_TEXT, res.stderr);
      const want = `lock${esc(RLO)}ed`;
      assert.ok(res.stderr.includes(`[ccs] path not found: ~/gone (repos[0] "${want}")`), res.stderr);
      assert.ok(res.stderr.includes(`[ccs-scan] ${want}: path not found:`), res.stderr);
    } finally {
      await box.cleanup();
    }
  });

  test("a Japanese and emoji name is shown as it was written", async () => {
    const box = await makeBox();
    try {
      const name = "制作チーム🎬";
      await writeFile(box.reposYml, `version: 1\nrepos:\n  - name: ${name}\n    path: ~/gone\n`);
      const res = run(box, [], "en");
      assert.equal(res.code, 0, res.stderr);
      assert.ok(res.stderr.includes(`[ccs-scan] ${name}: path not found:`), res.stderr);
      assert.ok(!res.stderr.includes("\\u"), `nothing was escaped away\n${res.stderr}`);
    } finally {
      await box.cleanup();
    }
  });

  test("the fatal line of a value repos.yml cannot have escapes DEL, C1 and U+202E", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w");
      for (const [what, bad] of [["U+202E", RLO], ["DEL", DEL], ["C1", C1]] as const) {
        await writeFile(
          box.reposYml,
          `version: 1\ndefaults:\n  ui: "fan${bad}cy"\nrepos:\n  - name: web\n    path: ~/w\n`,
        );
        const res = run(box, [], "en");
        assert.equal(res.code, 0, `${what}: ${res.stderr}`);
        assert.doesNotMatch(res.stderr, RAW_TEXT, `${what}: ${res.stderr}`);
        assert.ok(
          res.stderr.includes(`[ccs-scan] fatal:`) && res.stderr.includes(`fan${esc(bad)}cy`),
          `${what}: ${res.stderr}`,
        );
      }
    } finally {
      await box.cleanup();
    }
  });

  test("a YAML error keeps its own lines, and still escapes what a terminal acts on", async () => {
    const box = await makeBox();
    try {
      // The parser's message is several lines (the line it stopped on, then
      // the text around it): a notice people read, so the line breaks stay.
      await writeFile(
        box.reposYml,
        `version: 1\nrepos:\n  - name: we${RLO}b\n  path: ~/w\n`,
      );
      const res = run(box, [], "en");
      assert.equal(res.code, 0, res.stderr);
      assert.doesNotMatch(res.stderr, RAW_TEXT, res.stderr);
      const fatal = res.stderr.split("\n").findIndex((l) => l.includes("[ccs-scan] fatal:"));
      assert.ok(fatal >= 0, res.stderr);
      assert.ok(
        res.stderr.split("\n").length > fatal + 2,
        `the parser's own lines are folded into one\n${res.stderr}`,
      );
      assert.ok(!res.stderr.includes(esc("\n")), `a line break was written as an escape\n${res.stderr}`);
    } finally {
      await box.cleanup();
    }
  });

  test("the machine interface's human line escapes a note and a reason's detail", async () => {
    // One answer per process (emit answers once), so each case gets a module
    // instance of its own — the query string is what makes Node load it again.
    const MACHINE = pathToFileURL(join(BIN_DIR, "ccs-machine.ts")).href;  // the build under test
    const say = async (n: number, outcome: unknown): Promise<string> => {
      const { emit } = (await import(`${MACHINE}?case=${n}`)) as typeof import("../bin/ccs-machine.ts");
      const lines: string[] = [];
      const write = process.stderr.write;
      process.stderr.write = ((s: string) => {
        lines.push(String(s));
        return true;
      }) as typeof process.stderr.write;
      try {
        emit("doctor", outcome as Parameters<typeof emit>[1], false);
      } finally {
        process.stderr.write = write;
      }
      assert.equal(lines.length, 1, lines.join(""));
      return lines[0];
    };
    const note = await say(1, { status: "rejected", reasons: [], note: `see ${RLO}${DEL} this` });
    const words = await say(2, {
      status: "rejected",
      reasons: [{ vocab: "ccs.cli", code: "invalid_value", detail: `a${C1}b` }],
    });
    for (const line of [note, words]) assert.doesNotMatch(line, RAW_TEXT, line);
    assert.ok(note.includes(`see ${esc(RLO)}${esc(DEL)} this`), note);
    assert.ok(words.includes(`invalid_value (a${esc(C1)}b)`), words);
  });
  // The settings folder's name comes from the environment, not from
  // repos.yml, and `ccs init`'s own line names the file it wrote into.
  test("the line after adding entries escapes the settings path, and keeps a Japanese one", async () => {
    const box = await makeBox();
    try {
      await dirs(box, "w", "w2");
      for (const [what, folder, shown] of [
        ["U+202E", `cfg${RLO}dir`, `cfg${esc(RLO)}dir`],
        ["Japanese and emoji", "設定\u{1f4c1}", "設定\u{1f4c1}"],
      ] as const) {
        const cfg = join(box.home, folder);
        await mkdir(join(cfg, "ccs"), { recursive: true });
        await writeFile(
          join(cfg, "ccs", "repos.yml"),
          `version: 1\nrepos:\n  - name: web\n    path: ~/w\n`,
        );
        const res = spawnSync(NODE, [join(BIN_DIR, "ccs-init.ts"), "append"], {
          encoding: "utf-8",
          env: envFor(box, { XDG_CONFIG_HOME: cfg, CCS_LANG_RESOLVED: "en" }),
          input: `w2\t${join(box.home, "w2")}\n`,
        });
        assert.equal(res.status, 0, `${what}: ${res.stderr}`);
        assert.doesNotMatch(res.stderr ?? "", RAW_TEXT, `${what}: ${res.stderr}`);
        assert.ok(
          (res.stderr ?? "").includes(`${shown}/ccs/repos.yml`),
          `${what}: ${res.stderr}`,
        );
      }
    } finally {
      await box.cleanup();
    }
  });
});
