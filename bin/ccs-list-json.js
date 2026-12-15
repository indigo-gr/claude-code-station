/**
 * ccs-list-json.ts — `ccs list --json [--with-paths]`.
 *
 * repos.yml after ccs's checks, read directly (not the cache: no wait for a
 * scan, nothing stale after --no-scan). Names, labels and descriptions are
 * printed — that is what this command is for — but paths only with
 * --with-paths, and never `command`, `cwd`, `custom` or `scan`.
 * Contract: docs/design/machine-interface.md 2.2.
 *
 * Creates nothing: a missing repos.yml is exit 4 (config_missing), not a
 * template.
 */
import { statSync } from "node:fs";
import { readConfig } from "./ccs-config.js";
import { cliOutcome, configFailure, emit, okOutcome, onInterrupt, parseFlags, wantsJson, } from "./ccs-machine.js";
import { findParentRepo } from "./ccs-utils.js";
const COMMAND = "list";
function isDirectory(p) {
    if (!p)
        return false;
    try {
        return statSync(p).isDirectory();
    }
    catch {
        return false;
    }
}
/** One repos[] item of the output, in the documented key order. */
export function listItem(repo, parent, withPaths) {
    const item = {
        name: repo.name,
        label: repo.label,
        description: repo.description,
        icon: repo.icon,
        pin: repo.pin,
        disabled: repo.disabled,
        parent: parent ? parent.name : null,
        tags: [...repo.tags],
        exists: isDirectory(repo.path),
    };
    if (withPaths)
        item.path = repo.path || null;
    return item;
}
/** The outcome of `ccs list` for these arguments (no printing). */
export function listOutcome(args) {
    const flags = parseFlags(args, { booleans: ["--json", "--with-paths"] });
    if (!flags.ok)
        return cliOutcome(flags.code);
    if (flags.positionals.length > 0 || flags.rest.length > 0) {
        return cliOutcome("extra_argument");
    }
    if (!flags.booleans.has("--json")) {
        return cliOutcome("json_required", {}, "`ccs list` needs --json (to pick a repo by hand, run ccs)");
    }
    const withPaths = flags.booleans.has("--with-paths");
    let repos;
    try {
        const result = readConfig();
        if (!result.found) {
            return cliOutcome("config_missing", {}, "no repos.yml yet (config_missing); `ccs init` creates one");
        }
        repos = result.config.repos;
    }
    catch (err) {
        return configFailure(err);
    }
    // The list tree's rule (ccs-list): the deepest enabled entry whose path
    // holds this one; a disabled entry is never anyone's parent, and neither is
    // a pinned one (it is listed on its own, above the heading).
    const nestable = repos.filter((r) => !r.disabled && !r.pin);
    return okOutcome({
        repos: repos.map((r) => listItem(r, r.pin ? null : findParentRepo(r, nestable), withPaths)),
    });
}
export function runList(args) {
    const json = wantsJson(args);
    onInterrupt(COMMAND, json);
    return emit(COMMAND, listOutcome(args), json);
}
