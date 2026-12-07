#!/bin/sh
# The Claude Code PreToolUse entry for Airlock. It fails closed by construction (m2-1 of the second
# review): it exits 2, Claude Code's blocking code, with a reason on stderr, unless the hook behind it
# answers exactly `airlock:allow` within DEADLINE seconds. A deny, a stall, a crash, a missing node, or
# anything else on stdout blocks. Claude Code's own `timeout` for this entry must be longer than
# DEADLINE plus the one-second kill grace, and the entry sets `"onFailure": "block"`, so that even this
# script failing blocks the call (hook/README.md).
DEADLINE="${AIRLOCK_HOOK_DEADLINE:-8}"
INNER="${AIRLOCK_HOOK_INNER:-$(dirname "$0")/airlock-hook.ts}"

block() { printf 'Airlock: %s\n' "$1" >&2; exit 2; }

command -v timeout >/dev/null 2>&1 || block "service-down: timeout(1) is missing, so the hook cannot keep its deadline; every Bash call is blocked"
command -v node >/dev/null 2>&1 || block "service-down: node is missing; every Bash call is blocked"

out=$(AIRLOCK_HOOK_GUARDED=1 timeout -k 1 "$DEADLINE" node "$INNER" 2>/dev/null)
rc=$?

if [ "$rc" -eq 0 ] && [ "$out" = "airlock:allow" ]; then exit 0; fi
if [ "$rc" -eq 0 ] && [ "$(printf '%s\n' "$out" | head -n 1)" = "airlock:block" ]; then
  reason=$(printf '%s\n' "$out" | sed -n '2,$p' | head -c 2000)
  block "${reason:-blocked, with no reason given}"
fi
if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
  block "service-down: no verdict within ${DEADLINE} s; every Bash call is blocked until Airlock answers in time"
fi
block "service-down: the hook failed (exit $rc) or answered something other than a verdict; blocked"
