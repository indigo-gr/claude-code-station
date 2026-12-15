/**
 * Tests for bin/ccs-config.ts
 *
 * Uses node:test (built-in, Node 20+). No extra deps.
 *
 * NOTE: ccs-config.ts uses `homedir()` + `process.env.XDG_*` to compute paths,
 * plus `homedir()` for path-under-HOME security checks. To isolate tests we
 * override `HOME`, `XDG_CONFIG_HOME`, and `XDG_CACHE_HOME` per test.
 *
 * NOTE on freshImport (review C-6): there is NO cache busting — Node's ESM
 * loader caches by resolved URL, so every freshImport() returns the SAME
 * module instance and module-level state (e.g. `migrationWarned`) persists
 * across tests. Resets must be done explicitly through exported hooks like
 * resetMigrationWarning(); do not rely on re-importing.
 */

import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The messages checked in this file are the English ones. Pin the language
// of this process (and of what it starts) so the shell's locale or a
// CCS_LANG left in it cannot change them; a test that wants Japanese sets
// CCS_LANG_RESOLVED itself.
for (const k of ["CCS_LANG", "LC_ALL", "LC_MESSAGES"]) delete process.env[k];
process.env.LANG = "en_US.UTF-8";
process.env.CCS_LANG_RESOLVED = "en";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Sandbox {
  home: string;
  xdgConfig: string;
  xdgCache: string;
  configDir: string;
  reposYml: string;
  cleanup: () => Promise<void>;
}

async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "ccs-cfg-"));
  const home = join(root, "home");
  const xdgConfig = join(home, ".config");
  const xdgCache = join(home, ".cache");
  await mkdir(home, { recursive: true });
  const configDir = join(xdgConfig, "ccs");
  const reposYml = join(configDir, "repos.yml");
  return {
    home,
    xdgConfig,
    xdgCache,
    configDir,
    reposYml,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Apply XDG env overrides. Returns a restore function. */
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

/**
 * Import ccs-config.ts. NOT a fresh copy (review C-6): the ESM loader caches
 * by URL, so module-level state survives between calls — reset it explicitly
 * via exported hooks (e.g. resetMigrationWarning) where a test needs it.
 */
async function freshImport(): Promise<
  typeof import("../bin/ccs-config.ts")
> {
  const url = new URL("../bin/ccs-config.ts", import.meta.url).href;
  return import(url) as Promise<typeof import("../bin/ccs-config.ts")>;
}

async function writeYml(path: string, contents: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents, "utf-8");
}

// ---------------------------------------------------------------------------
// getPaths()
// ---------------------------------------------------------------------------

describe("getPaths()", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });

  test("honors XDG_CONFIG_HOME and XDG_CACHE_HOME", async () => {
    const sb = await makeSandbox();
    restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    const { getPaths } = await freshImport();
    const p = getPaths();
    assert.equal(p.configDir, join(sb.xdgConfig, "ccs"));
    assert.equal(p.cacheDir, join(sb.xdgCache, "ccs"));
    assert.equal(p.reposYml, join(sb.xdgConfig, "ccs", "repos.yml"));
    assert.equal(p.stateDb, join(sb.xdgCache, "ccs", "state.db"));
    await sb.cleanup();
  });

  test("defaults to ~/.config/ccs and ~/.cache/ccs when XDG unset", async () => {
    const sb = await makeSandbox();
    restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: undefined,
      XDG_CACHE_HOME: undefined,
    });
    const { getPaths } = await freshImport();
    const p = getPaths();
    assert.equal(p.configDir, join(sb.home, ".config", "ccs"));
    assert.equal(p.cacheDir, join(sb.home, ".cache", "ccs"));
    await sb.cleanup();
  });
});

// ---------------------------------------------------------------------------
// ensureConfigDir()
// ---------------------------------------------------------------------------

