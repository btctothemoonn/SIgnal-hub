#!/usr/bin/env bash
set -euo pipefail
set -E

APP_DIR="${SIGNAL_HUB_APP_DIR:-/home/ubuntu/signal-hub}"
BRANCH="${SIGNAL_HUB_BRANCH:-main}"
NODE_BIN="${SIGNAL_HUB_NODE_BIN:-/usr/bin/node}"
PNPM_BIN="${SIGNAL_HUB_PNPM_BIN:-/usr/bin/pnpm}"
RELEASES_DIR="${SIGNAL_HUB_RELEASES_DIR:-${APP_DIR}-releases}"
CURRENT_LINK="${SIGNAL_HUB_CURRENT_LINK:-${APP_DIR}-current}"

cd "$APP_DIR"
if [[ "${SIGNAL_HUB_DEPLOY_LOCK_HELD:-0}" != "1" ]]; then
  exec 9>"$APP_DIR/.signal-hub-deploy.lock"
  flock -n 9 || { echo "Another deployment is in progress" >&2; exit 75; }
fi
"$NODE_BIN" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 5)) { throw new Error("Signal Hub requires Node.js >=22.5.0 for node:sqlite"); } require("node:sqlite");'
if [[ "${SIGNAL_HUB_DEPLOY_REEXEC:-0}" != "1" ]]; then
  previous_commit="$(git rev-parse HEAD)"
  git pull --ff-only origin "$BRANCH"
  exec env SIGNAL_HUB_DEPLOY_REEXEC=1 SIGNAL_HUB_PREVIOUS_COMMIT="$previous_commit" SIGNAL_HUB_DEPLOY_LOCK_HELD=1 bash "$APP_DIR/scripts/deploy-vps.sh"
fi

[[ ! -e "$CURRENT_LINK" || -L "$CURRENT_LINK" ]] || { echo "Current release path must be a symlink" >&2; exit 1; }
mkdir -p "$RELEASES_DIR" "$APP_DIR/.signal-hub"

link_env() {
  local target="$1"
  for env_file in .env .env.local .env.production .env.production.local; do
    if [[ -f "$APP_DIR/$env_file" ]]; then ln -s "$APP_DIR/$env_file" "$target/$env_file"; fi
  done
}

previous_release="$(readlink -f "$CURRENT_LINK" 2>/dev/null || true)"
if [[ ! -L "$CURRENT_LINK" ]]; then
  previous_release=""
  if [[ -d "$APP_DIR/.next" && -d "$APP_DIR/node_modules" ]]; then
    previous_release="$(mktemp -d "$RELEASES_DIR/legacy-XXXXXXXX")"
    git archive "${SIGNAL_HUB_PREVIOUS_COMMIT:-HEAD}" | tar -x -C "$previous_release"
    cp -a "$APP_DIR/.next" "$APP_DIR/node_modules" "$previous_release/"
    ln -s "$APP_DIR/.signal-hub" "$previous_release/.signal-hub"
    link_env "$previous_release"
  fi
fi

release="$(mktemp -d "$RELEASES_DIR/$(git rev-parse --short HEAD)-XXXXXXXX")"
git archive HEAD | tar -x -C "$release"
git rev-parse HEAD > "$release/.release-commit"
link_env "$release"
cd "$release"
CI=true "$PNPM_BIN" install --frozen-lockfile --ignore-scripts
SIGNAL_HUB_RUNTIME_DIR="$release/.build-runtime" "$NODE_BIN" scripts/run-tests.mjs
"$NODE_BIN" node_modules/eslint/bin/eslint.js .
SIGNAL_HUB_RUNTIME_DIR="$release/.build-runtime" "$NODE_BIN" node_modules/next/dist/bin/next build
# Turbopack cannot trace a data symlink outside the release while building.
if [[ -d "$release/.signal-hub" ]]; then
  mv "$release/.signal-hub" "$release/.build-runtime-default"
fi
ln -s "$APP_DIR/.signal-hub" "$release/.signal-hub"

services=(
  signal-hub-web signal-hub-stocks-cache signal-hub-alpha-summary
  signal-hub-daily-brief signal-hub-telegram
  signal-hub-monitor985 signal-hub-tiger-holdings signal-hub-holding-monitor
  signal-hub-market-volatility-rest signal-hub-market-volatility-ws
  signal-hub-market-squeeze signal-hub-market-opportunity signal-hub-watchdog
)
scripts=(
  "" stocks-cache-worker.mjs alpha-summary-worker.mjs daily-brief-worker.mjs
  telegram-pipeline-worker.mjs monitor985-worker.mjs
  tiger-holdings-worker.mjs holding-monitor-worker.mjs market-volatility-rest-worker.mjs
  market-volatility-ws-worker.mjs market-squeeze-worker.mjs market-opportunity-worker.mjs ops-watchdog-worker.mjs
)

