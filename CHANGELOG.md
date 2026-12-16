# Changelog

[日本語](CHANGELOG.ja.md)

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.1] — 2026-12-16

### Fixed
- **What 0.8.0 brought is on npm from this version.** 0.8.0 was released on GitHub only: the workflow that publishes to npm did not start, so npm went from 0.7.2 to 0.8.1, and 0.8.1 is the first version with the provenance statement described under 0.8.0. The workflow can now also be started by hand on a release tag. `ccs` itself is the same as 0.8.0.

## [0.8.0] — 2026-12-16

### Added
- **A copy install (`install.sh`) now shows the version it was installed from, and gets update notices.** `install.sh` records that version and the checkout it copied from in `~/.claude/scripts/ccs-install-info`, and ccs reads it: `ccs --version` and `product_version` in every `--json` answer go from `0.0.0-dev` to the real version, and the update notice offers `cd <your checkout> && git pull && npm install && ./install.sh`. For readers: the keys, `schema_version`, the `checks[]` and the exit codes do not change — only what a copy install reports. A copy made by hand (`cp bin/ccs …`) stays `0.0.0-dev` with no notice, and so does a copy install whose checkout has been moved or deleted (the version still shows; there is no command to offer). npm installs and clones are unchanged.
- **The npm package carries a provenance statement.** It is now published by GitHub Actions with npm's trusted publishing, so `npm audit signatures` can check which commit of the public repository it was published from. What the statement covers is that the package is the content of the public tag. The `bin/*.js` files are compiled from the `.ts` sources before the tag is made, and the statement does not cover that step.

## [0.7.2] — 2026-12-16

### Fixed
- **A name or a path written in `repos.yml` can no longer take over the terminal through a notice.** A notice on stderr naming such a value — a folder that is not there, a line `repos.yml` could not be read — passed it on as written, so an escape sequence or a mark that reorders text acted on the terminal. Those characters are now written as `\uXXXX`, as `--json` already did; an ordinary name in Japanese or with emoji looks exactly as before.
- **A switch on the settings page that could not be saved says so.** Clicking Updates or Top row drew the page again with the old value and no word about it; the guide line now says it was not saved, as the language switch already did. The line is also short enough to be read whole at 120 columns: its end, the command to run, used to be cut off.
- **Switching the language leaves no files behind in the temporary folder.** `ccs` starts again in the new language in place of itself, so the files of the run that ended — the refresh's messages and its result file — were left where they were. They are taken away before the restart.
- **A conversation reached through a link into a hidden folder is hidden too.** With `defaults.hide_sessions_under` set, a conversation whose folder was written as a path that only resolves into a hidden folder was still listed; now the resolved path is compared as well, whichever side holds the link.
- **"Projects cannot be removed from the list" stays on the screen until a key is pressed, whatever your shell is.** The line was shown by a wait that only bash reads the same way, so under zsh (the default on macOS) it flashed by before it could be read.
- **Closing the terminal while the list is refreshing no longer holds up the next refreshes.** The refresh was killed with the terminal and left its lock (`~/.cache/ccs/scan.lock`) behind, so for 5 minutes every `ccs` skipped its refresh and showed the old list. A lock whose process is gone is now taken over at once.

## [0.7.1] — 2026-12-15

### Breaking
- **Groups are gone, and with them `launch`, `lead` and `defaults.groups_dir`** (see Removed). They no longer stop or change anything: one line says they are ignored.
- **The machine interface is at `schema_version` 2.0.0** (see Removed): `kind`, `launch`, `lead`, `groups[]`, `defaults.groups_dir` and the `groups_dir` check are gone.
- **After this version has refreshed the cache, ccs 0.6.0 and earlier cannot refresh it** (see the cache schema under Changed). To go back, run `rm ~/.cache/ccs/state.db` after reinstalling the older ccs.

### Removed
- **Groups are gone.** The list is projects, then past conversations — nothing else. `launch: false` display-only headers, `lead: true` (the 👑 row), the Groups heading, group previews, and `defaults.groups_dir` (group definition files kept by another tool) are all removed. A `repos.yml` that still carries `launch`, `lead` or `defaults.groups_dir` opens as if they were not written — not even their type is checked — with one line saying they are ignored; an entry that had `launch: false` is now a normal row that Enter opens. What stays: an entry whose `path` sits inside another entry's `path` is still listed under it, indented, with that entry's name after its description (dim), and typing that name still narrows the list to it, the entries in its folder and their conversations.
- **The machine interface is at `schema_version` 2.0.0** (a breaking change). `ccs list --json` no longer has `kind`, `launch`, `lead` or `groups[]`; `ccs config get` no longer has `defaults.groups_dir`; `ccs doctor` has no `groups_dir` check (10 checks, not 11); `ccs open --repo` never answers `not_launchable`. Readers that only take the keys they know keep working; one that switches on `kind` must stop doing so.

### Changed
- **The list opens at once.** With a cache from an earlier run, `ccs` shows the list from it right away and refreshes behind it; when the refresh is done the list is reloaded in place, keeping what you typed. On fzf 0.71.0 or newer the refresh asks for that reload through a Unix socket of ccs's own, so the list answers keys and moves the cursor the whole time the refresh runs, and the cursor stays on the row it was on even when rows above it come and go. On an older fzf the list is reloaded as before: it does not answer while the refresh finishes, and the cursor keeps its place by row number, so it can end up on another row. A failed refresh keeps the cached list, marks the frame, and explains it after the list closes. The first run and `ccs --refresh` still refresh first.
- **Refreshing is faster.** A conversation that grew is read on from where the last refresh stopped instead of from the top (a file that shrank, was replaced, or whose start or the byte before that point no longer matches, is read from the top again; the result is the same). Entries in one git repository (folders inside the same repository) share one set of git calls, a repository runs its git calls side by side with three calls instead of five, and the slowest repositories start first. On one Mac, the time to the list after a while away went from about 2 s to 0.3–0.4 s, and the refresh behind it from 4–6 s to 1.2–1.7 s.
- **The cache's schema is 7** (`repos.pin`, the pinned rows; `sessions.scan_state`, where the last refresh stopped reading each conversation; `repos.launch` and `repos.lead` are gone with the groups). Schema 5 and earlier are migrated on the next refresh. **An older ccs (0.6.0 and before) can still open the list from such a cache, but can no longer refresh it**: its refresh names those two columns and stops with `[ccs-scan] fatal: table repos has no column named launch` (the list stays the cached one, `ccs --refresh` exits 1, and its `ccs doctor` says `cache_schema_newer`). Run `rm ~/.cache/ccs/state.db` and that ccs builds its own cache again (`repos.yml` is not touched).
- **The list shows one row less** while the action row is shown (80x24: 7 list rows instead of 8). Hide the row to get it back.
- **On fzf older than 0.62, the hint in the search box is left out when it does not fit** (40 columns): fzf 0.61 let it run out of the frame.

