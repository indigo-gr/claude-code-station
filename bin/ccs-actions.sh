#!/usr/bin/env bash
# ccs-actions.sh — the action row above the list (Settings, Language, Help)
# and its keys F1 F2 F3. bin/ccs's fzf runs it in transform actions; it prints
# the fzf actions to run (nothing = do nothing). bash 3.2.
#
#   click QUERY       a click on the header: the row's column ranges
#                     (CCS_ACT_RANGES) say which word was clicked
#   help | settings   show it in the Details pane; the same key again goes back
#   lang ja|en|next QUERY
#                     save defaults.language with `ccs config set`, then end
#                     fzf with a line bin/ccs reads to start again in it (the
#                     query kept). --lang= and CCS_LANG lock it: a short notice
#   settings-text     the Settings page (run by preview)
#
# Reads from bin/ccs: CCS_LANG_RESOLVED, CCS_ACT_LANG_SOURCE, CCS_ACT_RANGES,
# CCS_ACT_HDR_TOP, CCS_ACT_GUIDE, CCS_ACT_PREVIEW_LABEL, CCS_ACT_UPDATE, CCS_ACT_ROW_SHOWN.
# Texts that go into an fzf action hold no ASCII ( ) — a test checks the tables.
# shellcheck shell=bash
set -uo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ccs-i18n.sh
source "${SCRIPT_DIR}/ccs-i18n.sh"
cur=${CCS_LANG_RESOLVED:-en}
ccs_lang_use "$cur"
# The settings file, named once: every branch below reads or writes the same
# one, and the launcher resolves it the same way.
REPOS_YML="${XDG_CONFIG_HOME:-$HOME/.config}/ccs/repos.yml"

flash() { # flash TEXT — on the guide line after "Enter: open"; the row stays
  # The header keeps its height: a third line leaves bits of the frame behind.
  local enter
  tx enter list_guide_enter
  printf 'change-header(%s%s   %s)\n' "${CCS_ACT_HDR_TOP:-}" "$enter" "$1"
}