push_enabled=0
if "$NODE_BIN" --env-file-if-exists="$APP_DIR/.env.local" -e 'process.exit(process.env.WEB_PUSH_ENABLED === "true" ? 0 : 1)'; then
  push_enabled=1
  services+=(signal-hub-web-push)
  scripts+=(web-push-worker.mjs)
fi

wss_enabled=0
wss_was_active=0
wss_was_enabled=0
if "$NODE_BIN" --env-file-if-exists="$APP_DIR/.env.local" -e 'process.exit(["1","true","yes","on"].includes((process.env.X_6551_WS_ENABLED||"").trim().toLowerCase()) ? 0 : 1)'; then
  wss_enabled=1
  services+=(signal-hub-x-pipeline)
  scripts+=(x-pipeline-worker.mjs)
  if systemctl is-active --quiet signal-hub-x-pipeline; then wss_was_active=1; fi
  if systemctl is-enabled --quiet signal-hub-x-pipeline; then wss_was_enabled=1; fi
fi

owned_reader_enabled=0
if "$NODE_BIN" --env-file-if-exists="$APP_DIR/.env.local" -e 'process.exit(["1", "true", "yes", "on"].includes((process.env.X_OWNED_READER_ENABLED || "").trim().toLowerCase()) ? 0 : 1)'; then
  owned_reader_enabled=1
  services+=(signal-hub-x-owned-reader)
  scripts+=(x-owned-reader-worker.mjs)
  "$NODE_BIN" --experimental-strip-types --experimental-transform-types scripts/x-owned-reader-worker.mjs --doctor
fi

# The independently configured news worker uses its own credential file and unit.
# Restart it with the release when running, without managing its configuration.
managed_services=("${services[@]}")
if systemctl is-active --quiet signal-hub-eqn-news; then
  services+=(signal-hub-eqn-news)
  scripts+=(eqn-news-worker.mjs)
fi

activate() {
  local target="$1"
  local pending_link="${CURRENT_LINK}.pending-$$"
  ln -s "$target" "$pending_link"
  mv -Tf "$pending_link" "$CURRENT_LINK"
}

retired_services=()
retired_enabled=()
retired_active=()
retirement_started=0
for service in signal-hub-douyin signal-hub-wecom-receiver signal-hub-x-hybrid; do
  if ! systemctl cat "$service" >/dev/null 2>&1; then continue; fi
  retired_services+=("$service")
  if [[ "$(systemctl is-enabled "$service" 2>/dev/null || true)" == "enabled" ]]; then
    retired_enabled+=("$service")
  fi
  if systemctl is-active --quiet "$service"; then
    retired_active+=("$service")
  fi
done

