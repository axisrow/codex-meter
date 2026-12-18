#!/bin/sh
# Use local IPC only for the profile served by this installation.
dir="$HOME/.codex-meter/service"
# Kept for the local launch, which needs the same input after nc has read it.
input=$(cat)
if [ -S "$dir/$1.sock" ] && [ -x /usr/bin/nc ] && IFS= read -r profile < "$dir/profile" &&
   [ "$profile" = "${CODEX_HOME:-$HOME/.codex}" ]; then
  # nc also exits with 0 when the service is too slow to answer, so only an answer counts.
  answer=$(printf '%s' "$input" | /usr/bin/nc -w 1 -U "$dir/$1.sock" 2>/dev/null) && [ -n "$answer" ] && {
    # null marks a hook the service handled without anything to say.
    [ "$answer" != "null" ] && printf '%s\n' "$answer"
    exit 0
  }
fi
printf '%s' "$input" | exec node "$PLUGIN_ROOT/hook.js" "$1"
