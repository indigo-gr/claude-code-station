/**
 * The action row above the list (v0.7.1): Settings, Language, Help.
 *
 * One row under the title: "⚙ Settings   🌐 English / 日本語   ? Help" with
 * the keys (F1)(F2)(F3) when they fit; narrower, the key names go, then the
 * words, but every item keeps its symbol and stays clickable. F1 shows the help
 * in the Details pane and F2 the settings, where the on/off settings can be
 * switched (the same key again goes back); F3 switches the language (Ctrl-L
 * stays fzf's), and a click on an item does the same as its key. The language is written with
 * `ccs config set defaults.language` and ccs opens again in it, keeping what
 * was typed. When CCS_LANG or --lang= decides the language, nothing is written
 * and one short line says so. With no repos.yml, F3 creates it.
 * `defaults.action_row: false` hides the row; the keys still work.
 *
 * The pty tests run bin/ccs on a real fzf (test/tty/ccs_tty.py); run the file
 * again with fzf 0.61.0 first on PATH for the oldest fzf ccs supports.
 *
 * PENDING: set it to a reason to mark every test here todo (it runs, and a
 * failure is reported without failing the run), as while the row was being
 * written.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, stat, chmod, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEAD_REGISTRY } from "./tty/fake_registry.ts";

const PENDING: string | false = false;

const CCS_BIN = process.env.CCS_TEST_BIN ?? fileURLToPath(new URL("../bin/ccs", import.meta.url));
const HARNESS = fileURLToPath(new URL("./tty/ccs_tty.py", import.meta.url));

function fzfSkip(): string | false {
  if (spawnSync("python3", ["--version"]).status !== 0) return "python3 not on PATH";
  const v = spawnSync("fzf", ["--version"], { encoding: "utf-8" });
  const m = /^(\d+)\.(\d+)/.exec(v.stdout ?? "");
  if (v.status !== 0 || !m) return "fzf not on PATH";
  if (Number(m[1]) === 0 && Number(m[2]) < 61) return `fzf ${m[0]} < 0.61`;
  return false;
}

type Lang = "ja" | "en";

/** The words each language puts on the screen (v0.6.0 words plus the row). */
const WORDS = {
  ja: {
    title: "Claude Code をはじめる",
    search: "さがす",
    pick: "えらぶ",
    details: "中身",
    guide: "Enter: ひらく",
    settings: "設定",
    help: "ヘルプ",
    usage: "使い方",
    heading: "ここは区切りの行です",
    cancelled: "やめました",
  },
  en: {
    title: "Start Claude Code",
    search: "Search",
    pick: "Pick",
    details: "Details",
    guide: "Enter: open",
    settings: "Settings",
    help: "Help",
    usage: "Usage",
    heading: "This is a divider",
    cancelled: "Cancelled",
  },
} as const;

const ENTER = "\r";
const ESC = "\u001b";
const DOWN = "\u001b[B";
const UP = "\u001b[A";
const F1 = "\u001bOP";
const F2 = "\u001bOQ";
const F3 = "\u001bOR";
const CTRL_L = "\u000c";
const CTRL_U = "\u0015";
const CTRL_Y = "\u0019";
const CTRL_I = "\t";
const CTRL_D = "\u0004";
/** The start of list_no_repo_delete (ja): Ctrl-D on a project row. */
const NO_DELETE = "プロジェクトは一覧から消せません";

interface Sandbox {
  root: string;
  home: string;
  /** TMPDIR for the run: ccs's own temporary files land here and nowhere else. */
  tmp: string;
  stubBin: string;
  yml: string;
  claudeLog: string;
  claudeEnv: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

interface SandboxOpts {
  /** defaults.language in repos.yml (absent when undefined). */
  language?: Lang;
  /** defaults.action_row in repos.yml (absent when undefined). */
  actionRow?: string;
  /** More lines under defaults:, as written (e.g. "  update_check: False"). */
  extraDefaults?: string[];
  /** SHELL for the run (fzf starts a binding's command with it). */
  shell?: string;
  /** CCS_LANG (unset when undefined). */
  ccsLang?: Lang;
  extraRepos?: number;
}

const SESSION = "cccccccc-0000-0000-0000-000000000065";

/** Fictional repos and one conversation, on a HOME of its own (the file ships). */
async function makeSandbox(o: SandboxOpts = {}): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "ccs-row-"));
  const home = join(root, "home");
  const stubBin = join(root, "stub-bin");
  const claudeLog = join(root, "claude.log");
  const claudeEnv = join(root, "claude.env");
  const extra = Array.from({ length: o.extraRepos ?? 0 }, (_, i) => `proj-${String(i).padStart(2, "0")}`);
  for (const d of ["studio/app", "studio/web", "notes", ".config/ccs", ".claude/projects/p1", ...extra]) {
    await mkdir(join(home, d), { recursive: true });
  }
  const tmp = join(root, "tmp");
  await mkdir(tmp, { recursive: true });
  await mkdir(stubBin, { recursive: true });
  await writeFile(
    join(stubBin, "claude"),
    `#!/usr/bin/env bash\nprintf '%s|%s\\n' "$PWD" "$*" >> "${claudeLog}"\nenv -0 > "${claudeEnv}"\n`,
    { mode: 0o755 },
  );
  await writeFile(join(stubBin, "pbcopy"), `#!/usr/bin/env bash\ncat >> "${join(root, "clipboard.log")}"\n`, {
    mode: 0o755,
  });
  const defaults = [
    "  ui: simple",
    ...(o.language ? [`  language: ${o.language}`] : []),
    ...(o.actionRow !== undefined ? [`  action_row: ${o.actionRow}`] : []),
    ...(o.extraDefaults ?? []),
  ];
  const yml = join(home, ".config", "ccs", "repos.yml");
  await writeFile(
    yml,
    `version: 1
defaults:
${defaults.join("\n")}
repos:
  - name: Studio
    path: ~/studio
    icon: "🎬"
    description: 制作チーム
  - name: Studio-app
    path: ~/studio/app
    label: App team
  - name: Studio-web
    path: ~/studio/web
    label: Web team
  - name: notes
    path: ~/notes
    description: その日の作業のまとめ
${extra.map((n) => `  - name: ${n}\n    path: ~/${n}\n`).join("")}`,
  );
  const ts = new Date(Date.now() - 3 * 3600_000).toISOString();
  const jsonl = [
    { type: "user", sessionId: SESSION, cwd: join(home, "studio", "web"), timestamp: ts, message: { role: "user", content: "見出しの色を変えたい" } },
    { type: "assistant", sessionId: SESSION, cwd: join(home, "studio", "web"), timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "変えました" }] } },
  ];
  await writeFile(join(home, ".claude", "projects", "p1", `${SESSION}.jsonl`), jsonl.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stubBin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: tmp,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    CCS_NO_UPDATE_CHECK: "1",
    CCS_UPDATE_REGISTRY: DEAD_REGISTRY,
  };
  for (const k of ["CCS_LANG", "CCS_LANG_RESOLVED", "CCS_UI", "CCS_CMD", "CCR_CMD", "FZF_DEFAULT_OPTS", "FZF_DEFAULT_COMMAND", "LC_ALL", "LC_MESSAGES"]) {
    delete env[k];
  }
  if (o.ccsLang) env.CCS_LANG = o.ccsLang;
  if (o.shell) env.SHELL = o.shell;
  return { root, home, tmp, stubBin, yml, claudeLog, claudeEnv, env, cleanup: () => rm(root, { recursive: true, force: true }) };
}

