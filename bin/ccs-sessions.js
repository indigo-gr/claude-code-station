/**
 * ccs-sessions.ts — `ccs sessions --json [--project <name>] [--limit <n>]
 * [--with-titles] [--no-scan]`.
 *
 * Past conversations per project, newest first, at most --limit each. Only
 * what a screen needs to offer "resume": the project's name, the time, the
 * UUID to hand to `ccs open --session`, and (only with --with-titles) the
 * first request's one line. Never the summary, the working folder, the
 * branch or the conversation itself. Contract:
 * docs/design/machine-interface.md 2.3.
 *
 * Before reading, the same incremental scan the list runs refreshes the cache
 * (not with --no-scan, not without a repos.yml). Its stderr is held: the
 * scan's lines can name repos and paths.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { getPaths, readConfig } from "./ccs-config.js";
import { cliOutcome, configFailure, okOutcome, parseFlags, } from "./ccs-machine.js";
import { maskSecrets } from "./ccs-secrets.js";
import { sessionGate, sessionShown } from "./ccs-utils.js";
import { stripControlChars } from "./ccs-sanitize.js";
import { t } from "./ccs-i18n.js";
const LIMIT_DEFAULT = 5;
const LIMIT_MAX = 50;
const TITLE_MAX = 80;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** One line, no control or reordering characters, at most 80 code points (+ …). */
export function sessionTitle(topic) {
    if (topic === null)
        return null;
    const clean = stripControlChars(maskSecrets(stripControlChars(topic)));
    if (clean === "")
        return null;
    const points = [...clean];
    return points.length > TITLE_MAX ? points.slice(0, TITLE_MAX).join("") + "…" : clean;
}
function isoOrNull(value) {
    if (!value)
        return null;
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
}
/** Run the list's scan in this process with stderr and console.warn held back. */
async function quietScan() {
    const write = process.stderr.write;
    const warn = console.warn;
    process.stderr.write = (() => true);
    console.warn = () => { };
    try {
        const { scan } = await import("./ccs-scan.js");
        const res = await scan({ quietConfig: true });
        return !res.lockSkipped;
    }
    catch {
        return false;
    }
    finally {
        process.stderr.write = write;
        console.warn = warn;
    }
}
export async function sessionsOutcome(args) {
    const flags = parseFlags(args, {
        booleans: ["--json", "--with-titles", "--no-scan"],
        values: ["--project", "--limit"],
    });
    if (!flags.ok)
        return cliOutcome(flags.code);
    if (flags.positionals.length > 0 || flags.rest.length > 0)
        return cliOutcome("extra_argument");
    if (!flags.booleans.has("--json")) {
        return cliOutcome("json_required", {}, t("note_sessions_json"));
    }
    let limit = LIMIT_DEFAULT;
    const rawLimit = flags.values.get("--limit");
    if (rawLimit !== undefined) {
        if (!/^[0-9]{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > LIMIT_MAX) {
            return cliOutcome("invalid_argument", {}, `--limit takes 1–${LIMIT_MAX}`);
        }
        limit = Number(rawLimit);
    }
    const project = flags.values.get("--project");
    const withTitles = flags.booleans.has("--with-titles");
    const paths = getPaths();
    // repos.yml as it is now: --project must name an entry of it, and
    // defaults.hide_sessions_under says which conversations are left out. A
    // missing repos.yml hides nothing (the list reads the same setting from the
    // cache, where the last scan put it).
    let hideUnder = [];
    try {
        const result = readConfig();
        if (!result.found) {
            if (project !== undefined) {
                return cliOutcome("config_missing", {}, t("note_config_missing"));
            }
        }
        else {
            hideUnder = result.config.settings.hideSessionsUnder;
            if (project !== undefined && !result.config.repos.some((r) => r.name === project)) {
                return cliOutcome("repo_not_found");
            }
        }
    }
    catch (err) {
        return configFailure(err);
    }
    let fresh = false;
    if (!flags.booleans.has("--no-scan") && existsSync(paths.reposYml)) {
        fresh = await quietScan();
    }
    if (!existsSync(paths.stateDb)) {
        return cliOutcome("cache_missing", {}, t("note_cache_missing"));
    }
    let rows;
    try {
        const { openDb } = await import("./ccs-db.js");
        const handle = openDb(paths.stateDb, { readonly: true, skipMigrate: true });
        try {
            rows = handle.db
                .prepare(`SELECT s.uuid, s.repo_name, s.cwd, s.last_activity_at, s.topic,
                  (r.name IS NOT NULL) AS mapped, r.disabled
             FROM sessions s
             LEFT JOIN repos r ON r.name = s.repo_name
            ORDER BY s.last_activity_at DESC`)
                .all();
        }
        finally {
            handle.db.close();
        }
    }
    catch {
        return cliOutcome("cache_not_readable", {}, t("note_cache_not_readable"));
    }
    let unmapped = 0;
    let hidden = 0;
    // The same decision the list makes (ccs-utils sessionShown): the folder has
    // to be there, inside $HOME, and outside the hidden folders.
    const gate = sessionGate(homedir(), hideUnder);
    const byProject = new Map();
    for (const row of rows) {
        if (!UUID_RE.test(row.uuid))
            continue;
        if (!row.mapped || !row.repo_name) {
            unmapped++;
            continue;
        }
        if (row.disabled)
            continue;
        if (project !== undefined && row.repo_name !== project)
            continue;
        if (!sessionShown(row.cwd, gate)) {
            hidden++;
            continue;
        }
        const list = byProject.get(row.repo_name) ?? [];
        list.push(row);
        byProject.set(row.repo_name, list);
    }
    // Rows come newest first, so the Map's insertion order is already the
    // projects' order by their newest conversation.
    const projects = [...byProject.entries()].map(([name, list]) => ({
        name,
        sessions: list.slice(0, limit).map((s) => {
            const item = {
                uuid: s.uuid,
                last_activity_at: isoOrNull(s.last_activity_at),
            };
            if (withTitles)
                item.title = sessionTitle(s.topic);
            return item;
        }),
        more: Math.max(0, list.length - limit),
    }));
    return okOutcome({ stale: !fresh, limit, projects, unmapped, hidden });
}
