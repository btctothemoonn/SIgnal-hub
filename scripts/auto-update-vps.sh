#!/usr/bin/env bash
set -euo pipefail
umask 077

APP_DIR="${SIGNAL_HUB_APP_DIR:-/home/ubuntu/signal-hub}"
CURRENT_LINK="${SIGNAL_HUB_CURRENT_LINK:-${APP_DIR}-current}"
ATTEMPT="$APP_DIR/.signal-hub-auto-update-attempt"
cd "$APP_DIR"
exec 8>"$APP_DIR/.signal-hub-auto-update.lock"
# Never inspect the journal or active release while another deployment owns fd 9.
# Only contention is a successful skip. Preserve I/O and flock errors.
lock_or_skip() {
  local status
  flock -n -E 75 "$1" || {
    status=$?
    if (( status == 75 )); then echo "$2; skipped"; exit 0; fi
    echo "Cannot acquire update lock (status $status)" >&2
    exit "$status"
  }
}
lock_or_skip 8 "Auto update already running"
exec 9>"$APP_DIR/.signal-hub-deploy.lock"
lock_or_skip 9 "Manual deployment in progress"
export GIT_TERMINAL_PROMPT=0
[[ ! -e "$APP_DIR/.signal-hub/web-transition" ]] || { echo "Interrupted web transition; see docs/web-cutover.md" >&2; exit 1; }

remote="$(timeout 45 git ls-remote --exit-code origin refs/heads/main)"
read -r latest ref <<< "$remote"
[[ "$latest" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ && "$ref" == "refs/heads/main" ]] || { echo "Invalid main revision" >&2; exit 1; }

if [[ -f "$CURRENT_LINK/.release-commit" ]]; then
  active="$(<"$CURRENT_LINK/.release-commit")"
else
  # Older releases encode their revision in the release directory name.
  release="$(basename "$(readlink -f "$CURRENT_LINK")")"
  prefix="${release%%-*}"
  [[ "$prefix" =~ ^[a-f0-9]{7,40}$ ]] || { echo "Cannot identify active release" >&2; exit 1; }
  active="$(git rev-parse --verify "$prefix^{commit}")"
fi
[[ "$active" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]] || { echo "Invalid active revision" >&2; exit 1; }
if [[ "$latest" == "$active" ]]; then
  echo "Up to date: $latest (no build)"
  exit 0
fi
# A manually published VPS release may include private commits newer than main.
# Compare histories before marking an attempt or invoking the deployment script.
if ! git cat-file -e "$latest^{commit}" 2>/dev/null; then
  timeout 45 git fetch --no-tags origin refs/heads/main
fi
if ! git cat-file -e "$latest^{commit}" 2>/dev/null; then
  echo "Latest GitHub commit unavailable: $latest; skipped" >&2
  exit 1
fi
if ! git cat-file -e "$active^{commit}" 2>/dev/null; then
  echo "Active release commit unavailable: $active; skipped" >&2
  exit 1
fi
if git merge-base --is-ancestor "$latest" "$active"; then
  echo "VPS release ahead of GitHub: $active includes $latest (no build)"
  exit 0
fi
if ! git merge-base --is-ancestor "$active" "$latest"; then
  echo "VPS release and GitHub main have diverged: $active / $latest; skipped" >&2
  exit 1
fi
if [[ -f "$ATTEMPT" && "$(<"$ATTEMPT")" == "$latest" ]]; then
  echo "Previously failed or interrupted revision $latest; waiting for a new commit"
  exit 0
fi
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Tracked local changes present; skipped" >&2
  exit 1
fi
available_kib="$(df -Pk "$APP_DIR" | awk 'NR == 2 {print $4}')"
if [[ ! "$available_kib" =~ ^[0-9]+$ ]] || (( available_kib < 8388608 )); then
  echo "Less than 8 GiB free; skipped without deleting releases" >&2
  exit 1
fi

printf '%s\n' "$latest" > "$ATTEMPT.pending"
mv -f "$ATTEMPT.pending" "$ATTEMPT"
echo "Deploying main: $active -> $latest"
if timeout --kill-after=120s 45m env SIGNAL_HUB_DEPLOY_LOCK_HELD=1 SIGNAL_HUB_BRANCH=main bash "$APP_DIR/scripts/deploy-vps.sh"; then
  rm -f "$ATTEMPT"
  echo "Automatic deployment completed"
else
  result=$?
  if [[ "$result" == "75" ]]; then
    rm -f "$ATTEMPT"
    echo "Manual deployment in progress; retry on the next check"
    exit 0
  fi
  echo "Deployment failed ($result); same revision will not be rebuilt automatically" >&2
  exit "$result"
fi
