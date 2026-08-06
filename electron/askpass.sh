#!/bin/sh
set -eu

askpass_file="${HUSTERM_SSH_ASKPASS_FILE:-}"
[ -n "$askpass_file" ] || exit 1
[ -f "$askpass_file" ] || exit 1
cat "$askpass_file"
