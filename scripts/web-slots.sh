# Functions only. Caller holds the deployment flock across build and cutover.
slot_unit() {
  case "$1" in
    3000) echo signal-hub-web ;;
    3001) echo signal-hub-web-green ;;
    *) return 1 ;;
  esac
}

web_probe() {
  local port=$1 dir=$2 unit pid
  unit=$(slot_unit "$port") || return 1
  systemctl is-active --quiet "$unit" || return 1
  pid=$(systemctl show -p MainPID --value "$unit") || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$(readlink -f "/proc/$pid/cwd")" == "$dir" ]] || return 1
  ss -Hltnp "sport = :$port" | grep -F "127.0.0.1:$port " | grep -F "pid=$pid," >/dev/null || return 1
  "$NODE_BIN" --experimental-strip-types --experimental-transform-types "$APP_DIR/scripts/probe-web.mjs" "$port" "$dir"
}

edge_probe() {
  local host headers asset dir
  host=$(cat /etc/caddy/hub-host) || return 1
  [[ "$host" =~ ^[a-zA-Z0-9.-]+$ ]] || return 1
  headers=$(curl -q -fsS --noproxy '*' --max-time 6 --resolve "$host:443:127.0.0.1" \
    -D - -o /dev/null "https://$host/login") || return 1
  grep -Eq '^HTTP/[^ ]+ 200[[:space:]]' <<<"$headers" || return 1
  grep -Eiq "^x-hub-port: $1[[:space:]]*$" <<<"$headers" || return 1
  dir="$APP_DIR-web-$1/.next/static/chunks"
  asset=$(find "$dir" -maxdepth 1 -type f -regextype posix-extended -regex '.*/[a-zA-Z0-9._~-]+[.]js' -printf '%f' -quit) || return 1
  [[ "$asset" =~ ^[a-zA-Z0-9._~-]+\.js$ ]] || return 1
  curl -q -fsS --noproxy '*' --max-time 6 --resolve "$host:443:127.0.0.1" \
    "https://$host/_next/static/chunks/$asset" | cmp -s - "$dir/$asset"
}

route_web() {
  echo "Routing Caddy to $1"
  sudo ln -sTf "hub-$1" /etc/caddy/hub-live || return 1
  sudo systemctl reload caddy || return 1
  edge_probe "$1"
}

drain_web() {
  local connections n
  for ((n=0; n<30; n++)); do
    connections=$(ss -Htn state established "sport = :$1") || return 1
    [[ -n "$connections" ]] || return 0
    sleep 1
  done
  echo "Drain deadline on $1; long-lived streams must reconnect" >&2
}

prepare_web() {
  local listeners n
  case "$(readlink /etc/caddy/hub-live)" in
    hub-3000) old_port=3000; new_port=3001 ;;
    hub-3001) old_port=3001; new_port=3000 ;;
    *) echo "Install and verify web slots first" >&2; return 1 ;;
  esac
  old_unit=$(slot_unit "$old_port")
  new_unit=$(slot_unit "$new_port")
  [[ "$(readlink -f "$APP_DIR-web-$old_port")" == "$previous_release" ]]
  systemctl is-enabled --quiet "$old_unit"
  web_probe "$old_port" "$previous_release"
  edge_probe "$old_port"
  [[ "$(systemctl show -p ActiveState --value "$new_unit")" == inactive ]]
  listeners=$(ss -Hltn "sport = :$new_port")
  [[ -z "$listeners" ]]
  # Static files stay available for both releases, including during rollback.
  local assets=/var/lib/signal-hub-static
  [[ -d "$assets/$old_port" && -d "$release/.next/static" ]]
  [[ -z "$(find "$release/.next/static" -type l -print -quit)" ]]
  rm -rf -- "$assets/$new_port"
  cp -R "$release/.next/static" "$assets/$new_port"
  chmod -R a+rX "$assets/$new_port"
  ln -sTf "$release" "$APP_DIR-web-$new_port"
  printf '%s\n%s\n%s\n' "$old_port" "$previous_release" "$release" > "$journal.tmp"
  mv -T "$journal.tmp" "$journal"
  candidate_started=1
  sudo systemctl enable --now "$new_unit"
  for ((n=0; n<15; n++)); do
    if web_probe "$new_port" "$release"; then return 0; fi
    sleep 2
  done
  echo "Candidate timeout: $new_unit; inspect journalctl -u $new_unit" >&2
  return 1
}

restore_web() {
  if (( route_changed )); then
    web_probe "$old_port" "$previous_release" || return 1
    route_web "$old_port" || return 1
    drain_web "$new_port" || return 1
  fi
  sudo systemctl disable --now "$new_unit" || return 1
}
