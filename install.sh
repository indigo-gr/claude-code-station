#!/usr/bin/env bash
# Claude Code Station (ccs) installer — copies bin/ to ~/.claude/scripts/ and ensures PATH
set -euo pipefail

INSTALL_DIR="$HOME/.claude/scripts"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/ccs"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/ccs"
REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO_BIN="${REPO_ROOT}/bin"
WITH_DEPS=0

for arg in "$@"; do
  case "$arg" in
    --with-deps) WITH_DEPS=1 ;;
    -h|--help)
      echo "Usage: install.sh [--with-deps]"
      echo "  --with-deps   Run 'npm install' automatically if node_modules is missing."
      exit 0 ;;
  esac
done

echo "Claude Code Station (ccs) installer"
echo "===================================="
echo ""

# ── Dependency check ────────────────────────────────────────────────────────
MISSING=()
# Node >= 24.12.0: the copied .ts modules run with Node's own type stripping
# (stable from 24.12.0, no flag; tsx is no longer used).
if command -v node &>/dev/null; then
  NODE_VER=$(node -p 'process.versions.node' 2>/dev/null || echo 0.0.0)
  if [[ "$(printf '%s\n24.12.0\n' "$NODE_VER" | sort -V | head -n1)" != "24.12.0" ]]; then
    MISSING+=("node >= 24.12.0 (found v${NODE_VER})")
  fi
else
  MISSING+=("node >= 24.12.0")
fi
# fzf >= 0.61.0 required for the list's look (--style, the labels, --ghost).
if command -v fzf &>/dev/null; then
  FZF_VER=$(fzf --version 2>/dev/null | awk '{print $1}')
  if [[ -n "$FZF_VER" ]] && [[ "$(printf '%s\n0.61.0\n' "$FZF_VER" | sort -V | head -n1)" != "0.61.0" ]]; then
    MISSING+=("fzf >= 0.61.0 (found $FZF_VER; the list needs 0.61+)")
  fi
else
  MISSING+=("fzf >= 0.61.0 (brew install fzf / apt install fzf)")
fi
command -v claude &>/dev/null || MISSING+=("claude (Claude Code CLI)")

