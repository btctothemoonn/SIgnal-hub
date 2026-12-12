#!/usr/bin/env bash
# Optional Linux supervisor. Keep the required service active while Node is idle.
set -euo pipefail
exec 9>>"${SIGNAL_HUB_RUNTIME_DIR:?}/alpha-summary.timer.lock"
flock -n 9 || exit 75
reason=startup
while true; do
  # Only FD 3 returns the validated interval. Forward worker output to journald.
  delay=$("$1" --experimental-strip-types --experimental-transform-types scripts/alpha-summary-worker.mjs --once --timer "$reason" 3>&1 >&2)
  [[ $delay =~ ^[0-9]+([.][0-9]+)?$ ]] || exit 1
  reason=interval
  sleep "$delay"
done
