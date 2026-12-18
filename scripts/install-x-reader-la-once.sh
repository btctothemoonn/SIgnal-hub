#!/bin/bash
# Run only from the independently verified root staging tree, under env -i.
set -euo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[[ $EUID == 0 && $# == 0 ]]
stage=/root/x-reader-la-release
bundle=/usr/local/libexec/x-reader-la
[[ ! -L $stage && -d $stage && -O $stage ]]
cd "$stage"

# ACL group masks are reflected in mode bits. Reject extended/default ACLs too.
trusted() {
  local bad
  bad=$(find "$@" \( ! -user root -o -perm /022 -o \( ! -type f ! -type d \) \) -print -quit)
  [[ -z $bad ]]
  bad=$(getfacl -R -s -p "$@")
  [[ -z $bad ]]
}
manifest() {
  find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum
}

for parent in / /root /usr /usr/local /usr/bin /usr/bin/python3.12 /etc; do
  [[ -O $parent && ! -L $parent ]]
  bad=$(find "$parent" -maxdepth 0 -perm /022 -print)
  [[ -z $bad ]]
done
trusted .
manifest | cmp -s - SHA256SUMS
if [[ ! -e /usr/local/libexec ]]; then mkdir /usr/local/libexec; fi
[[ -d /usr/local/libexec && ! -L /usr/local/libexec && -O /usr/local/libexec ]]
bad=$(find /usr/local/libexec -maxdepth 0 -perm /022 -print)
[[ -z $bad ]]
if [[ ! -e /etc/x-reader-la ]]; then mkdir -m 0700 /etc/x-reader-la; fi
[[ ! -L /etc/x-reader-la && -d /etc/x-reader-la && -O /etc/x-reader-la ]]
[[ $(stat -c %a /etc/x-reader-la) == 700 ]]
[[ ! -e /etc/x-reader-la/pm80.used && ! -L /etc/x-reader-la/pm80.used ]]

# Build in place (venv paths are absolute), inaccessible until validation succeeds.
mkdir -m 0700 "$bundle"
mkdir -p "$bundle/scripts" "$bundle/src/lib"
install -m 0555 node "$bundle/node"
[[ $("$bundle/node" --version) == v24.22.3 ]]
install -m 0555 scripts/x-reader-la-once.py "$bundle/once"
install -m 0444 scripts/x-owned-reader-bridge{,-core}.py scripts/x-reader-la-once.mjs "$bundle/scripts/"
install -m 0444 src/lib/x-owned-reader-{config,protocol,reasons}.ts "$bundle/src/lib/"
/usr/bin/python3.12 -I -m venv --copies "$bundle/venv"
if [[ -L $bundle/venv/lib64 ]]; then unlink "$bundle/venv/lib64"; fi
python=$bundle/venv/bin/python3.12
"$python" -I -B -m pip --isolated --disable-pip-version-check install --no-cache-dir \
  --no-index --only-binary=:all: --find-links="$stage/wheels" --no-compile \
  -r scripts/requirements-x-owned-reader.txt >/dev/null
"$python" -I -B -m pip --isolated --disable-pip-version-check check >/dev/null
cd "$bundle"
TWS_TELEMETRY=0 "$python" -I -B -c 'import twscrape, httpx, importlib.metadata as m; assert m.version("twscrape") == "0.20.1"'
./node --input-type=module -e 'import "./src/lib/x-owned-reader-protocol.ts"'
trusted .
chmod -R a+rX,go-w scripts src venv
manifest > SHA256SUMS
chmod 0444 SHA256SUMS
trusted .
sha256sum --check --strict --status SHA256SUMS
chmod 0755 .
sha256sum SHA256SUMS