describe("ensureConfigDir()", () => {
  test("creates configDir + cacheDir with mode 0700", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { ensureConfigDir, getPaths } = await freshImport();
      ensureConfigDir();
      const p = getPaths();
      const cfgStat = await stat(p.configDir);
      const cacheStat = await stat(p.cacheDir);
      // Mode bits: mask to permission bits
      assert.equal(cfgStat.mode & 0o777, 0o700);
      assert.equal(cacheStat.mode & 0o777, 0o700);
      // Template files created
      const ymlStat = await stat(p.reposYml);
      assert.ok(ymlStat.isFile());
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// loadConfig()
// ---------------------------------------------------------------------------

describe("loadConfig()", () => {
  test("rejects unsupported version (2)", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        "version: 2\nrepos:\n  - name: a\n    path: " + sb.home + "\n",
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /unsupported version/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("rejects duplicate names", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: dup
    path: ${sb.home}
  - name: dup
    path: ${sb.home}
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /duplicate name/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("rejects path outside $HOME", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: evil
    path: /etc
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /outside \$HOME/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("rejects name with shell metacharacters or control chars (audit NEW-3)", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      // ESC (terminal escape) and `$` (command substitution) must both be
      // rejected — the name reaches fzf's --ansi label column.
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: "evil\\u001b[2J$(touch /tmp/pwn)"
    path: ${sb.home}
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /shell metacharacter|control char/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("rejects path escaping $HOME through a symlink (audit M-4)", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      // ~/escape -> <outside-home dir>. Lexically under $HOME, physically not.
      const outside = join(sb.home, "..", "outside-home");
      await mkdir(outside, { recursive: true });
      const { symlink } = await import("node:fs/promises");
      await symlink(outside, join(sb.home, "escape"));
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: escapee
    path: ${join(sb.home, "escape")}
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /outside \$HOME/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("rejects name with tab/newline/backslash", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      // Use JSON-style YAML to unambiguously inject a tab in the name.
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: "bad\\tname"
    path: ${sb.home}
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        // Tab is a control char under the unified SHELL_METACHARS policy.
        assert.match((e as Error).message, /shell metacharacter|control char/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("rejects path with shell metacharacters", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      // Path containing `"` + `;` + `#` — under $HOME but shell-unsafe.
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: unsafe
    path: "${sb.home}/safe\\";echo OWNED #"
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /shell metacharacter/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("warns (does NOT throw) on missing path", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: ghost
    path: ${sb.home}/does-not-exist
`,
      );
      const { loadConfig } = await freshImport();
      const cfg = loadConfig(); // should NOT throw
      assert.equal(cfg.repos.length, 1);
      assert.ok(
        warnings.some((w) => /path not found/.test(w)),
        `expected warning; saw: ${warnings.join(" | ")}`,
      );
    } finally {
      console.warn = origWarn;
      restore();
      await sb.cleanup();
    }
  });

  test("command priority: repos[].command > defaults.command > CCS_CMD > 'claude'", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_CMD: "env-claude",
      CCR_CMD: undefined,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
defaults:
  command: default-claude
repos:
  - name: explicit
    path: ${sb.home}
    command: explicit-claude
  - name: usesDefault
    path: ${sb.home}
`,
      );
      const { loadConfig } = await freshImport();
      const cfg = loadConfig();
      const byName = Object.fromEntries(cfg.repos.map((r) => [r.name, r]));
      assert.equal(byName.explicit.command, "explicit-claude");
      assert.equal(byName.usesDefault.command, "default-claude");
    } finally {
      restore();
      await sb.cleanup();
    }

    // Now test fallback chain without defaults.command
    const sb2 = await makeSandbox();
    const restore2 = applyEnv({
      HOME: sb2.home,
      XDG_CONFIG_HOME: sb2.xdgConfig,
      XDG_CACHE_HOME: sb2.xdgCache,
      CCS_CMD: "env-claude",
      CCR_CMD: undefined,
    });
    try {
      await writeYml(
        sb2.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb2.home}
`,
      );
      const { loadConfig } = await freshImport();
      const cfg = loadConfig();
      assert.equal(cfg.repos[0].command, "env-claude");
    } finally {
      restore2();
      await sb2.cleanup();
    }

    // No env at all → "claude"
    const sb3 = await makeSandbox();
    const restore3 = applyEnv({
      HOME: sb3.home,
      XDG_CONFIG_HOME: sb3.xdgConfig,
      XDG_CACHE_HOME: sb3.xdgCache,
      CCS_CMD: undefined,
      CCR_CMD: undefined,
    });
    try {
      await writeYml(
        sb3.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb3.home}
`,
      );
      const { loadConfig } = await freshImport();
      const cfg = loadConfig();
      assert.equal(cfg.repos[0].command, "claude");
    } finally {
      restore3();
      await sb3.cleanup();
    }
  });

  test("CCR_CMD honored with deprecation warning when CCS_CMD unset", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_CMD: undefined,
      CCR_CMD: "legacy-claude",
    });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb.home}
`,
      );
      const mod = await freshImport();
      // Reset the module-level once-flag so the warning fires for this test
      // regardless of prior test runs that also set CCR_CMD.
      mod.resetMigrationWarning?.();
      const cfg = mod.loadConfig();
      assert.equal(cfg.repos[0].command, "legacy-claude");
      assert.ok(
        warnings.some((w) => /CCR_CMD is deprecated/.test(w)),
        `expected deprecation warning; saw: ${warnings.join(" | ")}`,
      );
    } finally {
      console.warn = origWarn;
      restore();
      await sb.cleanup();
    }
  });

  test("configHash is deterministic", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const yml = `version: 1
repos:
  - name: a
    path: ${sb.home}
    tags: [x, y]
`;
      await writeYml(sb.reposYml, yml);
      const { loadConfig } = await freshImport();
      const c1 = loadConfig();
      const c2 = loadConfig();
      assert.equal(c1.repos[0].configHash, c2.repos[0].configHash);
      assert.match(c1.repos[0].configHash, /^[0-9a-f]{64}$/);
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("custom: accepted as object; rejected as array/primitive", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      // OK: object
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb.home}
    custom:
      plane_project_id: foo
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      const cfg = loadConfig();
      assert.equal(cfg.repos[0].custom.plane_project_id, "foo");

      // Bad: array
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb.home}
    custom: [1, 2, 3]
`,
      );
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /custom must be an object/);
        return true;
      });

      // Bad: primitive
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb.home}
    custom: "not an object"
`,
      );
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  // -------------------------------------------------------------------------
  // Phase 6-A regression tests: S1 command metachar rejection
  // -------------------------------------------------------------------------

  test("S1: rejects command with shell metacharacters", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: danger
    path: ${sb.home}
    command: "claude; rm -rf ~"
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /command.*shell metacharacter/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("S1: rejects command with backtick", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: danger
    path: ${sb.home}
    command: "claude \`whoami\`"
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /command.*shell metacharacter/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("S1: accepts command with spaces (e.g., 'opr claude')", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: wrapped
    path: ${sb.home}
    command: "opr claude"
`,
      );
      const { loadConfig } = await freshImport();
      const cfg = loadConfig();
      assert.equal(cfg.repos[0].command, "opr claude");
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  // -------------------------------------------------------------------------
  // Review A-6 regression tests: defaults.command validated at origin
  // -------------------------------------------------------------------------

  test("A-6: rejects defaults.command with shell metacharacters even when no repo uses it", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_CMD: undefined,
      CCR_CMD: undefined,
    });
    try {
      // Every repo has an explicit command, so the poisoned default is never
      // inherited — it must STILL be rejected because it is persisted to the
      // meta table and exposed on CcsConfig.
      await writeYml(
        sb.reposYml,
        `version: 1
defaults:
  command: "claude; rm -rf ~"
repos:
  - name: a
    path: ${sb.home}
    command: claude
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /defaults\.command.*shell metacharacter/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("A-6: rejects CCS_CMD with shell metacharacters at load time", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_CMD: "claude `whoami`",
      CCR_CMD: undefined,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: a
    path: ${sb.home}
    command: claude
`,
      );
      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /shell metacharacter/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  // -------------------------------------------------------------------------
  // Phase 6-A regression tests: custom 64KB size cap
  // -------------------------------------------------------------------------

  test("custom field rejected when JSON exceeds 64KB", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      // Build a YAML `custom:` block whose JSON-serialized form exceeds 64KB.
      // ~700 keys × ~100 chars each ≈ 70KB of value material + key overhead.
      const lines: string[] = [
        "version: 1",
        "repos:",
        `  - name: bloat`,
        `    path: ${sb.home}`,
        `    custom:`,
      ];
      const filler = "x".repeat(100);
      for (let i = 0; i < 700; i++) {
        const key = `key_${String(i).padStart(4, "0")}`;
        lines.push(`      ${key}: "${filler}"`);
      }
      await writeYml(sb.reposYml, lines.join("\n") + "\n");

      const { loadConfig, ConfigError } = await freshImport();
      assert.throws(() => loadConfig(), (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        assert.match((e as Error).message, /64KB.*limit/);
        return true;
      });
    } finally {
      restore();
      await sb.cleanup();
    }
  });

  test("custom field accepts small object", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(
        sb.reposYml,
        `version: 1
repos:
  - name: small
    path: ${sb.home}
    custom:
      plane_project_id: "abc-123"
      attio_workspace: "ils"
`,
      );
      const { loadConfig } = await freshImport();
      const cfg = loadConfig();
      assert.equal(cfg.repos[0].custom.plane_project_id, "abc-123");
      assert.equal(cfg.repos[0].custom.attio_workspace, "ils");
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// label (display names)
// ---------------------------------------------------------------------------

describe("loadConfig() — label", () => {
  let restore: (() => void) | null = null;
  let sb: Sandbox | null = null;
  let warnings: string[] = [];
  const origWarn = console.warn;

  async function load(reposBody: string) {
    sb = await makeSandbox();
    restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    warnings = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    await mkdir(join(sb.home, "studio", "web"), { recursive: true });
    await writeYml(
      sb.reposYml,
      `version: 1\nrepos:\n${reposBody.replaceAll("$HOME", sb.home)}`,
    );
    const mod = await freshImport();
    return { ...mod, sb };
  }

  afterEach(async () => {
    console.warn = origWarn;
    restore?.();
    restore = null;
    await sb?.cleanup();
    sb = null;
  });

  test("defaults: label empty; no unknown-key warning for the key", async () => {
    const { loadConfig } = await load(`  - name: plain
    path: $HOME/studio
  - name: keyed
    path: $HOME/studio/web
    label: Web team
`);
    const cfg = loadConfig();
    assert.equal(cfg.repos[0].label, "");
    assert.equal(cfg.repos[1].label, "Web team");
    assert.ok(
      !warnings.some((w) => /unknown key/.test(w)),
      `label must be a known key: ${warnings.join(" | ")}`,
    );
  });

  test("label must be a string; a blank `label:` (YAML null) means unset", async () => {
    let mod = await load(`  - name: Numbered
    path: $HOME/studio
    label: 42
`);
    assert.throws(() => mod.loadConfig(), (e: unknown) => {
      assert.ok(e instanceof mod.ConfigError);
      assert.match((e as Error).message, /repos\[0\]\.label must be a string/);
      return true;
    });
    console.warn = origWarn;
    restore?.();
    await sb?.cleanup();

    mod = await load(`  - name: Blank
    path: $HOME/studio
    label:
`);
    assert.equal(mod.loadConfig().repos[0].label, "");
  });

  test("label is display-only: shell metachars are kept verbatim (only name is a key)", async () => {
    const { loadConfig } = await load(`  - name: rnd
    path: $HOME/studio
    label: "R&D — Dad's notes"
`);
    assert.equal(loadConfig().repos[0].label, "R&D — Dad's notes");
  });

  test("name stays unique even when two entries share a label", async () => {
    const { loadConfig } = await load(`  - name: Studio
    path: $HOME/studio
  - name: Studio-hq
    path: $HOME/studio/web
    label: Studio
`);
    const cfg = loadConfig();
    assert.deepEqual(cfg.repos.map((r) => [r.name, r.label]), [
      ["Studio", ""],
      ["Studio-hq", "Studio"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// defaults.ui (v0.3.0)
// ---------------------------------------------------------------------------

describe("loadConfig() — defaults.ui", () => {
  async function withYml(
    yml: (home: string) => string,
    fn: (mod: Awaited<ReturnType<typeof freshImport>>) => void,
  ): Promise<void> {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      await writeYml(sb.reposYml, yml(sb.home));
      fn(await freshImport());
    } finally {
      restore();
      await sb.cleanup();
    }
  }
  const repos = (home: string) => `repos:\n  - name: a\n    path: ${home}\n`;

  const CLASSIC_DROPPED =
    "[ccs] defaults.ui: classic was removed in v0.6.0; ccs opens the simple look (ignored)";
  // Collects the loader's warnings instead of printing them.
  type Mod = Awaited<ReturnType<typeof freshImport>>;
  const loadWith = (loadConfig: Mod["loadConfig"]) => {
    const warnings: Parameters<NonNullable<Parameters<Mod["loadConfig"]>[0]>["sink"] & {}>[0][] = [];
    const cfg = loadConfig({ sink: (w) => warnings.push(w) });
    return { cfg, warnings };
  };

  test("absent, null (or no defaults block at all) means simple, silently", async () => {
    for (const block of ["", "defaults:\n  command: claude\n", "defaults:\n  ui:\n", "defaults:\n  ui: null\n"]) {
      await withYml((h) => `version: 1\n${block}${repos(h)}`, ({ loadConfig }) => {
        const { cfg, warnings } = loadWith(loadConfig);
        assert.deepEqual(cfg.defaults, { command: "claude", ui: "simple" }, JSON.stringify(block));
        assert.deepEqual(warnings, [], JSON.stringify(block));
      });
    }
  });

  test("simple is read silently; classic opens the simple look with one warning", async () => {
    await withYml((h) => `version: 1\ndefaults:\n  ui: simple\n${repos(h)}`, ({ loadConfig }) => {
      const { cfg, warnings } = loadWith(loadConfig);
      assert.deepEqual(cfg.defaults, { command: "claude", ui: "simple" });
      assert.deepEqual(warnings, []);
    });
    await withYml((h) => `version: 1\ndefaults:\n  ui: classic\n${repos(h)}`, ({ loadConfig }) => {
      const { cfg, warnings } = loadWith(loadConfig);
      assert.deepEqual(cfg.defaults, { command: "claude", ui: "simple" });
      assert.deepEqual(warnings, [{ code: "ui_classic_dropped", message: CLASSIC_DROPPED }]);
    });
  });

  test("classic: the launcher's load prints the one line on stderr", async () => {
    await withYml((h) => `version: 1\ndefaults:\n  ui: classic\n${repos(h)}`, ({ loadConfig }) => {
      const printed: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => void printed.push(args.map(String).join(" "));
      try {
        assert.equal(loadConfig().defaults.ui, "simple");
      } finally {
        console.warn = original;
      }
      assert.deepEqual(printed, [CLASSIC_DROPPED]);
    });
  });

  test("any other value fails loudly instead of falling back", async () => {
    const cases: [string, string][] = [
      ["Simple", '"Simple"'],
      ["Classic", '"Classic"'],
      ["fancy", '"fancy"'],
      ["friendly", '"friendly"'],
      ["true", "true"],
      ["[simple]", '["simple"]'],
    ];
    for (const [bad, shown] of cases) {
      await withYml((h) => `version: 1\ndefaults:\n  ui: ${bad}\n${repos(h)}`, ({ loadConfig, ConfigError, getPaths }) => {
        assert.throws(() => loadConfig({ sink: () => {} }), (e: unknown) => {
          assert.ok(e instanceof ConfigError);
          assert.equal(
            (e as Error).message,
            `${getPaths().reposYml}: defaults.ui must be simple (got ${shown})`,
          );
          assert.equal((e as InstanceType<typeof ConfigError>).code, "defaults_invalid");
          return true;
        });
      });
    }
  });

  test("the first-run template has no ui line (one look only)", async () => {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
    });
    try {
      const { ensureConfigDir } = await freshImport();
      ensureConfigDir();
      const { readFile } = await import("node:fs/promises");
      const tpl = await readFile(sb.reposYml, "utf-8");
      assert.ok(tpl.length > 0, "the template was written");
      // Neither as a key nor as a commented-out hint: there is nothing to pick.
      assert.doesNotMatch(tpl, /^\s*#?\s*ui\s*:/m);
      assert.doesNotMatch(tpl, /\bclassic\b/);
    } finally {
      restore();
      await sb.cleanup();
    }
  });
});

describe("loadConfig() — defaults.language", () => {
  type Mod = Awaited<ReturnType<typeof freshImport>>;
  async function load(block: string, lang: "ja" | "en" = "en") {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_LANG_RESOLVED: lang,
    });
    try {
      await writeYml(sb.reposYml, `version: 1\n${block}repos:\n  - name: a\n    path: ${sb.home}\n`);
      const { loadConfig } = (await freshImport()) as Mod;
      const warnings: { code: string; message: string }[] = [];
      const cfg = loadConfig({ sink: (w) => warnings.push(w) });
      return { cfg, warnings };
    } finally {
      restore();
      await sb.cleanup();
    }
  }

  test("auto, ja and en are read as written; absent, empty and null mean auto, silently", async () => {
    for (const [block, want] of [
      ["", "auto"],
      ["defaults:\n  command: claude\n", "auto"],
      ["defaults:\n  language:\n", "auto"],
      ["defaults:\n  language: null\n", "auto"],
      ['defaults:\n  language: ""\n', "auto"],
      ["defaults:\n  language: auto\n", "auto"],
      ["defaults:\n  language: ja\n", "ja"],
      ['defaults:\n  language: "en"\n', "en"],
    ] as const) {
      const { cfg, warnings } = await load(block);
      assert.equal(cfg.settings.language, want, JSON.stringify(block));
      assert.deepEqual(warnings, [], JSON.stringify(block));
      // The contract's defaults stay as they were.
      assert.deepEqual(cfg.defaults, { command: "claude", ui: "simple" });
    }
  });

  test("an unknown value is one warning (language_unknown) and reads as auto, never an error", async () => {
    for (const [value, shown] of [
      ["fr", '"fr"'],
      ["JA", '"JA"'],
      ["japanese", '"japanese"'],
      ["1", "1"],
      ["[ja]", '["ja"]'],
    ] as const) {
      const { cfg, warnings } = await load(`defaults:\n  language: ${value}\n`);
      assert.equal(cfg.settings.language, "auto", value);
      assert.deepEqual(
        warnings,
        [
          {
            code: "language_unknown",
            message: `[ccs] defaults.language: ${shown} is not a language ccs knows (auto, ja, en); ignored`,
          },
        ],
        value,
      );
    }
  });

  test("the warning is in the run's language", async () => {
    const { warnings } = await load("defaults:\n  language: fr\n", "ja");
    assert.deepEqual(warnings.map((w) => w.code), ["language_unknown"]);
    assert.equal(
      warnings[0].message,
      '[ccs] defaults.language: "fr" は ccs の知らない言語です（auto・ja・en）。使わずに続けます',
    );
  });
});

// ---------------------------------------------------------------------------
// The group mechanism's keys, gone since v0.7.1 (defaults.groups_dir, and
// launch / lead in an entry): read as if they were not written, with one line
// saying so — not even their type is looked at.
// ---------------------------------------------------------------------------

describe("loadConfig() — the group keys are gone", () => {
  type Mod = Awaited<ReturnType<typeof freshImport>>;
  async function load(yml: (home: string) => string, lang: "ja" | "en" = "en") {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_LANG_RESOLVED: lang,
    });
    try {
      await writeYml(sb.reposYml, yml(sb.home));
      const { loadConfig } = (await freshImport()) as Mod;
      const warnings: { code: string; message: string }[] = [];
      const cfg = loadConfig({ sink: (w) => warnings.push(w) });
      return { cfg, warnings };
    } finally {
      restore();
      await sb.cleanup();
    }
  }

  const GONE_EN =
    "[ccs] defaults.groups_dir / launch / lead: groups were removed in v0.7.1 (ignored; every entry opens as a project)";

  test("all three together: one line, and every entry opens as a project", async () => {
    const { cfg, warnings } = await load((home) =>
      `version: 1\ndefaults:\n  groups_dir: ~/groups\n` +
      `repos:\n  - name: Studio\n    path: ${home}\n    launch: false\n` +
      `  - name: Studio-web\n    path: ${home}\n    lead: true\n`
    );
    assert.deepEqual(warnings, [{ code: "groups_gone", message: GONE_EN }], JSON.stringify(warnings));
    assert.deepEqual(cfg.repos.map((r) => r.name), ["Studio", "Studio-web"]);
    // The entry that used to be a heading is an ordinary project now, and
    // nothing of the group mechanism is left on it.
    for (const entry of cfg.repos) {
      assert.ok(!("launch" in entry), `launch is gone: ${JSON.stringify(entry)}`);
      assert.ok(!("lead" in entry), `lead is gone: ${JSON.stringify(entry)}`);
      assert.equal(entry.disabled, false);
    }
    assert.ok(!("groups_dir" in cfg.defaults), JSON.stringify(cfg.defaults));
  });

  test("values of the wrong type are not checked either: still one line, still opens", async () => {
    const { cfg, warnings } = await load((home) =>
      `version: 1\ndefaults:\n  groups_dir: 5\n` +
      `repos:\n  - name: Studio\n    path: ${home}\n    launch: "no"\n    lead: []\n`
    );
    assert.deepEqual(warnings, [{ code: "groups_gone", message: GONE_EN }], JSON.stringify(warnings));
    assert.deepEqual(cfg.repos.map((r) => r.name), ["Studio"]);
  });

  test("the line is in the run's language, and comes once however many entries carry a key", async () => {
    const { warnings } = await load((home) =>
      `version: 1\nrepos:\n  - name: a\n    path: ${home}\n    launch: false\n` +
      `  - name: b\n    path: ${home}\n    launch: false\n    lead: true\n`,
      "ja",
    );
    assert.deepEqual(
      warnings,
      [{
        code: "groups_gone",
        message: "[ccs] launch / lead: グループは v0.7.1 でなくなりました（使わずに続けます。どの項目も起動できる行になります）",
      }],
      JSON.stringify(warnings),
    );
  });

  test("without them nothing is said (no unknown-key warning in their place)", async () => {
    const { warnings } = await load((home) => `version: 1\nrepos:\n  - name: a\n    path: ${home}\n`);
    assert.deepEqual(warnings, []);
  });
});

// ---------------------------------------------------------------------------
// pin: the rows the list keeps above the heading (v0.7.1)
// ---------------------------------------------------------------------------

describe("loadConfig() — pin", () => {
  type Mod = Awaited<ReturnType<typeof freshImport>>;
  async function withPin<T>(entries: string, fn: (mod: Mod, home: string) => T): Promise<T> {
    const sb = await makeSandbox();
    const restore = applyEnv({
      HOME: sb.home,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      CCS_LANG_RESOLVED: "en",
    });
    try {
      await writeYml(sb.reposYml, `version: 1\nrepos:\n${entries.replaceAll("<home>", sb.home)}`);
      return fn((await freshImport()) as Mod, sb.home);
    } finally {
      restore();
      await sb.cleanup();
    }
  }

  test("absent means false; true is read; entries keep the order the file writes them", async () => {
    await withPin(
      `  - name: global\n    path: <home>\n    pin: true\n` +
      `  - name: alpha\n    path: <home>\n` +
      `  - name: second-pin\n    path: <home>\n    pin: true\n`,
      ({ loadConfig }) => {
        const cfg = loadConfig({ sink: () => {} });
        assert.deepEqual(
          cfg.repos.map((r) => [r.name, r.pin]),
          [["global", true], ["alpha", false], ["second-pin", true]],
        );
      },
    );
  });

  test("a quoted string (or any other non-boolean) stops the load", async () => {
    for (const [written, shown] of [['"true"', '"true"'], ["'no'", '"no"'], ["1", "1"], ["[true]", "[true]"]]) {
      await withPin(`  - name: a\n    path: <home>\n    pin: ${written}\n`, ({ loadConfig, ConfigError, getPaths }) => {
        assert.throws(() => loadConfig({ sink: () => {} }), (e: unknown) => {
          assert.ok(e instanceof ConfigError, String(e));
          assert.equal((e as Error).message, `${getPaths().reposYml}: repos[0].pin must be true or false (got ${shown})`);
          assert.equal((e as InstanceType<typeof ConfigError>).code, "entry_invalid");
          return true;
        }, written);
      });
    }
  });
});