type Step =
  | { wait: string; timeout?: number }
  | { wait_gone: string; timeout?: number }
  | { send: string }
  | { click: string; row?: string }
  | { unlink: string }
  | { settle: number; timeout?: number }
  | { snap: string }
  | { exit: number };

interface TtyResult {
  snaps: Record<string, string[]>;
  frames: Record<string, string[]>;
  wraps: Record<string, number>;
  exit: number | null;
  tail: string[];
  error: string | null;
}

async function runTty(
  sb: Sandbox,
  size: [number, number],
  steps: Step[],
  args: string[] = [],
  wide = "",
): Promise<TtyResult> {
  const script = join(sb.root, `steps-${Date.now()}-${Math.random()}.json`);
  await writeFile(script, JSON.stringify(steps));
  const res = spawnSync(
    "python3",
    ["-I", "-B", HARNESS, "--cols", String(size[0]), "--rows", String(size[1]), ...(wide ? ["--wide", wide] : []), "--script", script, "--", "bash", CCS_BIN, ...args],
    { encoding: "utf-8", env: sb.env, cwd: sb.home, timeout: 180_000 },
  );
  assert.equal(res.status, 0, `harness failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as TtyResult;
}

const open = (lang: Lang): Step[] => [{ wait: WORDS[lang].pick, timeout: 30 }, { settle: 1.0 }];
const text = (screen: string[]) => screen.join("\n");
const lineOf = (screen: string[], s: string) => screen.findIndex((l) => l.includes(s));
/** The line of the box whose top border carries `label`. */
const boxTop = (screen: string[], label: string) => screen.findIndex((l) => l.includes("╭") && l.includes(`  ${label}  `));
const ROW_MARK = "⚙";

/** The action row at any width: the line with ⚙, all three symbols, nothing cut. */
function assertRow(screen: string[], what: string): number {
  const at = lineOf(screen, ROW_MARK);
  assert.ok(at >= 0, `${what}: no action row\n${text(screen)}`);
  const row = screen[at];
  for (const s of ["⚙", "🌐", "?"]) assert.ok(row.includes(s), `${what}: the row has no ${s}\n${row}`);
  assert.ok(!row.includes("··"), `${what}: the row is cut\n${row}`);
  return at;
}

/** The row where it has room (120 columns): the words and the three key names. */
function assertFullRow(screen: string[], lang: Lang, what: string): void {
  const row = screen[assertRow(screen, what)];
  for (const s of [`⚙ ${WORDS[lang].settings}`, "🌐 English / 日本語", `? ${WORDS[lang].help}`, "F1", "F2", "F3"]) {
    assert.ok(row.includes(s), `${what}: the row has no ${s}\n${row}`);
  }
}

function listRows(screen: string[], lang: Lang): string[] {
  const top = boxTop(screen, WORDS[lang].pick);
  const rows: string[] = [];
  for (let i = top + 1; top >= 0 && i < screen.length; i++) {
    if (/╰/.test(screen[i])) break;
    rows.push(screen[i]);
  }
  return rows;
}

const readLang = async (sb: Sandbox) => /^\s*language:\s*(\S+)/m.exec(await readFile(sb.yml, "utf-8"))?.[1] ?? null;

/** Every pane label and the guide are in `lang`, and none of the other's. */
function assertAllIn(screen: string[], lang: Lang, what: string): void {
  const t = text(screen);
  const other: Lang = lang === "ja" ? "en" : "ja";
  for (const k of ["search", "pick", "guide"] as const) {
    assert.ok(t.includes(WORDS[lang][k]), `${what}: no ${WORDS[lang][k]}\n${t}`);
    assert.ok(!t.includes(WORDS[other][k]), `${what}: still ${WORDS[other][k]}\n${t}`);
  }
  assert.ok(boxTop(screen, WORDS[lang].details) >= 0, `${what}: preview label is not ${WORDS[lang].details}\n${t}`);
}

const reason = fzfSkip();
const PTY = { skip: reason, todo: reason ? undefined : PENDING || undefined };

// ---------------------------------------------------------------------------
// The row on the screen
// ---------------------------------------------------------------------------

describe("the action row (pty)", PTY, () => {
  for (const lang of ["ja", "en"] as const) {
    test(`${lang}: under the title, then the guide, the search and the list`, async () => {
      const sb = await makeSandbox({ language: lang });
      try {
        const r = await runTty(sb, [120, 36], [...open(lang), { snap: "open" }, { send: ESC }, { exit: 15 }]);
        assert.equal(r.error, null, r.tail.join("\n"));
        const s = r.snaps.open;
        assert.ok(s[0].includes(WORDS[lang].title), `title on the top border\n${text(s)}`);
        assertFullRow(s, lang, "open");
        const row = assertRow(s, "open");
        assert.equal(row, 1, `the row is the first line under the title\n${text(s)}`);
        const guide = lineOf(s, WORDS[lang].guide);
        assert.ok(row < guide && guide < boxTop(s, WORDS[lang].search), text(s));
        assert.ok(boxTop(s, WORDS[lang].search) < boxTop(s, WORDS[lang].pick), text(s));
        assert.deepEqual(r.frames.open, [], text(s));
        assert.equal(r.wraps.open, 0, text(s));
        assert.equal(r.exit, 0);
      } finally {
        await sb.cleanup();
      }
    });
  }

  test("stays through every header change: heading, no match, copy, copy id, delete refused", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        // The cursor opens on the first project, one row below the heading.
        { send: UP },
        { settle: 0.5 },
        { send: ENTER },
        { wait: WORDS.ja.heading, timeout: 10 },
        { snap: "heading" },
        { send: "zzqqxx" },
        { wait: "見つかりません", timeout: 10 },
        { settle: 1.0 },
        { snap: "empty" },
        { send: CTRL_U },
        { wait: WORDS.ja.guide, timeout: 10 },
        { send: DOWN },
        { settle: 0.5 },
        { send: CTRL_Y },
        { wait: "コピーしました", timeout: 10 },
        { snap: "copied" },
        { send: CTRL_I },
        { settle: 1.0 },
        { snap: "copied_id" },
        // Ctrl-D on a project says so and waits for a key: the line has to be
        // on the screen before anything is sent, or the key would be read by
        // the list and the notice snapped before it was ever drawn.
        { send: CTRL_D },
        { wait: NO_DELETE, timeout: 10 },
        { snap: "no_delete_said" },
        { send: " " },
        { wait: WORDS.ja.guide, timeout: 10 },
        { settle: 1.0 },
        { snap: "no_delete" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.ok(
        text(r.snaps.no_delete_said).includes(NO_DELETE),
        `the line is on the screen while the key is waited for\n${text(r.snaps.no_delete_said)}`,
      );
      for (const name of ["heading", "empty", "copied", "copied_id", "no_delete"]) {
        assertRow(r.snaps[name], name);
        assert.deepEqual(r.frames[name], [], `${name}\n${text(r.snaps[name])}`);
      }
      assert.ok(text(r.snaps.empty).includes("見つかりません"), "the message is still shown with the row");
    } finally {
      await sb.cleanup();
    }
  });

  // fzf runs a binding's command through $SHELL -c, so the key wait after the
  // Ctrl-D line has to mean the same thing in every login shell: zsh's `read`
  // has no -n (it takes -k) and would return at once, taking the line off the
  // screen before it could be read. Both shells, when they are there — the
  // zsh case is skipped on a machine without it, which is why these live here
  // and not in ccs-tty.test.ts (a skip there fails CI).
  for (const shell of ["/bin/bash", "/bin/zsh"] as const) {
    const missing = existsSync(shell) ? undefined : `${shell} is not on this machine`;
    test(`Ctrl-D on a project: the line waits for a key with SHELL=${shell}`, { skip: missing }, async () => {
      const sb = await makeSandbox({ language: "ja", shell });
      try {
        const r = await runTty(sb, [120, 36], [
          ...open("ja"),
          { send: CTRL_D },
          { wait: NO_DELETE, timeout: 10 },
          // A second on the screen with nothing sent: a wait, not a flash.
          { settle: 1.0 },
          { snap: "said" },
          { send: " " },
          { wait: WORDS.ja.guide, timeout: 10 },
          { settle: 1.0 },
          { snap: "back" },
          { send: ESC },
          { exit: 15 },
        ]);
        assert.equal(r.error, null, r.tail.join("\n"));
        assert.ok(
          text(r.snaps.said).includes(NO_DELETE),
          `${shell}: the line is gone before a key was sent\n${text(r.snaps.said)}`,
        );
        // Back on the list: the row and the frame as they were.
        assertRow(r.snaps.back, `back (${shell})`);
        assert.deepEqual(r.frames.back, [], `${shell}\n${text(r.snaps.back)}`);
        assert.ok(
          !text(r.snaps.back).includes(NO_DELETE),
          `${shell}: the line is still on the list\n${text(r.snaps.back)}`,
        );
      } finally {
        await sb.cleanup();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// F1 Help, F2 Settings
// ---------------------------------------------------------------------------

describe("F1 and F2 (pty)", PTY, () => {
  for (const lang of ["ja", "en"] as const) {
    test(`${lang}: F1 shows the help in Details, F1 again goes back`, async () => {
      const sb = await makeSandbox({ language: lang });
      try {
        const w = WORDS[lang];
        const r = await runTty(sb, [120, 36], [
          ...open(lang),
          { send: F1 },
          { wait: `  ${w.help}  `, timeout: 10 },
          { settle: 0.8 },
          { snap: "help" },
          { send: F1 },
          { wait: `  ${w.details}  `, timeout: 10 },
          { settle: 0.8 },
          { snap: "back" },
          { send: ESC },
          { exit: 15 },
        ]);
        assert.equal(r.error, null, r.tail.join("\n"));
        assert.ok(boxTop(r.snaps.help, w.help) >= 0, text(r.snaps.help));
        assert.ok(text(r.snaps.help).includes(w.usage), `the help is ccs --help in ${lang}\n${text(r.snaps.help)}`);
        assert.ok(text(r.snaps.help).includes("--new"), text(r.snaps.help));
        assert.ok(boxTop(r.snaps.back, w.details) >= 0 && boxTop(r.snaps.back, w.help) < 0, text(r.snaps.back));
        assertRow(r.snaps.help, "help");
        assert.deepEqual(r.frames.help, [], text(r.snaps.help));
      } finally {
        await sb.cleanup();
      }
    });

    test(`${lang}: F2 shows the settings (language and where it comes from, update notice, file), F2 again goes back`, async () => {
      const sb = await makeSandbox({ language: lang });
      try {
        const w = WORDS[lang];
        const r = await runTty(sb, [120, 36], [
          ...open(lang),
          { send: F2 },
          { wait: `  ${w.settings}  `, timeout: 10 },
          { settle: 0.8 },
          { snap: "settings" },
          { send: F2 },
          { wait: `  ${w.details}  `, timeout: 10 },
          { settle: 0.8 },
          { snap: "back" },
          { send: ESC },
          { exit: 15 },
        ]);
        assert.equal(r.error, null, r.tail.join("\n"));
        const t = text(r.snaps.settings);
        assert.ok(boxTop(r.snaps.settings, w.settings) >= 0, t);
        for (const s of [` ${lang} `, "repos.yml", "~/.config/ccs/repos.yml", "ccs config set"]) {
          assert.ok(t.includes(s), `settings page: no ${s}\n${t}`);
        }
        assert.ok(boxTop(r.snaps.back, w.details) >= 0 && boxTop(r.snaps.back, w.settings) < 0, text(r.snaps.back));
      } finally {
        await sb.cleanup();
      }
    });
  }

  test("F1 then F2 swaps the page; moving the cursor brings Details back", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { send: F1 },
        { wait: "  ヘルプ  ", timeout: 10 },
        { send: F2 },
        { wait: "  設定  ", timeout: 10 },
        { settle: 0.8 },
        { snap: "settings" },
        { send: DOWN },
        { wait: "  中身  ", timeout: 10 },
        { settle: 0.8 },
        { snap: "moved" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.ok(boxTop(r.snaps.settings, "ヘルプ") < 0, text(r.snaps.settings));
      assert.ok(boxTop(r.snaps.moved, "設定") < 0 && boxTop(r.snaps.moved, "ヘルプ") < 0, text(r.snaps.moved));
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// On/off settings switched on the settings page
// ---------------------------------------------------------------------------

/**
 * The steps that switch one on/off setting on the F2 page: while the page is
 * shown, the guide line lists the settings ("更新の確認: ON  操作の行: ON") and a
 * click on one turns it over; it takes effect the next time ccs opens.
 */
const TOGGLE_WORD = {
  ja: { "defaults.update_check": "更新の確認", "defaults.action_row": "操作の行" },
  en: { "defaults.update_check": "Updates", "defaults.action_row": "Top row" },
} as const;
/** list_action_toggle_failed: the line a save that failed flashes. */
const SAVE_FAILED = { ja: "保存できません: ccs config get", en: "Not saved: see ccs config get" } as const;
const SETTINGS_TOGGLE = ((key: "defaults.update_check" | "defaults.action_row", lang: Lang): Step[] => [
  { click: TOGGLE_WORD[lang][key], row: ": ON" },
  { wait: `${TOGGLE_WORD[lang][key]}: OFF`, timeout: 10 },
]) as ((key: "defaults.update_check" | "defaults.action_row", lang: Lang) => Step[]) | null;

describe("switching on/off settings on the F2 page (pty)", PTY, () => {
  for (const [key, line] of [
    ["defaults.update_check", /^\s*update_check:\s*false\s*$/m],
    ["defaults.action_row", /^\s*action_row:\s*false\s*$/m],
  ] as const) {
    test(`${key}: on → off writes repos.yml, the page shows it, config get agrees`, async () => {
      assert.ok(SETTINGS_TOGGLE, "the steps that switch a setting on the page are not written yet");
      const sb = await makeSandbox({ language: "ja" });
      try {
        const before = await readFile(sb.yml, "utf-8");
        const r = await runTty(sb, [120, 36], [
          ...open("ja"),
          { send: F2 },
          { wait: "  設定  ", timeout: 10 },
          { settle: 0.8 },
          { snap: "on" },
          ...SETTINGS_TOGGLE(key, "ja"),
          { settle: 1.5 },
          { snap: "off" },
          { send: ESC },
          { exit: 15 },
        ]);
        assert.equal(r.error, null, r.tail.join("\n"));
        const after = await readFile(sb.yml, "utf-8");
        assert.match(after, line, after);
        assert.ok(after.startsWith(before.slice(0, before.indexOf("defaults:"))), "the lines before defaults are kept");
        assert.ok(after.endsWith(before.slice(before.indexOf("repos:"))), "the repos are kept");
        assert.notDeepEqual(r.snaps.off, r.snaps.on, "the page shows the change");
        const get = JSON.parse(ccs(sb, ["config", "get", "--json"]).stdout) as { settings: Record<string, unknown> };
        assert.equal(get.settings[key], false);
      } finally {
        await sb.cleanup();
      }
    });
  }

  // A save that fails must not look like one that worked: the page used to
  // be drawn again with the old value and nothing was said.
  test("a switch that could not be saved says so, and the page keeps the old value", async () => {
    assert.ok(SETTINGS_TOGGLE, "the steps that switch a setting on the page are not written yet");
    const sb = await makeSandbox({ language: "ja" });
    const cfgDir = join(sb.home, ".config", "ccs");
    try {
      // The first-run setup first (it writes README.md into this folder):
      // with the folder already closed, ccs could not even open the list.
      assert.equal(ccs(sb, ["init"]).code, 0, "the settings folder is set up");
      const before = await readFile(sb.yml, "utf-8");
      // `config set` writes a new file and renames it into place, so a folder
      // it cannot write in is a save that fails with repos.yml untouched.
      await chmod(cfgDir, 0o500);
      const toggle = TOGGLE_WORD.ja["defaults.update_check"];
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { send: F2 },
        { wait: `${toggle}: ON`, timeout: 10 },
        { settle: 0.8 },
        { snap: "on" },
        { click: toggle, row: ": ON" },
        { wait: SAVE_FAILED.ja, timeout: 10 },
        { settle: 1.0 },
        { snap: "failed" },
        // The notice takes the whole guide line, switches included, so the
        // page is closed and opened again to see where the switch stands.
        { send: F2 },
        { wait: WORDS.ja.guide, timeout: 10 },
        { send: F2 },
        { wait: `${toggle}: `, timeout: 10 },
        { settle: 0.8 },
        { snap: "again" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      const screen = text(r.snaps.failed);
      assert.ok(screen.includes(SAVE_FAILED.ja), `the notice is not on the guide line\n${screen}`);
      assert.ok(
        text(r.snaps.again).includes(`${toggle}: ON`),
        `the switch moved although nothing was saved\n${text(r.snaps.again)}`,
      );
      await chmod(cfgDir, 0o700);
      assert.equal(await readFile(sb.yml, "utf-8"), before, "repos.yml is as it was");
    } finally {
      await chmod(cfgDir, 0o700).catch(() => {});
      await sb.cleanup();
    }
  });

  test("a switch that saves says nothing of the kind", async () => {
    assert.ok(SETTINGS_TOGGLE, "the steps that switch a setting on the page are not written yet");
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { send: F2 },
        { wait: "  設定  ", timeout: 10 },
        { settle: 0.8 },
        ...SETTINGS_TOGGLE("defaults.update_check", "ja"),
        { settle: 1.5 },
        { snap: "off" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      const screen = text(r.snaps.off);
      assert.ok(!screen.includes(SAVE_FAILED.ja), `a saved switch said it could not be saved\n${screen}`);
      assert.match(await readFile(sb.yml, "utf-8"), /^\s*update_check:\s*false\s*$/m);
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// F3 and the language
// ---------------------------------------------------------------------------

describe("F3 switches the language (pty)", PTY, () => {
  test("ja → en → ja: repos.yml follows, every word changes, the typed text is kept; Esc says it once", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { send: "Stu" },
        { settle: 0.8 },
        { send: F3 },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "en" },
        { send: F3 },
        { wait: "  えらぶ  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "ja" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assertAllIn(r.snaps.en, "en", "after F3");
      assert.ok(r.snaps.en[0].includes(WORDS.en.title), text(r.snaps.en));
      assertFullRow(r.snaps.en, "en", "after F3");
      const query = (s: string[]) => s.find((l) => l.includes("🔎"));
      assert.match(query(r.snaps.en) ?? "", /🔎 Stu\b/, "the typed text is kept");
      assertAllIn(r.snaps.ja, "ja", "after F3 twice");
      assert.match(query(r.snaps.ja) ?? "", /🔎 Stu\b/);
      assert.equal(await readLang(sb), "ja");
      assert.equal(r.exit, 0);
      const tail = r.tail.join("\n");
      assert.equal(tail.split(WORDS.ja.cancelled).length - 1, 1, `one goodbye line\n${tail}`);
      assert.ok(!tail.includes(WORDS.en.cancelled), tail);
    } finally {
      await sb.cleanup();
    }
  });

  test("the switch writes repos.yml with config set: one change, the rest of the file as it was", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const before = await readFile(sb.yml, "utf-8");
      const r = await runTty(sb, [120, 36], [...open("ja"), { send: F3 }, { wait: "  Pick  ", timeout: 30 }, { settle: 1.0 }, { send: ESC }, { exit: 15 }]);
      assert.equal(r.error, null, r.tail.join("\n"));
      const after = await readFile(sb.yml, "utf-8");
      assert.equal(await readLang(sb), "en");
      assert.equal(after.replace(/language: en/, "language: ja"), before, `only the language line changed\n${after}`);
    } finally {
      await sb.cleanup();
    }
  });

  // The switch replaces the shell with a new ccs (exec), so the EXIT trap
  // that takes the refresh's temporary files away never runs: they have to be
  // taken away before the restart. TMPDIR is this sandbox's own folder, so
  // what is left there is ccs's and nobody else's.
  test("the switch leaves no temporary files of the refresh behind", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      // A cache first (`sessions` scans and writes it), so the run below
      // lists from it and refreshes behind the list — the path that makes
      // the result file.
      assert.equal(ccs(sb, ["sessions", "--json"]).code, 0, "a cache to start from");
      assert.ok(await stat(join(sb.home, ".cache", "ccs", "state.db")).then((s) => s.size > 0, () => false), "the cache is there");
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { send: F3 },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.5 },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.equal(await readLang(sb), "en");
      const left = (await readdir(sb.tmp)).filter((n) =>
        /^(ccs-scan-rc|ccs-scan-err|ccs-list-err)\./.test(n),
      );
      assert.deepEqual(left, [], `left in TMPDIR after the switch: ${left.join(", ")}`);
    } finally {
      await sb.cleanup();
    }
  });

  test("no language in repos.yml: F3 goes to the other one of what the locale picked", async () => {
    const sb = await makeSandbox();
    try {
      const r = await runTty(sb, [120, 36], [...open("en"), { send: F3 }, { wait: "  えらぶ  ", timeout: 30 }, { settle: 1.0 }, { snap: "ja" }, { send: ESC }, { exit: 15 }]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assertAllIn(r.snaps.ja, "ja", "after F3");
      assert.equal(await readLang(sb), "ja");
    } finally {
      await sb.cleanup();
    }
  });

  test("the launch arguments survive the switch: ccs --new stays --new", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(
        sb,
        [120, 36],
        [{ wait: "えらぶ", timeout: 30 }, { settle: 1.0 }, { snap: "ja" }, { send: F3 }, { wait: "  Pick  ", timeout: 30 }, { settle: 1.0 }, { snap: "en" }, { send: ESC }, { exit: 15 }],
        ["--new"],
      );
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.ok(!text(listRows(r.snaps.ja, "ja")).includes("💬"), "--new has no conversations");
      assert.ok(!text(listRows(r.snaps.en, "en")).includes("💬"), `still --new after the switch\n${text(r.snaps.en)}`);
      assert.ok(text(listRows(r.snaps.en, "en")).includes("Web team"), text(r.snaps.en));
    } finally {
      await sb.cleanup();
    }
  });

  test("after a switch, Enter starts claude once, in the right folder, and the typed text is not handed on", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const QUERY = "Web team";
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { send: QUERY },
        { settle: 0.8 },
        { send: F3 },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.0 },
        { send: ENTER },
        { exit: 20 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.equal(r.exit, 0);
      const log = (await readFile(sb.claudeLog, "utf-8")).trim().split("\n");
      assert.deepEqual(log, [`${join(sb.home, "studio", "web")}|`]);
      const env = (await readFile(sb.claudeEnv, "utf-8")).split("\0").filter(Boolean);
      const leaked = env.filter((kv) => kv.slice(kv.indexOf("=") + 1) === QUERY);
      assert.deepEqual(leaked, [], "no variable carries the typed text into claude");
    } finally {
      await sb.cleanup();
    }
  });


  test("repos.yml gone while the list is open: F3 creates it with the language and switches", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      // On a terminal ccs creates repos.yml when it starts, so the file can
      // only be missing at F3 when it went away after the list opened.
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { unlink: sb.yml },
        { send: F3 },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "en" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assertAllIn(r.snaps.en, "en", "after F3");
      assert.equal(await readLang(sb), "en");
      assert.equal((await stat(sb.yml)).mode & 0o777, 0o600, "created private, as ccs creates it");
      const get = ccs(sb, ["config", "get", "--json"]);
      assert.equal(get.code, 0, `the created file passes ccs's checks: ${get.stdout}${get.stderr}`);
    } finally {
      await sb.cleanup();
    }
  });
  test("Ctrl-L does not switch the language (F3 does)", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const before = await readFile(sb.yml, "utf-8");
      const r = await runTty(sb, [120, 36], [...open("ja"), { send: CTRL_L }, { settle: 2.0 }, { snap: "after" }, { send: ESC }, { exit: 15 }]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assertAllIn(r.snaps.after, "ja", "after Ctrl-L");
      assert.equal(await readFile(sb.yml, "utf-8"), before);
    } finally {
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Clicks on the row
// ---------------------------------------------------------------------------

describe("clicks on the row (pty)", PTY, () => {
  test("ja: 設定 and ヘルプ open their page and close it again", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { click: "設定", row: ROW_MARK },
        { wait: "  設定  ", timeout: 10 },
        { settle: 0.8 },
        { snap: "settings" },
        { click: "設定", row: ROW_MARK },
        { wait: "  中身  ", timeout: 10 },
        { click: "ヘルプ", row: ROW_MARK },
        { wait: "  ヘルプ  ", timeout: 10 },
        { settle: 0.8 },
        { snap: "help" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.ok(text(r.snaps.settings).includes("ccs config set"), text(r.snaps.settings));
      assert.ok(text(r.snaps.help).includes("--new"), text(r.snaps.help));
    } finally {
      await sb.cleanup();
    }
  });

  test("English, then 日本語, then 🌐: each switches and writes repos.yml", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { click: "English", row: ROW_MARK },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "en" },
        { click: "日本語", row: ROW_MARK },
        { wait: "  えらぶ  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "ja" },
        { click: "🌐", row: ROW_MARK },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "toggled" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assertAllIn(r.snaps.en, "en", "click English");
      assertAllIn(r.snaps.ja, "ja", "click 日本語");
      assertAllIn(r.snaps.toggled, "en", "click 🌐");
      assert.equal(await readLang(sb), "en");
    } finally {
      await sb.cleanup();
    }
  });

  test("the language in use, the gaps and the guide line: a click does nothing", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const before = await readFile(sb.yml, "utf-8");
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { snap: "open" },
        { click: "日本語", row: ROW_MARK },
        { settle: 2.0 },
        { click: "Enter: ひらく" },
        { settle: 1.0 },
        { snap: "after" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.deepEqual(r.snaps.after, r.snaps.open, "the screen did not change");
      assert.equal(await readFile(sb.yml, "utf-8"), before, "nothing written");
      assert.equal(r.tail.join("\n").split(WORDS.ja.cancelled).length - 1, 1, "ccs did not start again");
    } finally {
      await sb.cleanup();
    }
  });

  // The row shortens with the width (key names, then words go) but each item
  // keeps its symbol, and the symbol is enough to click.
  for (const [lang, size] of [["ja", [120, 36]], ["ja", [80, 24]], ["ja", [60, 24]], ["ja", [40, 24]], ["en", [40, 24]]] as Array<[Lang, [number, number]]>) {
    test(`${lang} ${size[0]}x${size[1]}: ⚙, ? and 🌐 each work by click`, async () => {
      const sb = await makeSandbox({ language: lang });
      try {
        const w = WORDS[lang];
        const other: Lang = lang === "ja" ? "en" : "ja";
        const r = await runTty(sb, size, [
          ...open(lang),
          { snap: "open" },
          { click: "⚙", row: ROW_MARK },
          { wait: `  ${w.settings}  `, timeout: 10 },
          { click: "⚙", row: ROW_MARK },
          { wait: `  ${w.details}  `, timeout: 10 },
          { click: "?", row: ROW_MARK },
          { wait: `  ${w.help}  `, timeout: 10 },
          { click: "🌐", row: ROW_MARK },
          { wait: `  ${WORDS[other].pick}  `, timeout: 30 },
          { settle: 1.0 },
          { snap: "switched" },
          { send: ESC },
          { exit: 15 },
        ]);
        assert.equal(r.error, null, r.tail.join("\n"));
        assertRow(r.snaps.open, "open");
        assertRow(r.snaps.switched, "switched");
        assertAllIn(r.snaps.switched, other, "after 🌐");
        assert.equal(await readLang(sb), other);
      } finally {
        await sb.cleanup();
      }
    });
  }
});


