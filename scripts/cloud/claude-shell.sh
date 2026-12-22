# Source only in an interactive zsh or bash. Keep the existing claude alias
# arguments; subprocesses, pipes and CLI management stay on the original binary.
case $- in *i*) ;; *) return 0 ;; esac

__her_claude() {
  local arg
  if [[ -t 0 && -t 1 && -x "$HOME/.local/bin/her-claude" &&
        ${HER_CLAUDE_CHANNELS:-1} != 0 && -z ${CLAUDECODE:-} &&
        -z ${SESSION_SHARE:-} && -z ${CLAUDE_CONFIG_DIR:-} ]] && command -v node >/dev/null; then
    for arg in "$@"; do
      case "$arg" in
        -p|-v|-h|--*)
          case "$arg" in
            --resume|--resume=*|--continue|--fork-session|--name|--model|--effort|--permission-mode|--dangerously-skip-permissions|--worktree) continue ;;
          esac
          command claude "$@"; return $? ;;
        accept-program|agents|attach|auth|auto-mode|doctor|gateway|import|install|logs|mcp|plugin|plugins|purge|respawn|rm|setup-token|stop|kill|ultrareview|update|upgrade|help)
          command claude "$@"; return $? ;;
      esac
    done
    "$HOME/.local/bin/her-claude" --shell "$@"
  else
    command claude "$@"
  fi
}
# Preserve the user's existing flags without enabling them for any other entry.
case "$(alias claude 2>/dev/null)" in
  "") alias claude='__her_claude' ;;
  "claude='claude --dangerously-skip-permissions'"|"alias claude='claude --dangerously-skip-permissions'")
    alias claude='__her_claude --dangerously-skip-permissions' ;;
esac
