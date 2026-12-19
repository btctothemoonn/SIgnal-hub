import assert from "node:assert/strict";
import { readlinkSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";

if (process.platform !== "linux") {
  console.log("skip - release integration runs on Linux with systemd commands replaced by local test doubles");
  process.exit(0);
}
const source = readFileSync(new URL("./deploy-vps.sh", import.meta.url), "utf8");
const slots = readFileSync(new URL("./web-slots.sh", import.meta.url), "utf8");
const retired = ["signal-hub-douyin", "signal-hub-wecom-receiver", "signal-hub-x-hybrid"];
for (const [failure, pushEnabled, oldPush, wssEnabled = "0"] of [["none", "1", false, "1"], ["none", "0", false], ["build", "1", false], ["readiness", "1", false, "1"], ["readiness", "1", true], ["transient-service", "1", false], ["failed-service", "1", false], ["retirement", "1", false],
  ...["rollback-link","rollback-reload","slot-failed","edge-status","edge-timeout","timeout", "post-drain", "chunk", "busy", "wrong-version", "reload", "edge", "signal", "locked", "reverse", "recovery", "pending"].map(name => [name, "0", false])]) {
  const root = mkdtempSync(join(tmpdir(), "signal-release-test-"));
  try {
    const app = join(root, "app");
    const bin = join(root, "bin");
    const old = join(root, "old");
    const current = join(root, "current");
    for (const dir of [join(app, "scripts"), join(app, ".signal-hub"), bin, old]) mkdirSync(dir, { recursive: true });
    const blue = failure === "reverse" ? "3001" : "3000";
    const green = blue === "3000" ? "3001" : "3000";
    const live = join(root, "hub-live");
    symlinkSync("hub-" + blue, live);
    symlinkSync(old, app + "-web-" + blue);
    mkdirSync(join(root, "11"));
    symlinkSync(old, join(root, "11/cwd"), "dir");
    writeFileSync(join(root, "hub-host"), "localhost");
    mkdirSync(join(root, blue));
    mkdirSync(join(old, ".next/static/chunks"), { recursive: true });
    writeFileSync(join(old, ".next/static/chunks/old.js"), "old");
    writeFileSync(join(app, "scripts/web-slots.sh"), slots
      .replaceAll("/etc/caddy", root).replaceAll("/var/lib/signal-hub-static", root).replaceAll("/proc/", root + "/"));
    writeFileSync(join(app, "scripts/deploy-vps.sh"), source);
    if (failure === "pending") writeFileSync(join(app, ".signal-hub/web-transition"), "interrupted");
    writeFileSync(join(app, "scripts/ops-watchdog-worker.mjs"), "// fixture watchdog");
    writeFileSync(join(app, "scripts/web-push-worker.mjs"), "// fixture worker");
    mkdirSync(join(old, "scripts"));
    writeFileSync(join(old, "scripts/stocks-cache-worker.mjs"), "// old worker");
    writeFileSync(join(old, "scripts/x-pipeline-worker.mjs"), "// historical worker exists but is inactive");
    if (oldPush) writeFileSync(join(old, "scripts/web-push-worker.mjs"), "// older worker");
    writeFileSync(join(app, ".signal-hub/marker"), "preserve runtime");
    const releases = join(root, "releases");
    const stale = ["stale-0001", "stale-0002", "stale-0003", "stale-0004"];
    stale.forEach((name, index) => {
      mkdirSync(join(releases, name), { recursive: true });
      const at = new Date(Date.UTC(2026, 0, 1 + index));
      utimesSync(join(releases, name), at, at);
    });
    symlinkSync(old, current);
    const run = (command, args) => {
      const result = spawnSync(command, args, { cwd: app, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    run("git", ["init", "-q"]);
    run("git", ["add", "scripts"]);
    run("git", ["-c", "user.name=Release Test", "-c", "user.email=release@test.invalid", "commit", "-qm", "fixture"]);
    const executable = (name, body) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -e\n${body}\n`, { mode: 0o755 });
    executable("mv", `if [[ "$TEST_FAILURE" == rollback-link && "$3" == "$SIGNAL_HUB_CURRENT_LINK" && "$(readlink "$2")" == "$TEST_OLD_RELEASE" ]]; then exit 12; fi
exec /usr/bin/mv "$@"`);
    executable("pnpm", "exit 0");
    executable("sleep", "exit 0");
    executable("ss", `case "$1" in
  -Hltnp) port=\${2##*:}; pid=11; [[ "$port" == "${blue}" ]] || pid=22; echo "127.0.0.1:$port pid=$pid," ;;
  -Hltn) if [[ "$TEST_FAILURE" == busy ]]; then echo "occupied"; fi ;;
  -Htn) echo drain >> "$TEST_SERVICES_LOG" ;;
esac`);
    executable("curl", `port=$(readlink "${live}"); port=\${port#hub-}
if [[ "$TEST_FAILURE" == edge-status ]]; then echo 'HTTP/2 502 PRIVATE'; exit 0; fi
if [[ "$TEST_FAILURE" == edge-timeout ]]; then echo PRIVATE >&2; exit 28; fi
if [[ "$TEST_FAILURE" == edge && "$port" == "${green}" ]]; then exit 1; fi
if [[ "$*" == *old.js ]]; then printf old; exit 0; fi
if [[ "$*" == *new.js ]]; then [[ "$TEST_FAILURE" != chunk ]] || exit 1; printf new; exit 0; fi
printf 'HTTP/2 200 \r\nX-Hub-Port: %s\r\n' "$port"`);
    executable("systemctl", `printf "%s\\n" "$*" >> "$TEST_SERVICES_LOG"
case "$1" in
  show)
    if [[ "$3" == ActiveState && "$TEST_FAILURE" == slot-failed ]]; then echo failed
    elif [[ "$3" == ActiveState ]]; then echo inactive
    elif [[ "$5" == "$TEST_OLD_UNIT" ]]; then echo 11
    else echo 22; fi ;;
  daemon-reload)
    if [[ "$TEST_FAILURE" == rollback-reload && "$(grep -cx daemon-reload "$TEST_SERVICES_LOG")" == 2 ]]; then exit 12; fi ;;
  reload)
    if [[ "$TEST_FAILURE" == signal && "$(readlink "${live}")" == hub-${green} ]]; then kill -TERM "$PPID"; fi
    if [[ "$TEST_FAILURE" == reload && "$(readlink "${live}")" == hub-${green} ]] || [[ "$TEST_FAILURE" == recovery ]]; then exit 1; fi ;;
  is-enabled)
    if [[ "$2" == "--quiet" ]]; then shift; fi
    if [[ -f "$TEST_ENABLED_DIR/$2" && "$(cat "$TEST_ENABLED_DIR/$2")" == 1 ]]; then echo enabled; else echo disabled; exit 1; fi ;;
  enable) if [[ "$2" == --now ]]; then
    mkdir -p "${root}/22"
    ln -s "${app}-web-${green}" "${root}/22/cwd"
    shift
  fi
  for service in "\${@:2}"; do printf 1 > "$TEST_ENABLED_DIR/$service"; done ;;
  disable)
    for service in "\${@:2}"; do [[ "$service" == '--now' ]] || printf 0 > "$TEST_ENABLED_DIR/$service"; done
    if [[ "$TEST_FAILURE" == "retirement" && "$3" == "signal-hub-wecom-receiver" ]]; then exit 10; fi ;;