if (( ${#MISSING[@]} > 0 )); then
  echo "Missing or insufficient dependencies:"
  for dep in "${MISSING[@]}"; do echo "  - $dep"; done
  echo ""
  # Prompt to stderr explicitly — `read -p` drops the prompt on piped stdin.
  printf 'Continue anyway? (y/N): ' >&2
  read -r cont
  [[ "$cont" == "y" || "$cont" == "Y" ]] || exit 1
fi

# ── npm install (opt-in) ────────────────────────────────────────────────────
if [[ ! -d "${REPO_ROOT}/node_modules" ]]; then
  if (( WITH_DEPS )); then
    echo "Running 'npm install' ..."
    (cd "$REPO_ROOT" && npm install)
  else
    echo "Note: node_modules not found. Run 'npm install' separately, or re-run with --with-deps."
  fi
fi

# ── Copy scripts ────────────────────────────────────────────────────────────
mkdir -p "$INSTALL_DIR"
echo "Installing to ${INSTALL_DIR}/ ..."
# Drop an earlier install's record first: a half-finished install must not
# leave the previous version's number behind (see "Record what was installed").
rm -f "$INSTALL_DIR/ccs-install-info"
cp -p "$REPO_BIN/ccs" "$INSTALL_DIR/"
# ccs-lang-*.txt: the string tables (bin/ccs and the modules read them).
for f in "$REPO_BIN"/ccs-*.ts "$REPO_BIN"/ccs-*.sh "$REPO_BIN"/ccs-lang-*.txt; do
  [[ -e "$f" ]] && cp -p "$f" "$INSTALL_DIR/"
done
chmod +x "$INSTALL_DIR/ccs"
[[ -e "$INSTALL_DIR/ccs-delete.sh" ]] && chmod +x "$INSTALL_DIR/ccs-delete.sh"

# ── Record what was installed (read by ccs) ─────────────────────────────────
# The copies carry no package.json, so ccs would run as 0.0.0-dev and never
# offer an update. This file gives it the version that was copied and the
# checkout to pull from: `key=value` lines ccs reads with bash alone. ccs only
# reads it; install.sh is the only writer. Written after the copies, through a
# temporary file, so a run that stops halfway leaves no half-written record and
# the file is never older than the ccs beside it (ccs checks that).
CCS_PACKAGE='@indigo-gr/claude-code-station'
REPO_VERSION=""
read_repo_version() {
  local file="${REPO_ROOT}/package.json" json=""
  local name_re='"name"[[:space:]]*:[[:space:]]*"([^"]*)"'
  local version_re='"version"[[:space:]]*:[[:space:]]*"([0-9A-Za-z.+-]{1,32})"'
  [[ -f "$file" && -r "$file" ]] || return 0
  json=$(<"$file") || return 0
  [[ "$json" =~ $name_re ]] || return 0
  [[ "${BASH_REMATCH[1]}" == "$CCS_PACKAGE" ]] || return 0
  [[ "$json" =~ $version_re ]] || return 0
  REPO_VERSION="${BASH_REMATCH[1]}"
}
read_repo_version 2>/dev/null || true
if [[ -n "$REPO_VERSION" ]]; then
  # The checkout as a real path (ccs prints it in the upgrade command); left
  # out when it is unusable, and then ccs shows the version with no notice.
  REPO_REAL="$(cd -P "$REPO_ROOT" && pwd)"
  INFO_TMP="$(mktemp "${INSTALL_DIR}/.ccs-install-info.XXXXXX")"
  {
    echo "format=1"
    echo "version=${REPO_VERSION}"
    if [[ "$REPO_REAL" == /* && ${#REPO_REAL} -le 1024 && ! "$REPO_REAL" =~ [[:cntrl:]] ]]; then
      echo "source=${REPO_REAL}"
    fi
  } > "$INFO_TMP"
  chmod 0644 "$INFO_TMP"
  mv -f "$INFO_TMP" "$INSTALL_DIR/ccs-install-info"
  echo "Recorded version ${REPO_VERSION} (from ${REPO_REAL}) for ccs --version and the update notice."
fi

# find, not `ls | grep` (shellcheck SC2010): ls output is for humans and
# breaks on unusual filenames; -maxdepth 1 keeps it to the install dir itself.
find "$INSTALL_DIR" -maxdepth 1 -name 'ccs*' -exec basename {} \; | sort | sed 's/^/  /'

# ── Runtime dependency resolution (backlog HIGH: node_modules) ──────────────
# Node resolves better-sqlite3/yaml by walking up from the SCRIPT's directory,
# not the caller's cwd — so the installed copies under ~/.claude/scripts/
# need a node_modules within reach. Symlink the repo checkout's tree (short-
# term fix; npm-package distribution is the long-term plan, see backlog).
if [[ -d "${REPO_ROOT}/node_modules" ]]; then
  ln -sfn "${REPO_ROOT}/node_modules" "$INSTALL_DIR/node_modules"
  echo ""
  echo "Linked runtime deps: ${INSTALL_DIR}/node_modules -> ${REPO_ROOT}/node_modules"
  echo "(Keep this repo checkout in place — the installed scripts resolve better-sqlite3/yaml through it.)"
else
  echo ""
  echo "WARNING: ${REPO_ROOT}/node_modules not found — installed scripts will fail to"
  echo "         resolve better-sqlite3/yaml. Run 'npm install' in the repo (or re-run"
  echo "         with --with-deps), then run install.sh again."
fi

# ── Initialize config/cache dirs (ccs-config.ts populates template on first run) ─
mkdir -p -m 0700 "$CONFIG_DIR" "$CACHE_DIR"

# ── Legacy ccr notice ───────────────────────────────────────────────────────
if ls "$INSTALL_DIR"/ccr* &>/dev/null; then
  echo ""
  echo "# Found legacy ccr — remove with: rm ${INSTALL_DIR}/ccr*"
fi

# ── PATH check ──────────────────────────────────────────────────────────────
if echo "$PATH" | tr ':' '\n' | grep -qx "$INSTALL_DIR"; then
  echo ""
  echo "PATH already includes ${INSTALL_DIR}"
else
  echo ""
  echo "Add this to ~/.zshrc or ~/.bashrc:"
  echo "  export PATH=\"\$PATH:\$HOME/.claude/scripts\""
fi

echo ""
echo "Done! Now run 'ccs' to start (open a new terminal or source your shell config)."
echo "Optional: export CCS_CMD=\"opr claude\"   # e.g. 1Password wrapper"