### Added
- **The list offers only the conversations that open.** A past conversation is listed when its folder is there, inside `$HOME`, and outside every folder `defaults.hide_sessions_under` names; the others are left out of the list and of `ccs sessions --json`, which counts them in a new `hidden`. Nothing is deleted — the conversation's own file and its cache row stay, so a folder that comes back is listed again at the next launch. The folder is looked at when the list is built (never written into the cache), and each folder only once.
- **`defaults.hide_sessions_under`** (a list of folders under `$HOME`, `~` expanded, empty by default): the conversations held in them are not listed. `ccs config get` shows it as `{ "set": …, "count": … }`, with the folders themselves only under `--with-paths`; `ccs config set` does not take it (edit `repos.yml`). A value that is not a list of paths, or a path outside `$HOME` or with a shell metacharacter, is an error naming the key.
- **`pin: true` keeps an entry at the top of the list.** A pinned entry is listed above the Projects heading, before every other row, in the order `repos.yml` writes them, with no heading of its own — so the cursor starts on the first of them when the list opens. A pinned row is neither a parent nor a child in the nesting (the entries inside its `path` nest as they would without it), and its past conversations are listed as usual. `ccs list --json` adds `pin` to each entry, and the cache keeps it (**schema 7**, a plain added column: an older ccs still reads and writes such a cache). Use it for an entry that starts Claude Code outside a project. Must be a real boolean; a quoted `"true"` is an error naming the key.
- **An action row under the title: `⚙ Settings(F2)  🌐 English / 日本語(F3)  ? Help(F1)`.** Click a word or press its key. **F1** shows `ccs --help` and **F2** a settings page in the Details pane (the same key again goes back; moving the cursor brings the details back). **F3**, or a click on English / 日本語, writes `defaults.language` to `repos.yml` (creating the file with the `ccs init` template when there is none) and reopens the list in that language with the same arguments and the text you typed. When `--lang=` or `CCS_LANG` decides the language, the list does not change it and says so in one short line. On a narrower terminal the row drops the key names, then the words, so ⚙, 🌐 and ? stay whole and clickable down to 40 columns.
- **Switches on the settings page.** While it is shown, the guide line reads `Updates: ON  Top row: ON`; a click switches `defaults.update_check` or `defaults.action_row` in `repos.yml` (from the next start).
- **`defaults.action_row`** (`true` / `false`, default `true`): `false` hides the row; F1, F2 and F3 still work. `ccs config get` shows it, `ccs config set defaults.action_row` takes `true` or `false`, and `ccs doctor --json` adds `settings.action_row` (`"on"` / `"off"`). Like `update_check`, any other value (a quoted `"false"` too) is `config_invalid`.

### Fixed
- **`ccs init --auto-discover` now refuses, when adding, a selected line whose name or path has a control character or a text-direction mark** (the same check `ccs repo add` uses for a name). The line is skipped with one `[ccs-init] selected line skipped …` line on stderr (the characters written as `\uXXXX`), the other lines are added, and the exit code stays 0. The scan already left such paths out; this holds the adding step to the same rule.

## [0.6.0] — 2026-11-18

### Added
- **Japanese and English.** ccs's own text (the list, the preview, notices, warnings, errors, `--help`, `ccs init`, the `doctor` table) follows `--lang=ja|en`, then `CCS_LANG`, then `defaults.language` in `repos.yml` (`auto` / `ja` / `en`), then the OS locale (`LC_ALL`, `LC_MESSAGES`, `LANG`: `ja…` is Japanese, anything else English). `ccs config get` and `ccs doctor --json` add `language` to their settings; `ccs config set defaults.language` takes `auto`, `ja` or `en`. `--json`, exit codes and code words do not change with the language. The README and this changelog are now split into English (`README.md`, `CHANGELOG.md`) and Japanese (`README.ja.md`, `CHANGELOG.ja.md`).

### Breaking
- **ccs's text is English unless your locale (or a setting) says Japanese.** Until 0.5.x the list's look was always in Japanese; with an English or empty locale (common on macOS) it now opens in English. Put `language: ja` under `defaults:` in `repos.yml` to keep Japanese.
- **ccs now needs Node 24.12.0 or newer** (was 22). `engines.node` is `>=24.12.0`, `ccs doctor` reports an older Node as `node_too_old` (the check now compares the minor version too), and `install.sh` asks for 24.12.0. On Node 22 or early 24, upgrade Node first, then install ccs again. 24.12.0 is where Node's own TypeScript type stripping became stable, which ccs now uses instead of tsx.
- **One look only: the `classic` look is gone, and ccs needs fzf 0.61.0 or newer** (was 0.42.0). The list always opens in the full-screen look with plain words (what `ui: simple` used to choose). On an older fzf ccs does not open the list and says so in one line; `ccs doctor` reports it as `fzf_too_old`, and `fzf_too_old_for_headers` and `fzf_too_old_for_simple` are no longer reported. `install.sh` asks for 0.61.0.
- **`--ui=` is a usage error (exit 2) and `CCS_UI` is no longer read.** Remove them from aliases and scripts.
- **`defaults.ui` in `repos.yml`**: `simple` (or empty) is read as before and changes nothing; `classic` prints one warning and opens the list as usual; any other value is still an error. `ccs config set defaults.ui` takes only `simple` (`classic` is `invalid_value`, exit 6). `ccs config get` and `ccs doctor --json` keep the `defaults.ui` / `settings.ui` keys, always `"simple"`.

### Changed
- **The update notice says when the new version needs a newer Node.** The daily check also reads the public manifest of npm's latest version (one more GET, still with no ccs version or machine details) for its `engines.node`; when your Node is older, the notice names the Node it needs and says to upgrade Node first, and the frame adds "upgrade Node first" on a wide enough terminal. A floor written other than `>=X[.Y[.Z]]` is not guessed at: the notice then reads as before.
- **The upgrade command in the notice matches how ccs was installed**: `npm install -g @indigo-gr/claude-code-station` for an npm (or `github:`) install, `cd <clone> && git pull && npm install` for `bin/ccs` run from a clone. A copy install (`install.sh`) still gets no notice.
- **The README recommends npm, and no longer calls the GitHub install "latest unreleased"**: the GitHub repository carries the same released versions as npm.
- **ccs runs its modules with Node itself, not tsx.** The npm package carries JavaScript built from the TypeScript sources at release time (Node does not strip types under `node_modules`); a checkout or the copy install (`install.sh`) runs the `.ts` sources directly with Node. Launching, the list, the preview and every `--json` command work as before. The package no longer depends on `tsx`, so `npm i -g` no longer installs it.
- **`ccs doctor`'s `tsx` check is always `ok`.** It keeps its name and its place in `checks[]` so readers of the JSON are not broken; `tsx_missing` and the `dependency_missing` detail `tsx` are no longer reported. A missing global `tsx` no longer stops `ccs`, `ccs init` or the `--json` commands.
- **The direct dependencies are pinned to exact versions** (`better-sqlite3` 13.0.3, `yaml` 2.8.3) instead of `^` ranges, so `npm i -g` installs the same versions that were tested rather than the newest in the range on the day of install. The versions themselves are unchanged.
- **`ccs init --auto-discover` no longer suggests a repository when any folder in its path** — not only its own name — **has DEL, a C1 character or a text-direction mark**; it prints one `[ccs-init] skipped … in the path` line instead. Until now such a parent folder reached the picker as is.

### Fixed
- **`ccs init --auto-discover` printed a skipped path or a malformed selected line with DEL, C1 or text-direction marks raw on stderr.** Those characters are now written as `\uXXXX`, as in the other `[ccs-init] skipped` line.