esac
if [[ "$1" == "is-active" && "$3" == "signal-hub-x-pipeline" ]]; then
  if ! grep -q '^restart .*signal-hub-x-pipeline' "$TEST_SERVICES_LOG"; then exit 3; fi
fi
if [[ "$1" == "is-active" && ( "$3" == "signal-hub-wecom-receiver" || "$3" == "signal-hub-x-hybrid" ) ]]; then exit 3; fi
if [[ "$1" == "is-active" && "$3" == "signal-hub-monitor985" ]]; then
  if [[ "$TEST_FAILURE" == "failed-service" ]]; then exit 3; fi
  if [[ "$TEST_FAILURE" == "transient-service" && ! -f "$TEST_SERVICES_LOG.recovered" ]]; then
    touch "$TEST_SERVICES_LOG.recovered"
    exit 3
  fi
fi`);
    executable("sudo", 'if [[ "$1" == "tee" ]]; then cat >> "$TEST_UNITS_LOG"; elif [[ "$1" == "systemctl" ]]; then shift; exec systemctl "$@"; elif [[ "$1" == ln ]]; then exec "$@"; fi');
    executable("node", `
case "$*" in
  *"WEB_PUSH_ENABLED"*) [[ "$TEST_PUSH_ENABLED" == "1" ]] || exit 1 ;;
  *"X_6551_WS_ENABLED"*) [[ "$TEST_WSS_ENABLED" == "1" ]] || exit 1 ;;
  *"next build"*)
    [[ "$(readlink -f "$SIGNAL_HUB_CURRENT_LINK")" == "$TEST_OLD_RELEASE" ]]
    [[ ! -L .signal-hub ]] || exit 32
    [[ "$TEST_FAILURE" != "build" ]] || exit 8
    mkdir -p .next/static/chunks
    printf new > .next/static/chunks/new.js
    ;;
  *"probe-web.mjs"*)
    if [[ "$*" == *" ${green} "* ]]; then
      echo candidate-probe >> "$TEST_SERVICES_LOG"
      if [[ "$TEST_FAILURE" == post-drain ]] && grep -qx drain "$TEST_SERVICES_LOG"; then exit 1; fi
      [[ "$TEST_FAILURE" != timeout && "$TEST_FAILURE" != wrong-version ]] || exit 1
    fi ;;
  *"check-deployment.mjs"*) [[ "$SIGNAL_HUB_CHECK_PORT" == "${green}" ]] || exit 44; [[ "$TEST_FAILURE" != "readiness" && "$TEST_FAILURE" != rollback-* ]] || exit 9 ;;
