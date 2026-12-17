#!/bin/sh
# Use local IPC only for the profile served by this installation.
dir="$HOME/.codex-meter/service"
if [ -S "$dir/$1.sock" ] && [ -x /usr/bin/nc ] && IFS= read -r profile < "$dir/profile" &&
   [ "$profile" = "${CODEX_HOME:-$HOME/.codex}" ]; then
  /usr/bin/nc -w 1 -U "$dir/$1.sock" 2>/dev/null && exit 0
fi
exec node "$PLUGIN_ROOT/hook.js" "$1"