// ---------------------------------------------------------------------------
// When CCS_LANG or --lang= decides the language
// ---------------------------------------------------------------------------

describe("a language fixed by CCS_LANG or --lang= (pty)", PTY, () => {
  const cases: Array<{ name: string; opts: SandboxOpts; args: string[]; lang: Lang; source: string }> = [
    { name: "CCS_LANG=en", opts: { language: "ja", ccsLang: "en" }, args: [], lang: "en", source: "CCS_LANG" },
    { name: "CCS_LANG=ja", opts: { language: "en", ccsLang: "ja" }, args: [], lang: "ja", source: "CCS_LANG" },
    { name: "--lang=en", opts: { language: "ja" }, args: ["--lang=en"], lang: "en", source: "--lang" },
  ];
  for (const c of cases) {
    for (const size of [[120, 36], [80, 24], [60, 24]] as Array<[number, number]>) {
      test(`${c.name} at ${size[0]}x${size[1]}: F3 and a click on 🌐 change nothing, and one short line says why`, async () => {
        const sb = await makeSandbox(c.opts);
        try {
          const before = await readFile(sb.yml, "utf-8");
          const r = await runTty(
            sb,
            size,
            [
              ...open(c.lang),
              { send: F3 },
              { wait: c.source, timeout: 10 },
              { settle: 1.0 },
              { snap: "f3" },
              { send: DOWN },
              { settle: 1.0 },
              { click: "🌐", row: ROW_MARK },
              { wait: c.source, timeout: 10 },
              { settle: 1.0 },
              { snap: "click" },
              { send: ESC },
              { exit: 15 },
            ],
            c.args,
          );
          assert.equal(r.error, null, r.tail.join("\n"));
          for (const name of ["f3", "click"]) {
            const s = r.snaps[name];
            assertAllIn(s, c.lang, name);
            assertRow(s, name);
            const line = s[lineOf(s, c.source)];
            assert.ok(!line.includes("··"), `${name}: the notice is cut\n${line}`);
            assert.deepEqual(r.frames[name], [], text(s));
          }
          assert.equal(await readFile(sb.yml, "utf-8"), before, "nothing written");
        } finally {
          await sb.cleanup();
        }
      });
    }
  }

  test("the settings page names where the language comes from", async () => {
    for (const [opts, args, lang, source] of [
      [{ language: "ja" }, [], "ja", "repos.yml"],
      [{ language: "ja", ccsLang: "en" }, [], "en", "CCS_LANG"],
      [{ language: "en" }, ["--lang=ja"], "ja", "--lang"],
    ] as Array<[SandboxOpts, string[], Lang, string]>) {
      const sb = await makeSandbox(opts);
      try {
        const r = await runTty(
          sb,
          [120, 36],
          [...open(lang), { send: F2 }, { wait: `  ${WORDS[lang].settings}  `, timeout: 10 }, { settle: 0.8 }, { snap: "s" }, { send: ESC }, { exit: 15 }],
          args,
        );
        assert.equal(r.error, null, r.tail.join("\n"));
        assert.ok(text(r.snaps.s).includes(source), `${source}\n${text(r.snaps.s)}`);
      } finally {
        await sb.cleanup();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Sizes, and defaults.action_row: false
// ---------------------------------------------------------------------------

/** List rows v0.6.0 showed on 30 extra repos (ccs-tty.test.ts LIST_ROWS_BASE). */
const LIST_ROWS_V060: Record<string, number> = { "120x36": 28, "80x24": 8, "80x16": 3, "60x24": 8, "40x24": 8, "40x16": 3 };

describe("the row at every size, and hidden (pty)", PTY, () => {
  for (const [cols, rows] of [[120, 36], [80, 24], [80, 16], [60, 24], [40, 24], [40, 16]] as Array<[number, number]>) {
    const name = `${cols}x${rows}`;
    test(`${name}: the row is there and whole, the frame holds, the list loses at most the row's line`, async (t) => {
      const shown = await makeSandbox({ language: "ja", extraRepos: 30 });
      const hidden = await makeSandbox({ language: "ja", extraRepos: 30, actionRow: "false" });
      try {
        const steps: Step[] = [{ wait: "えらぶ", timeout: 30 }, { settle: 1.0 }, { snap: "open" }, { send: ESC }, { exit: 15 }];
        const a = await runTty(shown, [cols, rows], steps);
        const b = await runTty(hidden, [cols, rows], steps);
        for (const [kind, r] of [["shown", a], ["hidden", b]] as const) {
          assert.equal(r.error, null, `${kind}\n${r.tail.join("\n")}`);
          assert.deepEqual(r.frames.open, [], `${kind}\n${text(r.snaps.open)}`);
          assert.equal(r.wraps.open, 0, `${kind}: a line ran past the right edge\n${text(r.snaps.open)}`);
        }
        const s = a.snaps.open;
        assert.equal(assertRow(s, name), 1, `${name}: the row is under the title\n${text(s)}`);
        assert.equal(lineOf(b.snaps.open, ROW_MARK), -1, `hidden\n${text(b.snaps.open)}`);
        const nShown = listRows(s, "ja").length;
        const nHidden = listRows(b.snaps.open, "ja").length;
        t.diagnostic(`${name}: list rows shown=${nShown} hidden=${nHidden} v0.6.0=${LIST_ROWS_V060[name]}`);
        assert.ok(nHidden >= LIST_ROWS_V060[name], `hidden: ${nHidden} rows, v0.6.0 had ${LIST_ROWS_V060[name]}`);
        assert.ok(nShown >= nHidden - 1, `shown: ${nShown} rows, hidden ${nHidden}`);
      } finally {
        await shown.cleanup();
        await hidden.cleanup();
      }
    });
  }

  test("hidden: F1, F2 and F3 still work", async () => {
    const sb = await makeSandbox({ language: "ja", actionRow: "false" });
    try {
      const r = await runTty(sb, [120, 36], [
        ...open("ja"),
        { snap: "open" },
        { send: F1 },
        { wait: "  ヘルプ  ", timeout: 10 },
        { send: F2 },
        { wait: "  設定  ", timeout: 10 },
        { send: F3 },
        { wait: "  Pick  ", timeout: 30 },
        { settle: 1.0 },
        { snap: "en" },
        { send: ESC },
        { exit: 15 },
      ]);
      assert.equal(r.error, null, r.tail.join("\n"));
      assert.equal(lineOf(r.snaps.open, ROW_MARK), -1, text(r.snaps.open));
      assert.equal(lineOf(r.snaps.en, ROW_MARK), -1, `still hidden after the switch\n${text(r.snaps.en)}`);
      assertAllIn(r.snaps.en, "en", "after F3");
      assert.equal(await readLang(sb), "en");
    } finally {
      await sb.cleanup();
    }
  });

  // YAML 1.2 (the loader) reads False and FALSE as false too: the screen, the
  // settings page, doctor and config get must all read the same value.
  for (const value of ["False", "FALSE"]) {
    test(`action_row: ${value} and update_check: ${value} read as false everywhere`, async () => {
      const sb = await makeSandbox({ language: "ja", actionRow: value, extraDefaults: [`  update_check: ${value}`] });
      try {
        const doctor = JSON.parse(ccs(sb, ["doctor", "--json"]).stdout) as { settings: Record<string, unknown> };
        assert.equal(doctor.settings.action_row, "off");
        assert.equal(doctor.settings.update_check, "off");
        const r = await runTty(sb, [120, 36], [
          ...open("ja"),
          { snap: "open" },
          { send: F2 },
          { wait: "  設定  ", timeout: 10 },
          { settle: 0.8 },
          { snap: "settings" },
          { send: ESC },
          { exit: 15 },
        ]);
        assert.equal(r.error, null, r.tail.join("\n"));
        assert.equal(lineOf(r.snaps.open, ROW_MARK), -1, `the row is hidden, as doctor says\n${text(r.snaps.open)}`);
        const t = text(r.snaps.settings);
        assert.ok(t.includes("更新の確認: OFF") && t.includes("操作の行: OFF"), `the switches read OFF\n${t}`);
      } finally {
        await sb.cleanup();
      }
    });
  }

  // Not a pass/fail line: fzf counts ⚙ (East Asian width Neutral) as one cell,
  // and a terminal that draws it in two moves the right border on the row's
  // line. ccs cannot fix that from its side short of another symbol, so the
  // result is measured and shown, and the real terminals are looked at by hand.
  test("for the record: a terminal that draws ⚙ in two cells", async (t) => {
    for (const size of [[120, 36], [40, 24]] as Array<[number, number]>) {
      const sb = await makeSandbox({ language: "ja" });
      try {
        const r = await runTty(sb, size, [...open("ja"), { snap: "open" }, { send: ESC }, { exit: 15 }], [], "⚙");
        assert.equal(r.error, null, r.tail.join("\n"));
        t.diagnostic(`--wide ⚙ ${size[0]}x${size[1]}: frame problems=${r.frames.open.length} wraps=${r.wraps.open}`);
        if (process.env.CCS_TTY_SHOW) t.diagnostic("\n" + text(r.snaps.open));
      } finally {
        await sb.cleanup();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Without a terminal: config get / set and --help
// ---------------------------------------------------------------------------

function ccs(sb: Sandbox, args: string[], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync("bash", [CCS_BIN, ...args], { encoding: "utf-8", env: { ...sb.env, ...env }, cwd: sb.home, timeout: 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("defaults.action_row in config get / set", { todo: PENDING || undefined }, () => {
  test("get: true when not written, and true or false are what it may be", async () => {
    const sb = await makeSandbox();
    try {
      const r = ccs(sb, ["config", "get", "--json"]);
      assert.equal(r.code, 0, r.stderr);
      const a = JSON.parse(r.stdout) as { settings: Record<string, unknown>; allowed: Record<string, unknown> };
      assert.equal(a.settings["defaults.action_row"], true);
      assert.deepEqual(a.allowed["defaults.action_row"], [true, false]);
      assert.match(ccs(sb, ["config", "get"]).stdout, /defaults\.action_row/);
    } finally {
      await sb.cleanup();
    }
  });

  test("set false then true: written, read back, and the rest of the file kept", async () => {
    const sb = await makeSandbox({ language: "ja" });
    try {
      const before = await readFile(sb.yml, "utf-8");
      for (const v of ["false", "true"]) {
        const r = ccs(sb, ["config", "set", "defaults.action_row", v, "--json"]);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        const got = JSON.parse(ccs(sb, ["config", "get", "--json"]).stdout) as { settings: Record<string, unknown> };
        assert.equal(got.settings["defaults.action_row"], v === "true");
      }
      const after = await readFile(sb.yml, "utf-8");
      assert.ok(after.includes("language: ja") && after.includes("name: Studio-web"), after);
      assert.equal(after.replace(/\n  action_row: true/, ""), before, `only the one key was added\n${after}`);
    } finally {
      await sb.cleanup();
    }
  });

  test("set refuses anything else: exit 6 invalid_value and the file untouched", async () => {
    const sb = await makeSandbox();
    try {
      const before = await readFile(sb.yml, "utf-8");
      for (const v of ["maybe", "yes", "0", ""]) {
        const r = ccs(sb, ["config", "set", "defaults.action_row", v, "--json"]);
        assert.equal(r.code, 6, `${JSON.stringify(v)}: ${r.stdout}${r.stderr}`);
        const a = JSON.parse(r.stdout) as { status: string; reasons: Array<{ code: string }> };
        assert.equal(a.status, "rejected");
        assert.equal(a.reasons[0].code, "invalid_value");
        assert.equal(await readFile(sb.yml, "utf-8"), before);
      }
    } finally {
      await sb.cleanup();
    }
  });

  test("doctor --json settings carry action_row, and it follows config set", async () => {
    const sb = await makeSandbox();
    try {
      const doctor = () => (JSON.parse(ccs(sb, ["doctor", "--json"]).stdout) as { settings: Record<string, unknown> }).settings;
      assert.equal(doctor().action_row, "on", JSON.stringify(doctor()));
      assert.equal(ccs(sb, ["config", "set", "defaults.action_row", "false", "--json"]).code, 0);
      assert.equal(doctor().action_row, "off", JSON.stringify(doctor()));
      assert.equal(ccs(sb, ["config", "set", "defaults.action_row", "true", "--json"]).code, 0);
      assert.equal(doctor().action_row, "on", JSON.stringify(doctor()));
    } finally {
      await sb.cleanup();
    }
  });

  test("the loader checks it like update_check: a quoted value is config_invalid", async () => {
    for (const value of ['"false"', '"true"', "maybe", "1"]) {
      const sb = await makeSandbox({ actionRow: value });
      try {
        const r = ccs(sb, ["list", "--json"]);
        assert.equal(r.code, 4, `${value}: ${r.stdout}${r.stderr}`);
        const a = JSON.parse(r.stdout) as { status: string; reasons: Array<{ code: string; detail?: string }> };
        assert.equal(a.reasons[0].code, "config_invalid", value);
        assert.equal(a.reasons[0].detail, "defaults_invalid", value);
      } finally {
        await sb.cleanup();
      }
    }
  });
});

describe("--help names the keys and the setting", { todo: PENDING || undefined }, () => {
  for (const lang of ["ja", "en"] as const) {
    test(`${lang}`, async () => {
      const sb = await makeSandbox();
      try {
        const r = ccs(sb, [`--lang=${lang}`, "--help"]);
        assert.equal(r.code, 0, r.stderr);
        for (const s of ["F1", "F2", "F3", "defaults.action_row"]) {
          assert.ok(r.stdout.includes(s), `${lang} --help: no ${s}\n${r.stdout}`);
        }
        assert.ok(!/Ctrl-L|ctrl-l/.test(r.stdout), `${lang} --help: Ctrl-L is not a ccs key\n${r.stdout}`);
      } finally {
        await sb.cleanup();
      }
    });
  }
});