## [0.5.1] — 2026-11-16

### Added
- **A Claude Code skill, `ccs`, ships in the package** at `docs/skills/ccs/SKILL.md`. With it, Claude Code can explain how to set up and use ccs, and register projects, set labels and descriptions, group entries and add integration fields under `custom` in `repos.yml`, following ccs's checks (it prefers `ccs repo add` / `ccs config set` and checks the result with `ccs list --json`). Nothing is installed into `~/.claude` automatically: copy it with `cp -R "$(npm root -g)/@indigo-gr/claude-code-station/docs/skills/ccs" ~/.claude/skills/`, and copy it again after upgrading ccs. The README's install section has the steps and how to remove it.

### Changed
- **The README's install section is one path for people installing from npm**: checking the prerequisites (Node 22+, fzf 0.42+, `claude`) on macOS, Linux and Windows (WSL), `npm install -g`, `ccs doctor`, `ccs init --auto-discover` and removing the template entry, opening `ccs`, the optional skill, switching from the unscoped package, upgrading, uninstalling, and common problems. The checkout and manual installs moved under "Other ways to install".
- **`ccs repo add --name` refuses a name with DEL, a C1 character or a text-direction mark** (U+061C, U+200E–U+200F, U+202A–U+202E, U+2066–U+2069) with `invalid_value` (exit 6), the same as `--description` and `label`. Until now a text-direction mark was written to `repos.yml`, and DEL or C1 was refused as `needs_quoting`. A C0 character stays `unsafe_characters`. A name written by hand with such a character is still read.
- **`ccs init --auto-discover` no longer suggests a folder whose name has one of those characters**; it prints one `[ccs-init] skipped …` line instead.
- **JSON output writes DEL, C1, the text-direction marks and U+2028–U+2029 as `\uXXXX`** (`list`, `sessions`, `repo`, `config`, `open`, `doctor` with `--json`). The parsed values are the same; only the bytes on the terminal change, so printing the output no longer reorders or controls the terminal.

### Fixed
- **A name or a group `id` with a text-direction mark reordered what the list and the preview show.** The list rows, the session rows and the preview now draw a name or an `id` with control characters and text-direction marks replaced by a space (runs of spaces become one, ends trimmed; `?` when nothing is left); the name in `repos.yml`, in the cache and after `--repo` is unchanged.
- **A group definition without `label`** took its `id` as the label as is; the label now has control characters and text-direction marks replaced by a space like a written `label` (`groups[].label` in `ccs list --json`). `groups[].id` is unchanged.
- **A path with DEL, a C1 character or a text-direction mark was drawn as is.** The preview (the line under the title, the entries of a group, the folder on the simple card and on a session card, the session preview), the session rows without a project, and the `defaults.groups_dir` line of `ccs config get` now draw a path the same way as a name (`?` when nothing is left). The path used to launch, in the cache and in `--json` output is unchanged. The preview title shown before the cache exists, or for an entry missing from it, now draws the name the same way too.

## [0.5.0] — 2026-11-14

### Added
- **repos.yml is a documented contract** — [`docs/design/repos-yml-schema.md`](docs/design/repos-yml-schema.md) now says which keys other tools may rely on, what they mean under `version: 1`, and how the format may change: while `version: 1` holds, keys are only added (never removed or given a new meaning) and readers ignore keys they do not know; a breaking change moves to `version: 2` with a transition period. Other tools keep their own values under `repos[].custom`. The recommended form is a block list with `name:` and `path:` directly under each item, which line-based readers can parse too; ccs always writes that form.
- **`ccs doctor [--json]`** — tells a script or a GUI launcher whether ccs works here, without a terminal: Node (at least 22), tsx, ccs's own modules, better-sqlite3, fzf (at least 0.42.0), `claude` on `PATH`, `repos.yml` through ccs's checks, the layout line-based readers need, the cache and its schema version. Exit 0 works, 1 does not, 2 bad arguments, 3 could not tell; with `--json`, one JSON object with `schema_version`, `status`, `reasons` and every check's `name`, `status` and `code`. It prints no repo name or path and goes to no network. It writes nothing to ccs's config or cache folders — not even the `repos.yml` template or the cache when they are missing — and the temporary folder it uses in `TMPDIR` (for its time limit, and for tsx) is removed before it ends. It answers even when Node cannot load ccs's modules (a broken `package.json` above a copy install: exit 1, `invalid_package_config`).
- **`ccs list --json [--with-paths]`** — the entries of `repos.yml` after ccs's checks, in file order, for tools that would otherwise parse the file themselves: name, label, description, icon, kind (`repo` or `group`), launch, lead, disabled, parent (the nesting the list shows), tags, and whether the folder exists. Paths only with `--with-paths`; never the launch commands or `custom`. No `repos.yml` is exit 4 (`config_missing`), a broken one exit 4 (`config_invalid`, with the check's word in `detail`).
- **`ccs sessions --json [--project NAME] [--limit N] [--with-titles] [--no-scan]`** — past conversations per project, newest first, at most `N` each (default 5, up to 50): the UUID, when it was last active, and how many were left out. The first request's line (one line, at most 80 characters, secrets masked) only with `--with-titles`; never the summary, the folder or the conversation. It refreshes the cache the way opening the list does (not with `--no-scan`, not without a `repos.yml`).
- **`ccs repo add PATH [--name NAME] [--description TEXT]` and `ccs repo remove NAME`** — add a folder under `$HOME` to `repos.yml`, or take an entry out, without editing the file. `add` checks the folder (under `$HOME` also after symlinks, exists, a folder, no shell metacharacters, not registered yet), names it after the folder unless `--name` is given (`-2`, `-3`… when taken), writes it at the end in the block form with the path as `~/…`, and creates a minimal `repos.yml` when there is none. `remove` never touches the folder, its conversations or the cache, and keeps at least one entry.
- **`ccs config get` and `ccs config set [--repo NAME] KEY VALUE`** — read and change the settings a screen can offer: `defaults.ui`, `defaults.terminal`, `defaults.update_check`, and an entry's `label` and `description`. Launch commands and paths are not settable this way.
- **`ccs open (--repo NAME | --session UUID) [--here | --new-window]`** — start Claude Code without the list, through the same checks as a picked row. `--here` (the default) runs it in this terminal and passes arguments after `--` on; `--new-window` (macOS) hands a one-shot launcher file to the terminal app named by `defaults.terminal` (for now `terminal`, the macOS Terminal) and returns at once. Unlike the list, `open` refuses a folder outside `$HOME` or one that is gone instead of starting in the current folder.
- **`defaults.update_check: false`** in `repos.yml` stops the update check like `CCS_NO_UPDATE_CHECK` (the variable wins). For installs whose updates another tool manages.
- **`defaults.terminal`** in `repos.yml`: the terminal app `ccs open --new-window` opens. Only `terminal` is accepted for now; other apps are added once their way of opening has been tried. `ccs doctor` checks it.
- **`defaults.groups_dir`** (off unless set): a folder of group definition files kept by another tool. ccs reads five keys from each `*.json` in it (`version`, `id`, `label`, `kind`, `members[].path`), uses only `version: 1` and `kind: "logical"`, and lists the `repos.yml` entries whose `path` matches under a display-only header — after all projects in the classic look, after the `launch: false` headers in the simple look. ccs never writes there; broken files are skipped and counted by `ccs doctor` (`groups_dir`), and `ccs list --json` returns the groups in `groups[]`.
- **Writing `repos.yml` is one path** for `repo add`, `repo remove`, `config set` and `ccs init --auto-discover`: one writer at a time (`repos.yml.lock`), the file checked before and after, the previous text in `repos.yml.bak`, written in place (a symlink stays a symlink), and put back when the written file fails ccs's checks. Ctrl-C during a write puts the previous text back (exit 130).
- The JSON shape, exit codes and reason words of these commands are documented in [`docs/design/machine-interface.md`](docs/design/machine-interface.md) and versioned by `schema_version` (now `1.0.0`). Exit codes: 0 ok, 1 failed, 2 bad arguments, 3 could not tell, 4 missing prerequisite, 5 not found, 6 refused by a check, 7 partly done, 130 interrupted.