rollback() {
  local result="${1:-$?}"
  trap - ERR
  if [[ -n "$previous_release" ]]; then
    echo "Deployment failed; restoring $previous_release" >&2
    local -a rollback_services=(signal-hub-web)
    local index service
    for index in "${!services[@]}"; do
      service="${services[$index]}"
      if [[ "$service" == "signal-hub-web" ]]; then continue; fi
      if [[ "$service" == "signal-hub-x-pipeline" ]]; then
        if [[ "$wss_was_enabled" == 0 ]]; then sudo systemctl disable "$service" || true; fi
        if [[ "$wss_was_active" == 0 ]]; then
          sudo systemctl stop "$service" || true
          continue
        fi
      fi
      if [[ -f "$previous_release/scripts/${scripts[$index]}" ]]; then
        rollback_services+=("$service")
      elif [[ "$service" == "signal-hub-eqn-news" ]]; then
        sudo systemctl stop "$service" || true
      else
        sudo systemctl disable --now "$service" || true
      fi
    done
    if [[ ! -f "$previous_release/scripts/web-push-worker.mjs" ]]; then
      sudo systemctl disable --now signal-hub-web-push || true
    fi
    activate "$previous_release"
    sudo systemctl daemon-reload
    sudo systemctl restart "${rollback_services[@]}" || true
    if [[ "$retirement_started" == "1" ]]; then
      if (( ${#retired_enabled[@]} )); then sudo systemctl enable "${retired_enabled[@]}" || true; fi
      if (( ${#retired_active[@]} )); then sudo systemctl start "${retired_active[@]}" || true; fi
    fi
  fi
  exit "$result"
}
trap rollback ERR
trap 'rollback 143' TERM INT

# A final drop-in preserves existing environment, resource and security settings.
for index in "${!services[@]}"; do
  service="${services[$index]}"
  if [[ "$service" == "signal-hub-eqn-news" ]]; then continue; fi
  if ! systemctl cat "$service" >/dev/null 2>&1; then
    sudo tee "/etc/systemd/system/$service.service" >/dev/null <<EOF
[Unit]
Description=Signal Hub $service
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=ubuntu
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
  fi
  sudo mkdir -p "/etc/systemd/system/$service.service.d"
  if [[ "$service" == "signal-hub-web" ]]; then
    command="$NODE_BIN node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3000"
  else
    command="$NODE_BIN --experimental-strip-types --experimental-transform-types scripts/${scripts[$index]}"
  fi
  sudo tee "/etc/systemd/system/$service.service.d/zz-release.conf" >/dev/null <<EOF
[Service]
WorkingDirectory=$CURRENT_LINK
Environment=NODE_ENV=production
Environment=SIGNAL_HUB_RUNTIME_DIR=$APP_DIR/.signal-hub
Environment=SIGNAL_HUB_APP_DIR=$APP_DIR
Environment=SIGNAL_HUB_CURRENT_LINK=$CURRENT_LINK
EnvironmentFile=-$APP_DIR/.env.local
ExecStart=
ExecStart=$command
EOF
  if [[ "$service" == "signal-hub-watchdog" ]]; then
    sudo tee "/etc/systemd/system/$service.service.d/resources.conf" >/dev/null <<EOF
[Service]
MemoryMax=192M
CPUQuota=25%
EOF
  fi
  if [[ "$service" == "signal-hub-x-owned-reader" ]]; then
    owned_private_dir="$("$NODE_BIN" --env-file-if-exists="$APP_DIR/.env.local" -e 'const p=require("node:path"); process.stdout.write(p.dirname(process.env.X_OWNED_READER_SESSION_DB || "/home/ubuntu/signal-hub-owned-reader-pilot/accounts.db"));')"
    sudo tee "/etc/systemd/system/$service.service.d/resources.conf" >/dev/null <<EOF
[Service]
MemoryMax=256M
CPUQuota=30%
TasksMax=64
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$APP_DIR/.signal-hub $owned_private_dir
Restart=on-failure
RestartSec=15
EOF
  fi
done

deployment_activated_at="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
activate "$release"
sudo systemctl daemon-reload
if [[ "$wss_enabled" == "0" ]] && systemctl cat signal-hub-x-pipeline >/dev/null 2>&1; then
  sudo systemctl disable --now signal-hub-x-pipeline
fi
sudo systemctl enable "${managed_services[@]}" >/dev/null
sudo systemctl restart "${services[@]}"
if [[ "$push_enabled" == "0" ]] && systemctl cat signal-hub-web-push >/dev/null 2>&1; then
  sudo systemctl disable --now signal-hub-web-push
fi
if [[ "$owned_reader_enabled" == "0" ]] && systemctl cat signal-hub-x-owned-reader >/dev/null 2>&1; then
  sudo systemctl disable --now signal-hub-x-owned-reader
fi
SIGNAL_HUB_DEPLOY_ACTIVATED_AT="$deployment_activated_at" "$NODE_BIN" --experimental-strip-types --experimental-transform-types scripts/check-deployment.mjs
wait_for_services() {
  local attempt service stable=0
  local -a pending
  # Allow systemd restart recovery, but require consecutive healthy observations.
  for ((attempt = 1; attempt <= 30; attempt++)); do
    pending=()
    for service in "${services[@]}"; do
      if ! systemctl is-active --quiet "$service"; then pending+=("$service"); fi
    done
    if (( ${#pending[@]} == 0 )); then
      stable=$((stable + 1))
      if (( stable >= 3 )); then return 0; fi
    else
      stable=0
      echo "Waiting for services ($attempt/30): ${pending[*]}" >&2
    fi
    if (( attempt < 30 )); then sleep 2; fi
  done
  echo "Services did not stabilize; deployment will roll back: ${pending[*]}" >&2
  return 1
}
wait_for_services
retirement_started=1
for service in "${retired_services[@]}"; do
  sudo systemctl disable --now "$service"
done
trap - ERR
trap - TERM INT

# Keep the active release plus the newest older ones for rollback; never fail a live deploy over cleanup.
keep_releases="${SIGNAL_HUB_KEEP_RELEASES:-3}"
if [[ "$keep_releases" =~ ^[1-9][0-9]*$ ]]; then
  kept=0
  while IFS= read -r candidate; do
    [[ -n "$candidate" && -d "$candidate" && ! -L "$candidate" ]] || continue
    if [[ "$candidate" == "$release" || "$candidate" == "$previous_release" ]]; then
      kept=$((kept + 1))
      continue
    fi
    if (( kept < keep_releases )); then
      kept=$((kept + 1))
      continue
    fi
    rm -rf -- "$candidate" || echo "Could not remove old release $candidate" >&2
  done < <(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
fi

echo "Active release: $release"
echo "Previous release: ${previous_release:-none}"