esac`);
    mkdirSync(join(root, 'enabled'));
    writeFileSync(join(root, 'enabled/signal-hub-web-push'), oldPush ? '1' : '0');
    writeFileSync(join(root, 'enabled/signal-hub-x-pipeline'), '0');
    for (const service of retired) writeFileSync(join(root, 'enabled', service), '1');
    const oldUnit = blue === "3000" ? "signal-hub-web" : "signal-hub-web-green";
    const newUnit = blue === "3001" ? "signal-hub-web" : "signal-hub-web-green";
    writeFileSync(join(root, "enabled", oldUnit), "1");
    const lock = failure === "locked" ? ["-c", 'exec 7>.signal-hub-deploy.lock; flock -n 7; bash scripts/deploy-vps.sh'] : [join(app, "scripts/deploy-vps.sh")];
    const result = spawnSync("bash", lock, {
      cwd: app, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SIGNAL_HUB_APP_DIR: app,
        SIGNAL_HUB_RELEASES_DIR: join(root, "releases"), SIGNAL_HUB_CURRENT_LINK: current,
        SIGNAL_HUB_NODE_BIN: join(bin, "node"), SIGNAL_HUB_PNPM_BIN: join(bin, "pnpm"),
        SIGNAL_HUB_DEPLOY_REEXEC: "1", SIGNAL_HUB_DEPLOY_LOCK_HELD: "0", TEST_OLD_UNIT: oldUnit, TEST_FAILURE: failure, TEST_OLD_RELEASE: old,
        TEST_PUSH_ENABLED: pushEnabled, TEST_WSS_ENABLED: wssEnabled, TEST_ENABLED_DIR: join(root, 'enabled'), TEST_SERVICES_LOG: join(root,"services.log"), TEST_UNITS_LOG: join(root,"units.log") },
    });
    const success = ["none", "transient-service", "reverse"].includes(failure);
    const calls = existsSync(join(root,"services.log")) ? readFileSync(join(root,"services.log"),"utf8") : "";
    const expected = { "rollback-link": 9, "rollback-reload": 9, "slot-failed": 1, "edge-status": 1, "edge-timeout": 1, "post-drain": 1, chunk: 1, locked: 75, signal: 143, pending: 1, busy: 1, timeout: 1, "wrong-version": 1, reload: 1, recovery: 1, edge: 1 };
    assert.equal(readlinkSync(live), "hub-" + (success ? green : blue), result.stderr);
    assert.equal(readFileSync(join(root,"enabled",oldUnit),"utf8"), success ? "0" : "1", result.stderr);
    assert.ok(!calls.split("\n").some(line => line.startsWith("restart ") && line.split(" ").includes(oldUnit)));
    assert.equal(existsSync(join(app,".signal-hub/web-transition")), ["recovery","pending","rollback-link","rollback-reload"].includes(failure), result.stderr);
    if (success) {
      assert.ok(calls.indexOf("drain") > calls.indexOf("reload caddy") && calls.indexOf("disable --now " + oldUnit + "\n") > calls.indexOf("drain"));
      assert.equal(readFileSync(join(root,"enabled",newUnit),"utf8"), "1");
    }
    if (failure in expected) {
      assert.equal(result.status, expected[failure], result.stdout + result.stderr + calls);
      if (failure === "rollback-link") assert.notEqual(realpathSync(current), old);
      else assert.equal(realpathSync(current), old);
      if (failure.startsWith("rollback-")) {
        assert.match(result.stderr, /Rollback incomplete/);
        assert.equal(calls.split("daemon-reload").length - 1, 2);
        assert.equal(calls.split("\n").filter(s => s.startsWith("restart ")).length, 1);
      }
      const reason = { "slot-failed": /web-green failed/, busy: /port 3001 occupied/,
        "edge-status": /Caddy login HTTP 502/, "edge-timeout": /Caddy login timeout/ }[failure];
      if (reason) {
        assert.match(result.stderr, reason);
        assert.match(result.stderr, /before candidate startup/);
        assert.doesNotMatch(result.stderr, /PRIVATE/);
        assert.doesNotMatch(calls, /^restart |^reload |^enable --now/m);
      }
      if (["locked","pending","busy","timeout","wrong-version"].includes(failure)) assert.doesNotMatch(calls, /^restart |^reload /m);
      if (failure === "timeout") assert.equal(calls.split("candidate-probe").length - 1, 15);
      if (failure === "recovery") assert.equal(readFileSync(join(root,"enabled",newUnit),"utf8"), "1");
      if (["reload","edge","signal","chunk","post-drain"].includes(failure)) assert.equal(calls.split("reload caddy").length - 1, 2);
      continue;
    }
    assert.equal(result.status, success ? 0 : failure === "build" ? 8 : failure === "failed-service" ? 1 : failure === "retirement" ? 10 : 9, result.stdout + result.stderr);
    if (success) {
      assert.notEqual(realpathSync(current), old);
      assert.equal(realpathSync(join(current, ".signal-hub")), join(app, ".signal-hub"));
      const services = readFileSync(join(root,"services.log"),"utf8");
      const units = readFileSync(join(root,"units.log"),"utf8");
      assert.match(services, /^restart .*signal-hub-watchdog/m);
      assert.match(units, /scripts\/ops-watchdog-worker\.mjs/);
      assert.match(units, /MemoryMax=192M\nCPUQuota=25%/);
      assert.equal(readFileSync(join(root, 'enabled/signal-hub-watchdog'), 'utf8'), '1');
      for (const service of retired) {
        assert.ok(!services.split("\n").some(line => /^(enable|restart) /.test(line) && line.includes(service)));
        assert.ok(!units.includes(`scripts/${service.replace("signal-hub-", "")}`));
        assert.ok(services.lastIndexOf(`disable --now ${service}`) > services.lastIndexOf("is-active --quiet signal-hub-monitor985"));
        assert.equal(readFileSync(join(root, 'enabled', service), 'utf8'), '0');
      }
      assert.equal(/^restart .*signal-hub-web-push/m.test(services), pushEnabled === "1");
      if (pushEnabled === "0") assert.match(services, /disable --now signal-hub-web-push/);
      assert.equal(readFileSync(join(root, 'enabled/signal-hub-web-push'), 'utf8'), pushEnabled);
      assert.equal(/^restart .*signal-hub-x-pipeline/m.test(services), wssEnabled === "1");
      assert.equal(readFileSync(join(root, 'enabled/signal-hub-x-pipeline'), 'utf8'), wssEnabled);
      const activeRelease = basename(realpathSync(current));
      const left = readdirSync(releases).sort();
      assert.equal(left.length, 3, `keeps the new release plus the two newest older ones: ${left}`);
      assert.ok(left.includes("stale-0004") && left.includes("stale-0003"), `${left}`);
      assert.ok(left.includes(activeRelease) && !stale.includes(activeRelease), `the new release survives rotation: ${left}`);
    } else {
      assert.equal(realpathSync(current), old, "a failed build or startup must keep/restore the old release");
      if (failure !== "build") {
        const services = readFileSync(join(root, "services.log"), "utf8");
        const restarts = services.split('\n').filter(line => line.startsWith('restart '));
        assert.equal(restarts.at(-1).includes('signal-hub-web-push'), oldPush && pushEnabled === '1');
        assert.match(services, /^disable --now signal-hub-watchdog$/m);
        assert.ok(!restarts.at(-1).includes('signal-hub-watchdog'));
        assert.equal(readFileSync(join(root, 'enabled/signal-hub-watchdog'), 'utf8'), '0');
        if (wssEnabled === "1") {
          assert.match(services, /^stop signal-hub-x-pipeline$/m);
          assert.ok(!restarts.at(-1).includes('signal-hub-x-pipeline'));
          assert.equal(readFileSync(join(root, 'enabled/signal-hub-x-pipeline'), 'utf8'), '0');
        }
        if (!oldPush) {
          assert.ok(services.lastIndexOf('disable --now signal-hub-web-push') < services.lastIndexOf('restart '), 'disable unavailable worker before restarting old services');
          assert.equal(readFileSync(join(root, 'enabled/signal-hub-web-push'), 'utf8'), '0', 'missing worker stays disabled after reboot');
        }
        if (failure === "retirement") {
          assert.match(services, /^enable signal-hub-douyin signal-hub-wecom-receiver signal-hub-x-hybrid$/m);
          assert.match(services, /^start signal-hub-douyin$/m);
          assert.doesNotMatch(services, /^start .*signal-hub-wecom-receiver/m);
        } else {
          for (const service of retired) assert.ok(!services.includes(`disable --now ${service}`));
        }
      }
      for (const service of retired) assert.equal(readFileSync(join(root, 'enabled', service), 'utf8'), '1');
      for (const name of stale) assert.ok(existsSync(join(releases, name)), "a failed deploy never rotates releases");
    }
    assert.equal(readFileSync(join(app, ".signal-hub/marker"), "utf8"), "preserve runtime");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
console.log("ok - release activation, failed build isolation, and startup rollback");
