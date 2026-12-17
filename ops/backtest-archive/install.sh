#!/bin/sh
set -eu
cd "$(dirname "$0")"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
umask 077
app="$HOME/.local/lib/signal-hub-archive"
units="$HOME/.config/systemd/user"
mkdir -p "$app" "$units" "$HOME/signal-hub-archive"
install -m 600 archive.py export.py check.py "$app/"
printf '%s\n' 'ARGS=' > "$app/daily.conf"
printf '%s\n' 'ARGS=--short' > "$app/short.conf"
install -m 600 signal-hub-archive@.service signal-hub-archive@*.timer signal-hub-archive-health.service signal-hub-archive-health.timer "$units/"
systemctl --user daemon-reload
systemctl --user enable --now signal-hub-archive@daily.timer signal-hub-archive@short.timer signal-hub-archive-health.timer
systemctl --user start --no-block signal-hub-archive@daily.service