### Changed
- **`doctor`, `list`, `sessions`, `repo`, `config` and `open` are ccs commands when they come first.** Until now `ccs doctor` opened the list and started `claude doctor` in the picked project (the same for the other words). To pass one of these words on to the launched command, put a flag before it: `ccs --new doctor`. Only the first argument counts; everything else passes through as before.
- **`disabled` and `scan` take only `true` or `false`**, like `launch` and `lead`. Any other value, a quoted string included, is now an error naming the key. **Check your repos.yml**: until now a quoted `disabled: "false"` or `scan: "false"` was read as *true*, so such an entry was hidden or not scanned; it now stops ccs with a message until the quotes are removed. A blank value (`disabled:` with nothing after it) is an error too.
- **`ccs init --auto-discover` now takes a lock and checks `repos.yml` before adding to it**, through the same write path as `ccs repo add`: a file that already fails ccs's checks is no longer appended to (it used to be appended to, then put back).
- **`ccs list --json` under a broken `package.json`** (a copy install below one Node cannot parse) answers exit 1 with the reason word `invalid_package_config`, the same word `doctor` and the list use (it said `internal_error`). The same for `sessions`, `repo`, `config` and `open`.
- **`ccs init --auto-discover` refuses a one-line `repos:` list** (YAML flow style, for example `repos: [{name: a, path: ~/a}]`) before scanning, ends with exit code 1 and leaves the file unchanged. After the usual `🔍 Scanning $HOME for git repositories...` line it prints one line starting `[ccs-init] flow_style_repos:`. Rewrite the list in the block form and run it again.