# The settings page's switches (defaults.update_check, defaults.action_row),
# read from repos.yml line by line like bin/ccs's config_defaults (no Node:
# the page opens at once). Only an unquoted false is false, as the TS loader
# takes them; anything else reads as the default, true.
cfg_read() {
  local f="$REPOS_YML" line in=0
  local re='^[[:space:]]+(update_check|action_row):[[:space:]]*(true|True|TRUE|false|False|FALSE)[[:space:]]*(#.*)?$'
  V_UPDATE=true V_ROW=true
  [[ -f "$f" && -r "$f" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    if [[ "$line" =~ ^[^[:space:]#-] ]]; then
      (( in )) && return 0
      [[ "$line" =~ ^defaults:[[:space:]]*(#.*)?$ ]] && in=1
      continue
    fi
    (( in )) || continue
    if [[ "$line" =~ $re ]]; then
      v=true
      case ${BASH_REMATCH[2]} in false|False|FALSE) v=false ;; esac
      if [[ ${BASH_REMATCH[1]} == update_check ]]; then V_UPDATE=$v; else V_ROW=$v; fi
    fi
  done < "$f"
}
onoff() { if [[ $1 == true ]]; then printf ON; else printf OFF; fi; }
# The line of switches, in place of the guide while the settings page is
# shown: "Updates: ON  Top row: ON" (no indent, so it fits 40 columns), and
# its column ranges in T_RANGES. Needs cfg_read first.
toggles() {
  local u uw r rw a b
  tx u list_toggle_update
  tx uw list_toggle_update_width
  [[ "$uw" =~ ^[0-9]{1,2}$ ]] || uw=${#u}
  tx r list_toggle_row
  tx rw list_toggle_row_width
  [[ "$rw" =~ ^[0-9]{1,2}$ ]] || rw=${#r}
  a="$u: $(onoff "$V_UPDATE")" b="$r: $(onoff "$V_ROW")"
  T_TEXT="$a  $b"
  local aw=$(( uw + 2 + ${#V_UPDATE} - 2 )) # ON = 2, OFF = 3 (true 4, false 5)
  local bw=$(( rw + 2 + ${#V_ROW} - 2 ))
  T_RANGES="1-${aw}:update_check $(( aw + 3 ))-$(( aw + 2 + bw )):action_row"
}
# The header line the switches are on: 2 under the action row, 1 without it.
toggles_line() { if [[ -n "${CCS_ACT_HDR_TOP:-}" ]]; then echo 2; else echo 1; fi; }
show_settings() { # the page and the switches
  local label
  tx label list_action_settings_label
  cfg_read
  toggles
  printf "preview(bash '%s/ccs-actions.sh' settings-text)+change-preview-label(%s)+change-header(%s%s)\n" \
    "$SCRIPT_DIR" "$label" "${CCS_ACT_HDR_TOP:-}" "$T_TEXT"
}
guide_back() { printf '+change-header(%s%s)' "${CCS_ACT_HDR_TOP:-}" "${CCS_ACT_GUIDE:-}"; }
# A click on the switches' line of the settings page: the switch under that
# column is flipped and saved, and the page is drawn again with the new
# value. A save that failed says so on the guide line and changes nothing
# (the same answer the language switch gives). A column on no switch does
# nothing. Needs the settings page to be the one shown.
toggle_click() { # toggle_click COLUMN
  local c=$1 r lo rest hi key v msg
  cfg_read
  toggles
  for r in $T_RANGES; do
    lo=${r%%-*} rest=${r#*-}
    hi=${rest%%:*} key=${rest#*:}
    (( c >= lo && c <= hi )) || continue
    if [[ $key == update_check ]]; then v=$V_UPDATE; else v=$V_ROW; fi
    if [[ $v == true ]]; then v=false; else v=true; fi
    # No repos.yml yet: `ccs init` writes the template first (config set
    # never creates the file — its machine answer stays config_missing).
    [[ -e "$REPOS_YML" ]] || bash "${SCRIPT_DIR}/ccs" init </dev/null >/dev/null 2>&1
    if bash "${SCRIPT_DIR}/ccs" config set "defaults.$key" "$v" </dev/null >/dev/null 2>&1; then
      show_settings
    else
      tx msg list_action_toggle_failed
      flash "$msg"
    fi
    return 0
  done
  return 0
}

case "${1:-}" in
  click)
    # Columns, not FZF_CLICK_HEADER_WORD: ccs runs fzf with a tab delimiter,
    # so the "word" is the whole row, and fzf 0.61 shifts it on a row with
    # colors. FZF_CLICK_HEADER_COLUMN is the same on 0.61 and later.
    c=${FZF_CLICK_HEADER_COLUMN:-0}
    [[ "$c" =~ ^[0-9]{1,4}$ ]] || exit 0
    # The switches' line, while the settings page is shown.
    tx S_LABEL list_action_settings_label
    if [[ "${FZF_CLICK_HEADER_LINE:-}" == "$(toggles_line)" && "${FZF_PREVIEW_LABEL:-}" == "$S_LABEL" ]]; then
      toggle_click "$c"
      exit 0
    fi
    [[ -n "${CCS_ACT_HDR_TOP:-}" && "${FZF_CLICK_HEADER_LINE:-}" == 1 ]] || exit 0
    for r in ${CCS_ACT_RANGES:-}; do
      lo=${r%%-*} rest=${r#*-}
      hi=${rest%%:*} act=${rest#*:}
      (( c >= lo && c <= hi )) || continue
      case $act in
        settings|help) exec bash "${BASH_SOURCE[0]}" "$act" ;;
        en|ja|next)    exec bash "${BASH_SOURCE[0]}" lang "$act" "${2:-}" ;;
      esac
    done
    ;;
  help|settings)
    if [[ $1 == help ]]; then
      tx label list_action_help_label
    else
      tx label list_action_settings_label
    fi
    if [[ "${FZF_PREVIEW_LABEL:-}" == "$label" ]]; then
      printf 'refresh-preview+change-preview-label(%s)%s\n' "${CCS_ACT_PREVIEW_LABEL:-}" "$(guide_back)"
    elif [[ $1 == help ]]; then
      printf "preview(bash '%s/ccs' --lang=%s --help)+change-preview-label(%s)%s\n" "$SCRIPT_DIR" "$cur" "$label" "$(guide_back)"
    else
      show_settings
    fi
    ;;
  lang)
    want=${2:-}
    if [[ $want == next ]]; then
      if [[ $cur == ja ]]; then want=en; else want=ja; fi
    fi
    case $want in ja|en) ;; *) exit 0 ;; esac
    case "${CCS_ACT_LANG_SOURCE:-}" in
      --lang=|CCS_LANG)
        tx msg list_action_lang_locked "source=${CCS_ACT_LANG_SOURCE}"
        flash "$msg"
        exit 0
        ;;
    esac
    [[ $want != "$cur" ]] || exit 0
    # No repos.yml yet: `ccs init` writes the template first (config set
    # never creates the file — its machine answer stays config_missing).
    if [[ ! -e "$REPOS_YML" ]]; then
      bash "${SCRIPT_DIR}/ccs" init </dev/null >/dev/null 2>&1
    fi
    if bash "${SCRIPT_DIR}/ccs" config set defaults.language "$want" </dev/null >/dev/null 2>&1; then
      # {q} is quoted by fzf; the leading \037 (US) marks the line as ours.
      printf "become(printf '\\\\037ccs-restart\\\\t%%s' {q})\n"
    else
      tx msg list_action_lang_failed
      flash "$msg"
    fi
    ;;
  bg-load)
    # fzf's load event while a scan runs behind the list (bin/ccs BG_BINDS).
    # The first time: reload once through bg-list. After that: a failed
    # scan shows in the list label (the list stays the cached one).
    if [[ -z "${CCS_ACT_BG_MARK:-}" || -z "${CCS_ACT_BG_RC:-}" ]]; then exit 0; fi
    if [[ ! -e "$CCS_ACT_BG_MARK" ]]; then
      : > "$CCS_ACT_BG_MARK"
      printf "reload-sync(bash '%s/ccs-actions.sh' bg-list)\n" "$SCRIPT_DIR"
    elif [[ -s "$CCS_ACT_BG_RC" && "$(cat "$CCS_ACT_BG_RC")" != 0 ]]; then
      printf 'change-list-label(%s)\n' "${CCS_ACT_BG_FAILED_LABEL:-}"
    fi
    ;;
  bg-list)
    # Wait for the scan's result file (at most 2 minutes), then the list.
    n=0
    while [[ ! -s "${CCS_ACT_BG_RC:-}" ]] && (( n < 1200 )); do
      sleep 0.1
      n=$(( n + 1 ))
    done
    # shellcheck disable=SC2086 # the list's own flags, plain words
    exec bash "${SCRIPT_DIR}/ccs-tsx.sh" "${CCS_ACT_LIST_MOD:-${SCRIPT_DIR}/ccs-list.ts}" ${CCS_ACT_LIST_ARGS:-}
    ;;
  settings-text)
    file="$REPOS_YML"
    [[ "$file" == "$HOME"/* ]] && file="~${file#"$HOME"}"
    tx title list_settings_title
    tx k_lang list_settings_language
    tx k_update list_settings_update
    tx k_row list_settings_action_row
    tx k_file list_settings_file
    tx src list_settings_source "source=${CCS_ACT_LANG_SOURCE:-locale}"
    tx hint list_settings_hint
    tx next list_settings_next_start
    tx by_env list_settings_off_by_env
    cfg_read
    u_note="" r_note=""
    [[ "$(onoff "$V_UPDATE")" == "${CCS_ACT_UPDATE:-ON}" ]] || u_note="  ($next)"
    [[ "$(onoff "$V_ROW")" == "${CCS_ACT_ROW_SHOWN:-ON}" ]] || r_note="  ($next)"
    [[ -n "${CCS_NO_UPDATE_CHECK:-}" ]] && u_note="  — $by_env"
    printf '\n  %s\n\n' "$title"
    printf '  %s\n    %s  %s\n' "$k_lang" "$cur" "$src"
    printf '  %s\n    %s%s\n' "$k_update" "$(onoff "$V_UPDATE")" "$u_note"
    printf '  %s\n    %s%s\n' "$k_row" "$(onoff "$V_ROW")" "$r_note"
    printf '  %s\n    %s\n\n' "$k_file" "$file"
    printf '%s\n' "$hint" | sed 's/^/  /'
    ;;
esac
exit 0