### Fixed
- **ccs installed under a folder whose name has a space** (an app's `Application Support`, for example) did nothing: the list opened with no rows and exited 0. Each module compared its own URL with its path, and a space is written `%20` in a URL. The list, the preview, the scan, `ccs init` and the new commands now start from such a folder.
- **The YAML parser's own warnings** (an unknown tag such as `!made-up` on a value) printed the offending line of `repos.yml` on stderr. The commands for scripts and tools no longer print them (the list prints them as before).
- **No usable `TMPDIR`** (missing, or not writable): the commands for scripts and tools use `/tmp` instead, and answer with the usual JSON (before: empty stdout, exit 1, and `mktemp`'s message with the path).
- **A check that timed out** in `ccs doctor` (`fzf --version` that never answers) printed bash's own `Terminated` line with the install path; it is no longer printed.
- **ccs run in a folder below a broken `package.json`** stopped with `invalid_package_config` even when ccs itself was fine (Node read that file for tsx's preload). ccs's modules now start from ccs's own folder, so the list opens anywhere; only a broken `package.json` above ccs's own files still stops it. The line naming that file leaves the path out when it holds control characters or text-direction marks.
- **A value that refers to itself** (a YAML anchor used inside itself, such as `disabled: &x [*x]`) crashed with a TypeError; it is now an error naming the entry (`entry_invalid`), like any other wrong value.
- **A blank `description:` or `icon:`** (YAML null) showed the word `null`; it now counts as not set (no description, the default icon).
- **The `custom` size error** says what is measured: the limit is 64,000 characters of the JSON form, not 64KB of bytes.
- **A broken `package.json` above ccs** — Node refused to load ccs's modules, and ccs opened an empty list (or suggested `ccs --refresh`, which could not help) and exited 0. The package now carries its own `bin/package.json`, so a `package.json` above it is never read. A copy install (`install.sh`) can still sit under one; then ccs stops with exit code 1 and one line naming the file, with the reason word `invalid_package_config`, in both looks.

### Security
- **Release tags are signed** — from this version on, each `vX.Y.Z` tag in this repository carries an SSH signature, and a release is not published unless the tag it is built from is signed by an expected key.

## [0.4.1] — 2026-11-08

0.4.0 was tagged in the work repository but never published; its changes ship in 0.4.1.

### Added
- **Version and copyright on screen** — both looks show `ccs v<version>` and `Copyright © INDIGO GROUP LLC.` in the frame's top border (fzf's border label: after the title in the simple look, new in the classic look). The label costs no list row and survives `change-header`. On a narrow terminal the label shortens instead of running over the frame's corners: the title goes first (simple), then the word `Copyright` (`© INDIGO GROUP LLC.`), and the version stays. `ccs --help` prints the copyright too.
- **Update notice** — when npm's latest is newer than the running version, the classic look prints one line with the upgrade command above the picker. The simple look says so in the list's frame and prints the command after the picker closes. No notice for a prerelease on either side, or when nothing is known about the latest version.
  - **What goes over the network**: at most once a day (an hour after a failed attempt), a background process sends one HTTPS GET to `https://registry.npmjs.org/-/package/%40indigo-gr%2Fclaude-code-station/dist-tags`. It carries no ccs version, repo, session or machine details. See "Update check" in the README.
  - **It cannot slow or stop ccs**: the launcher only reads the last answer from `~/.cache/ccs/update-check` and never waits for the request, which has a 3-second limit. Offline, ccs behaves as before.
  - **Turn it off** with `CCS_NO_UPDATE_CHECK=1` (no request, the cache is not read). `CCS_UPDATE_REGISTRY` points the check at another registry.
- `author` in `package.json`.

### Changed
- The copyright holder is now INDIGO GROUP LLC. (`LICENSE`, `package.json`, README, on screen). The license stays MIT.
- `tput` is no longer required.
- **Works on npm 12 as is, and needs Node 22** — npm 12 blocks dependency install scripts by default, also for a global install, so with `better-sqlite3` 11 the plain `npm install -g` reported success and left a `ccs` that could not start (this applies to earlier versions of ccs). `better-sqlite3` 13 ships prebuilt native modules, so no script is needed. It requires Node 22 or newer, and so does ccs now (`engines`, `install.sh`, README). On a platform with no prebuilt module, `ccs` says so. An existing `state.db` is reused.

### Fixed
- **Terminal width** — `tput cols 2>/dev/null` inside `$()` answered 80 at any width, so the classic look's short guide line for narrow terminals never appeared. ccs now asks the terminal with `stty size` (an exported `COLUMNS` wins), so terminals under 80 columns get that short guide line.
- **Copy install** — without a `package.json` next to `bin/` (`install.sh`, the README's manual install), `ccs` exited with code 2 and no message before doing anything. It now runs as `ccs v0.0.0-dev`, and a copy install gets no update check or notice.
- **Another package's version** — `ccs` took its version from whatever `package.json` sat above `bin/`, so a copy install could show another project's version. It now reads the file only when its `name` is this package; otherwise, or when the file cannot be read or parsed, it runs as `ccs v0.0.0-dev`.
- **Simple look**: the no-match message stayed only some of the time, because the guide line overwrote it; it now stays until the search matches again.
- A scan that fails on opening the cache no longer leaves its lock behind (later scans said "another scan is in progress" for 5 minutes and hid the real error).
- The install instructions add `~/.claude/scripts` to the end of `PATH`, so it cannot shadow system commands. If you followed the earlier instruction, you may want to change that line in your shell profile.

### Security
- **A repos.yml field can no longer choose the command** — a tab, newline or unit separator in `icon` moved the row's columns, so picking that repo (or one of its sessions) ran what the field named instead of the repo's command. Icons are now cleaned wherever they are drawn, `ccs-list` drops a row of the wrong shape, and `bin/ccs` refuses a command with shell metacharacters or control characters.
- **Wildcards in `command`** are passed as written (`claude *` gets the argument `*`). Splitting into words is unchanged.
- **A session's cwd** with a `..` segment is no longer taken from the session file, so it can neither open outside `$HOME` nor reach the clipboard through `^Y`.
- **The preview hides secrets before cutting text**, so a key across the cut no longer shows its beginning (messages, `cwd`, `gitBranch`, `version`).
- **The scan stays inside a repo**: a file in `handoff/` or `pendings/`, or the folder itself, is not read when it is a symlink out of the repo. A symlink that stays inside the repo still works.
- **The scan runs nothing a repo configures**: git runs with `core.fsmonitor` off and no hooks, and a scan no longer rewrites a repo's index.
- **Display text** loses C1 controls and text-direction marks too; `description`, `tags` and `icon` are now cleaned in the classic preview as well. Emoji and Japanese text are unchanged.

## [0.3.3] — 2026-11-06

### Changed
- Republished to update the package's public contact details on npm. No functional changes.

### Security
- Lockfile: `tsx` 4.23.15, which brings `esbuild` 0.28.2 ([GHSA-g7r4-m6w7-qqqr](https://github.com/advisories/GHSA-g7r4-m6w7-qqqr), a path traversal in esbuild's development server on Windows). ccs never runs that server — tsx only uses esbuild to transform code — so ccs was not affected. A fresh `npm install -g` already resolved the newer tsx; this updates the lockfile used by installs from the repository (`install.sh --with-deps`).

## [0.3.2] — 2026-11-05

### Changed
- **npm package renamed to `@indigo-gr/claude-code-station`** — install with `npm install -g @indigo-gr/claude-code-station`. The unscoped `claude-code-station` (0.3.1 and earlier) is deprecated and gets no new versions; switch once with `npm uninstall -g claude-code-station && npm install -g @indigo-gr/claude-code-station`. The `ccs` command, `~/.config/ccs/repos.yml` and the cache are unchanged. No code changes.

## [0.3.1] — 2026-11-04

### Added
- **`lead: true`** — marks the entry that leads its group (a director or coordinator). It is listed first among its siblings instead of in name order — in both looks, in the list and in the group preview — and the simple look draws it with 👑 (its card says "👑 このグループの統括です", the group card tags it （統括）). Must be a real boolean. Stored in the cache as `repos.lead` (**schema v4**, plain `ADD COLUMN ... DEFAULT 0`; readonly readers synthesize the default on a v3 cache, and 0.3.0 keeps working against a v4 cache). Without `lead`, every order is unchanged.

### Fixed
- **Simple look: emoji widths** — the name column was padded counting an emoji that has no emoji presentation (🛰, ✍️, 🛠️, ✴️ — VS16 included) as two columns, while fzf and wcwidth count it as one, so those rows' descriptions started one column left and the glyph ran into the name. Widths now follow wcwidth (2 only for CJK and `Emoji_Presentation`), and the icon cell is always padded to two columns.

## [0.3.0] — 2026-11-04

### Added
- **Friendlier look (`ui: simple`)** — `defaults.ui: simple` in repos.yml (or `ccs --ui=simple`, or `CCS_UI=simple`; flag > variable > repos.yml) opens ccs full screen with rounded frames, four labels (Claude Code をはじめる / さがす / えらぶ / 中身), a Japanese guide line that shows only Enter / ↑↓ / Esc, a ghost hint in the empty search box and a highlighted cursor line. Needs fzf 0.61+ (`--ghost`); on an older fzf the classic look opens with one line saying why. The classic look is the default and is unchanged byte for byte (list rows, preview text, fzf arguments and launcher output were compared against 0.2.4).
  - **Groups first** — the list is ordered groups (`launch: false` headers and everything inside them) → other projects → past conversations, each under a heading row (empty sections get none). Nested entries are indented instead of drawn as a tree, and rows inside a group end with the group's name (dim), so typing the group's name narrows the list to the group, its projects and their conversations. The list keeps its order while filtering (`--no-sort`), every query edit returns the cursor to the top match (`change:first`), the cursor never rests on a heading row, and a far-right match no longer scrolls a row and hides its name (`--no-hscroll`).
  - **Cards instead of badges** — rows carry only the name and description; the preview shows a card per row: what Enter will do, the folder (`~/…`), when it was last used, unsaved changes / handoff notes / pending items / connected services in plain words, recent topics, and — for a past conversation — the conversation itself without tool placeholders. A missing folder is said plainly, with where Enter will open instead. Times read like speech (たった今 / N 分前 / N 時間前 / きのう / N 日前 / 10月25日), calendar-aware.
  - **Guidance at dead ends** — Enter on a heading, a group header or an empty result flashes a one-line reason in the guide line instead of doing nothing; Esc prints how to come back; with nothing to open, ccs prints how to add projects (or that there are no conversations yet, for `.` / `--resume`) instead of an empty picker; a `repos.yml` the scan cannot read is flagged in the frame and its error is printed after the picker closes. Narrow terminals (under ~100 columns) get the preview below the list.
- `ccs-scan --print-ui` prints `ui=<mode>` (the launcher learns `defaults.ui` from the pre-scan it already runs, so the default launch costs no extra process); the value is also stored in the cache's meta table (`defaults_ui`) for `ccs --no-scan`, read back with `ccs-list --print-ui`.
- `test/tty/ccs_tty.py` — a stdlib-only pseudo-terminal harness (small VT100 screen model, answers fzf's cursor-position query) and `test/ccs-tty.test.ts`, which run the simple look on a real fzf at 120x36 and 80x24. Skipped when python3 or fzf 0.61+ is missing.

### Changed
- The first-run `repos.yml` template mentions `# ui: simple` (commented out).
- `defaults.ui` must be `simple` or `classic`; any other value is a config error (no silent fallback).

## [0.2.4] — 2026-10-21

### Added
- **Group headers (`launch: false`)** — a repos.yml entry with `launch: false` is listed as a display-only header row (`KIND=group:<name>`) for a parent folder that must not be launched; the repos inside its `path` nest under it by the existing deepest-path rule. Enter (and double-click) on a header keeps the picker open (fzf 0.45+ `transform` binding, detected from `fzf --version`; older fzf accepts the row and ccs exits quietly, like the separator). `^I` copies the header's path, `^Y` copies nothing, `^D` shows the same "edit repos.yml" note as repo rows. The preview shows the header's path, description, a not-launchable note, and its entries (display names + relative dirs). Headers carry no badges and are skipped by the repo scan. `path` is required for a header; `launch` must be a real boolean (a quoted `"false"` is rejected instead of being coerced to `true`).
- **Display names (`label`)** — an optional `label` is shown instead of `name` in the repo row, the `‹parent›` hint and the preview title (with the `name` dimmed after it). `name` stays the unique key everywhere else; past-session rows keep showing `name`. Display-only like `description`: shell metacharacters are allowed and control characters are stripped at render time.

### Changed
- **Nested repos render as a tree** — children use `├ ` for earlier siblings and `└ ` for the last one, and deeper levels draw a `│ ` rail while an ancestor still has later siblings (previously every child used `└ `). The dim `‹parent›` hint uses the parent's display name and is omitted when it equals the row's own display name.
- **Schema v3** — `repos.launch INTEGER NOT NULL DEFAULT 1` and `repos.label TEXT NOT NULL DEFAULT ''` (plain `ADD COLUMN`). ccs-list / ccs-preview (readonly, no migration) synthesize the defaults on a not-yet-migrated v2 cache, and 0.2.3 keeps working against a v3 cache: its repos statements name explicit columns, so the new columns take their defaults on insert and are never read.

### Fixed
- **Empty columns no longer shift the picked row** — `bin/ccs` parsed the picked row with `IFS=$'\t' read`, and TAB is IFS whitespace, so an empty column was merged away: a repo with no `description` could not be launched (`Unknown row kind`, because KIND:KEY held the cwd). Tabs are now swapped for `\x1f` before the read, which keeps empty fields.
- A repos.yml entry without `path` no longer counts as the parent of every other repo in the list nesting (an empty path matched every absolute path as a prefix).

## [0.2.3] — 2026-10-14

### Added
- **Nested repos are grouped in the list** — a repo whose `path` sits inside another listed repo's `path` now comes right after that repo, indented (`  └ 📁 child  ‹parent›`), instead of wherever its name sorts. The nearest enclosing path wins (the same deepest-path rule that maps sessions to repos), deeper nesting indents further, and siblings stay name-sorted. The dim `‹parent›` suffix keeps the relation readable when a fzf query hides the parent row, and a query for the parent's name matches its children too. Derived from `path` at list time — no `repos.yml` key and no cache migration. A disabled parent is not listed, so its children stay top-level.

## [0.2.2] — 2026-06-21

### Fixed
- **Version drift** — `bin/ccs` no longer hardcodes the version string. It now reads `version` from `package.json` next to the script, so `ccs --version` always matches the package version. The 0.2.1 publish shipped `VERSION="0.2.0"` because the bash constant was not bumped in tandem with `package.json`. Copy-install layouts (install.sh drops `bin/ccs` into `~/.claude/scripts/` without `package.json`) fall back to `0.0.0-dev`.

## [0.2.1] — 2026-06-21

### Added (v0.2.1 features)
- **`ccs init --auto-discover [--depth N]`** — scans `$HOME` (depth 5 default) for git checkout roots, excludes noise dirs (`node_modules`, `Library`, hidden dirs, ...), stops at repo roots, skips symlinks, subtracts repos already in `repos.yml`, and presents the rest in an fzf multi-select. Selections are appended to `repos.yml` comment/format-preservingly (yaml `parseDocument`) with a `.bak` backup and a full-validation rollback, then indexed immediately. Plain `ccs init` scaffolds the config template.
- **Account-free npm install** — `npm install -g github:indigo-gr/claude-code-station` now works end-to-end: `bin/ccs` resolves `$0` through npm's global-bin symlink to find its sibling modules, `tsx` ships as a runtime dependency and the package-local copy is preferred over PATH (a global tsx is only needed for bare-checkout use), and the `files` field keeps the tarball lean. Verified via `npm pack` + sandbox-prefix global install.

### Fixed (review 2026-06-12 — 4-perspective defensive review cleanup)
- **C-2 (High)** — `ccs-delete.sh` no longer dies silently under `set -e` when `rm` fails: the failure is reported, the "Press Enter" prompt still runs, and the script exits 1. `du` failure (file vanished mid-flow) falls back to `?` instead of killing the script.
- **C-1 (High)** — `git log` parsing uses NUL (`%x00`) separators instead of tabs, so a commit subject containing a literal TAB can no longer shift the split and persist subject fragments into `last_commit_at`. Regression test commits a tab-in-subject fixture.
- **C-4** — a session JSONL growing past the 50MB cap now keeps its (stale but resumable) row, stamps the new size/mtime, and stops being re-parsed on every scan; previously the row was permanently stale AND re-attempted forever.
- **C-5** — `ccs-list` cold-start friendly hint was dead code: the `isMissing` patterns never matched `openDb()`'s actual "state.db not found" message. Pattern added; the regression test now asserts the friendly branch specifically (the old test passed via the raw fatal path).
- **C-3** — Twilio Account SID masking accepts uppercase hex (`AC[a-fA-F0-9]{32}`).
- **DA-3** — `buildRepoResolver` registers each repo root under its realpath too, so repos registered via symlinked paths (or macOS `/var` aliasing) claim their sessions.
- **A-8** — sessions not mapped to any repo now launch with the documented fallback chain (`defaults.command` > `CCS_CMD` > `"claude"`) via the new `meta.defaults_command` value, instead of a hardcoded `"claude"`.
- **A-10** — `--current-only` filters in SQL (`cwd = ? OR (cwd >= ? AND cwd < ?)`) so `idx_sessions_cwd` applies; sibling dirs sharing the cwd as a string prefix are excluded by construction.
- **A-6** — the resolved `defaults.command` (including `CCS_CMD`/`CCR_CMD` origin) is SHELL_METACHARS-validated in `loadConfig()` even when no repo inherits it.
- **K-4** — `command` / `custom` ConfigError messages carry the `repos.yml: repos[i].field` prefix like every other validation error (the Phase 6 "at index" phrasing is retired).
- **K-9** — `npm test` runs via `node --import tsx --test` (works on the documented Node >= 20, not just Node >= 23.6 type-stripping); `"type": "module"` added to silence `MODULE_TYPELESS_PACKAGE_JSON`.
- **K-10** — `install.sh` lists installed files with `find -maxdepth 1` instead of `ls | grep` (SC2010).

### Changed (review 2026-06-12 — structure)
- **A-4** — session indexing extracted from `ccs-scan.ts` (999 lines) into `bin/ccs-scan-sessions.ts`; `parseSessionJsonl` / `buildRepoResolver` / `scanSessions` are exported and unit-testable.
- **A-1 / A-2 / A-3 / K-8** — new `bin/ccs-utils.ts` is the single source for `truncate`, `timeBucket` / `formatRelativeTime` / `formatDateTime`, `extractText` (tool blocks behind an explicit option), `UUID_RE`, and `MAX_JSONL_SIZE`. The list/preview copies (which had already drifted in whitespace handling and 日本語/English suffixes) are gone; relative time renders uniformly as English ("5m ago"). List session badges show `-` for unparseable timestamps instead of echoing the raw DB string.
- **Schema v2** — new `meta(key, value)` table (idempotent migration; `getMeta` degrades to null on pre-v2 caches read by readonly consumers).

### Tests (review 2026-06-12)
- New `test/ccs-utils.test.ts` pins the unified helper semantics (thresholds, control-char stripping, tool-block extraction, UUID gate).
- New regression tests: tab-in-commit-subject (C-1), oversized-JSONL keep/touch/skip via sparse `ftruncate` (C-4), symlinked-repo session mapping (DA-3), cold-start friendly hint (C-5), unmapped-session command fallback incl. pre-v2 cache degradation (A-8), `--current-only` exact/subdir/sibling-prefix (A-10), `defaults.command`/`CCS_CMD` origin validation (A-6), uppercase Twilio SID (C-3), meta round-trip + v1→v2 upgrade.
- `freshImport()` comment in the config tests now states the truth: the ESM cache is NOT busted; module state resets go through exported hooks (C-6).
- 110 tests, all green.

### Docs (review 2026-06-12)
- Regression checklist #4 (secret patterns: 26 unified) and #18 (risky-command warning removed in Phase 6 S2) corrected; stale `isUnderHome` backlog entry closed (fixed by audit M-4); README architecture diagram lists all 14 bin/ modules; `REVIEW.md` reflects the metachar hard-reject reality; `sqlite-schema.md` documents schema v2 + the sessions-first scan order; `repos-yml-schema.md` documents the NEW-3 name policy, unified error formats, and the unmapped-session fallback.

### Fixed (review 2026-06-12 — follow-up batch)
- **COUNT(*) in-transaction** — `scanOneRepo` reads its session aggregates inside the write transaction, so a concurrent process committing session changes can no longer slip between the read and the `repo_stats` upsert.
- **Advisory scan lock** — `<cacheDir>/scan.lock` (O_EXCL create, 5-minute stale takeover): a second concurrent scan skips with a stderr note instead of racing the sessions cleanup (original CR2 H3). `ScanResult.lockSkipped` exposes the skip.
- **PRAGMA tuning** — write-path connections set `cache_size = -8000`, `temp_store = MEMORY`, `mmap_size = 64MB` (readonly preview path untouched).
- **install.sh runtime deps** — `node_modules` is symlinked from the repo checkout into the install dir so installed scripts resolve `better-sqlite3`/`yaml` (closes the backlog HIGH short-term; npm-package distribution remains the long-term plan).
- **Prompt visibility on piped stdin** — `ccs-delete.sh` and `install.sh` print prompts explicitly to stderr (`prompt_read` helper) instead of relying on `read -p`, which bash renders only when stdin is a TTY. TTY behavior is unchanged (`read -p` also writes to stderr); scripted/piped use no longer loses the prompts, and the shell tests now assert them.

### Tests (review 2026-06-12 — follow-up batch)
- New `test/ccs-shell.test.ts`: the previously-untested bash surfaces — `bin/ccs --version/--help` and the full `ccs-delete.sh` matrix (non-UUID rejection, not-found, confirmed delete incl. subagent-dir removal, declined delete, and the C-2 rm-failure branch) — driven by node:test + spawnSync with sandboxed HOME/XDG. No bats dependency.
- Advisory-lock test: fresh lock → skip; stale lock → takeover + release.
- 118 tests, all green.

### Security (audit 2026-06-12 hardening)
- **H-1 / NEW-1 — session intake sanitization**: a session `.jsonl` `cwd` no longer reaches the Ctrl-Y clipboard command unchecked. Session `cwd`/`topic`/`summary`/`branch` and workspace `first_line` are now gated at scan time via a shared `bin/ccs-sanitize.ts`: shell metacharacters reject the `cwd` to an `"unknown"` sentinel (blocks deferred command injection on paste), and control characters incl. ESC are stripped (blocks ANSI/terminal-escape spoofing in the `--ansi` fzf list and preview).
- Ctrl-Y clipboard line now `%q`-quotes the `cwd`/`uuid` (defense-in-depth for H-1); list/preview renderers strip control chars on the display side too (defense-in-depth for NEW-1).
- **NEW-3** — `repos.yml` `name` now rejects the full `SHELL_METACHARS` set (was only `\t \n \\`), matching the `path`/`cwd`/`command` policy.
- **NEW-2** — `bin/ccs` `new:` row validation rejects control chars (incl. ESC) in addition to shell metacharacters.
- **M-1** — secret patterns expanded 19 → 26: GitLab PAT, GitHub fine-grained PAT, Google OAuth secret, SendGrid, npm token, Slack webhook URL, generic `KEY=value`, and any-scheme `user:pass@` URL credentials.
- **M-2** — session `cwd` is now run through `maskSecrets`; preview-pane header fields (`cwd`/`branch`/`version`) are masked too.
- **M-3** — `ccs-delete.sh` cache cleanup uses a bound-parameter delete (`bin/ccs-delete-session.ts`) instead of string-concatenated SQL.
- **M-4** — `isUnderHome` resolves symlinks (`realpathSync`), closing the `~/escape -> /` HOME-escape.
- **L-1** — `bin/ccs` HOME check requires `$HOME` itself or a `$HOME/` child (rejects sibling dirs like `/Users/xEVIL`).
- **L-2** — `rm -rf` of the subagent dir is guarded by a final-form `<projects>/<dir>/<uuid>` check.

### Fixed (audit 2026-06-12 logic)
- **C-1 (critical)** — `scan()` now runs the sessions pass before the repo pass, so `repo_stats.session_count_total` / `session_last_at` are correct after a single `--refresh` (previously lagged one scan; a fresh DB showed every repo as `💤 未使用`).
- **logic H-1** — `--no-sessions` scans preserve the previous session aggregates instead of rewinding them to 0.
- **H-2 / M-1 (time)** — list and preview parse DB timestamps through a shared `bin/ccs-time.ts` that treats naive SQLite `datetime('now')` values as UTC (no more JST skew); `sessions.indexed_at` is written as ISO 8601 for a single in-DB time format.
- **H-3** — preview "Recent" sessions use the same `WHERE repo_name = ?` population as the "Total" count (no more Total/Recent disagreement).
- **H-4** — `message_count` counts only `user`/`assistant` rows, matching the preview.
- **M-4 (logic)** — sessions started in a repo subdirectory map to the repo via longest-prefix matching.
- **M-3 (logic)** — sessions left unmapped (repo added after the session) are re-resolved on later scans.
- **M-2 (logic)** — `scan: false` repos show a `[scan off]` badge so their frozen stats aren't read as current.
- **M-5** — `extractUserText` joins all text blocks (matches the preview), so topics aren't truncated to the first block.
- **M-6** — `started_at` / `last_activity_at` use min/max of timestamps, not first/last line order.
- **L-1 (logic)** — `parseInt` results are `Number.isFinite`-guarded before DB writes.
- **L-3 / L-4 (perf/robustness)** — workspace dir previews `stat` in parallel and read only the first 4 KB per file; chmod failures on the cache (and WAL side files) now warn instead of failing silently.
- **NEW-4** — `busy_timeout = 3000` set on the DB connection so concurrent `--force` scans don't fail with `SQLITE_BUSY`.
- Stale `ccr-preview.ts` header comment in `ccs-preview-session.ts` corrected.

## [0.2.0] — 2026-04-26

### Changed
- **Renamed** from `claude-code-recall` (ccr) to `claude-code-station` (ccs). Binary, repo, and config paths all follow the new name.
- Environment variable `CCR_CMD` → `CCS_CMD`. `CCR_CMD` is still honored (with a stderr deprecation warning) when `CCS_CMD` is unset.
- Minimum Node.js version raised to **20**.

### Added
- **Mixed-mode launcher**: a single fzf list now shows both `NEW` repo rows (launch fresh) and `RESUME` session rows (resume past).
- **Repository state badges** in the preview pane: git status, handoff/ file count, pendings/ file count, and integration links.
- **SQLite-backed state cache** at `~/.cache/ccs/state.db` (or `$XDG_CACHE_HOME/ccs/state.db`). WAL mode, foreign keys on, prepared statements only, `0600` permissions.
- **Configuration file** `~/.config/ccs/repos.yml` with schema validation. Auto-generated template on first run. Full schema: `docs/design/repos-yml-schema.md`.
- **Per-repo custom integration fields** (`custom:` map): built-in known keys for Plane, Attio, Notion, Linear, Slack, GitHub, Figma. Unknown keys rendered verbatim under "Other Integrations".
- **New flags**: `--new`, `--resume`, `--refresh`, `--no-scan`, plus pass-through for unknown flags.
- **New key binding**: `Ctrl-R` to force DB refresh from within fzf.
- **Dependency**: `better-sqlite3 ^11.3.0`, `yaml ^2.6.0`.
- `install.sh --with-deps` opt-in flag to run `npm install` as part of install.

### Security
- All SQLite access uses prepared statements; FK enforced.
- Config/cache directories created with mode `0700`; DB with `0600`.
- `custom:` values documented as trusted user config; README warns against storing API keys.

### Security (Phase 6 hardening)
- Reject shell metacharacters in `command:` config field (S1/S2 — prevents injection via malicious repos.yml)
- Cap `custom` field JSON size at 64KB to prevent local DoS
- Apply `maskSecrets` to `sessions.topic` and `sessions.summary` columns (was only applied to handoff/pending first_line)
- Expand secret patterns from 13 → 19: AWS STS (ASIA), Stripe live/test, Twilio, JWT, database URLs

### Fixed (Phase 6 quality)
- `ccs-list.ts` now opens SQLite in readonly mode with migrate skipped (regression of prior M4 fix)
- `ccs-scan.ts` CLI bootstrap correctly exits non-zero on synchronous throws
- `ccs-preview-session.ts` converted from sync fs to async fs/promises; CLI guards `undefined` session ID
- `deleteReposNotIn` uses `json_each` to avoid SQLite 999-variable limit (supports 500+ repos)
- Replaced unquoted `cut -f` result with `IFS`-based read for space-safe row parsing
- Unified `node:` prefix on all fs/path imports
- Fixed stale `ccr-delete.sh` header comment to `ccs-delete.sh`
- Corrected `sqlite-schema.md` dependency note (removed misleading `npm install -g`)
- `ccs-list.ts` uses `homedir()` instead of `process.env.HOME || ""` for tilde substitution

### Added (Phase 8 — UX polish)
- `ccs-list.ts` emits a dim `── Past Sessions ──` divider between NEW repos and RESUME sessions when both are present. Selecting the divider is a no-op.
- RESUME sessions not mapped to a registered repo now display `❓` as a visible "either one-off run or repo not registered yet" cue. Mapped sessions show the repo's icon (default `📁`).
- `Ctrl-Y` / `Ctrl-I` no longer abort fzf after copying — they flash a `📋 Copied…` header and keep the picker open so you can launch or copy again without re-running `ccs`.
- Label column now has a dim `│` separator between the repo/session name and the description for visual clarity even when the description is empty.

### Fixed (Phase 8 — CR4 remediations)
- `bin/ccs`: separator-row Enter no longer prints `❌ Could not parse selection` — the empty-`ROW_CMD` guard is now scoped to actionable rows only.
- `bin/ccs`: narrow-terminal safety — header line 2 shortened from 81 → 63 chars so it no longer wraps at 80-column terminals.
- `bin/ccs`: `read -r -n1 _` for the new-row Ctrl-D notice accepts any key (was waiting for Enter despite the "press any key" message).
- `bin/ccs-list.ts`: removed an unnecessary non-null assertion in `sessionToRow` by testing `s.repo_display` directly for TS narrowing.
- `bin/ccs-list.ts`: section-separator emit guard uses the explicit `wantRepos` flag instead of the indirect `lines.length > 0` so adding future preamble rows can't spuriously trigger it.
- `install.sh`: checks `fzf >= 0.42.0` (required for the `change-header` binding used by the copy-toast).
- `README.md`: pins `fzf ≥ 0.42.0`, documents the new `^Y`/`^I` copy-keep-open behavior, the `❓` unmapped-session icon, and the section divider.

### Fixed (Phase 7 — CR3 remediations)
- `ccs-list.ts`: cold-start error (state.db not yet created) now prints friendly hint instead of raw stack trace
- `ccs-scan.ts`: apply `maskSecrets` to `last_commit_subject` and `scan_error` before DB write and stderr log
- `ccs-db.ts`: `DbHandle.close()` performs `wal_checkpoint(PASSIVE)` to keep WAL file from accumulating
- `ccs-preview-session.ts`: switched remaining bare `"path"` / `"os"` imports to `node:` prefix
- `docs/design/repos-yml-schema.md`: added `command` shell-metachar validation row to schema table

### Migration
- Existing JSONL sessions under `~/.claude/projects/*/*.jsonl` are auto-discovered on first scan — nothing to migrate manually.
- Remove old binaries: `rm ~/.claude/scripts/ccr*`.
- Rename `CCR_CMD` → `CCS_CMD` in your shell rc.

## [0.1.3] — 2026-03-11

### Fixed
- Use JSONL filename UUID instead of internal `sessionId` for resume/delete. Sidechain sessions whose internal id differed from filename caused "Session file not found" errors on preview and delete.
- Skip `[Request interrupted by user]` messages when generating session summary.

## [0.1.2] — 2026-03-11

### Added
- Adaptive 2-line fzf header for narrow terminals (`<80` cols → short labels, `≥80` cols → full labels).

## [0.1.1] — 2026-03-11

### Fixed
- Replaced `exec` with direct invocation so `CCR_CMD` can be a shell function (e.g., `opr`), not only an external command.

## [0.1.0] — 2026-03-11

### Added
- Initial release as `claude-code-recall` (ccr).
- fzf-powered session picker across all `~/.claude/projects/*/*.jsonl`.
- Live preview pane with conversation history.
- `Ctrl-Y` (copy resume command), `Ctrl-I` (copy session ID), `Ctrl-D` (delete session) keybindings.
- Cross-platform clipboard: `pbcopy` (macOS), `xclip` / `xsel` (X11), `wl-copy` (Wayland).
- `CCR_CMD` environment variable for custom claude wrapper commands.
- UUID validation, `$HOME`-rooted path validation, secret masking in preview, 50MB JSONL size cap.
- MIT License.
