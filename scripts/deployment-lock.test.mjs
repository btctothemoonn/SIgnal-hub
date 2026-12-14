import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

if (process.platform !== "linux") process.exit(0);
const root = mkdtempSync(join(tmpdir(), "web-lock-"));
const options = { cwd: root, encoding: "utf8", timeout: 15000, env: {
  ...process.env, PATH: root + ":" + process.env.PATH, SIGNAL_HUB_APP_DIR: root,
  SIGNAL_HUB_CURRENT_LINK: root + "/current", SIGNAL_HUB_NODE_BIN: "/bin/true",
  SIGNAL_HUB_DEPLOY_LOCK_HELD: "0", SIGNAL_HUB_DEPLOY_REEXEC: "0",
} };
const run = (...args) => spawnSync("bash", args, options);
const auto = "scripts/auto-update-vps.sh", manual = "scripts/deploy-vps.sh";
const path = name => join(root, name);
const read = name => readFileSync(path(name), "utf8").trim();
const write = (name, data) => writeFileSync(path(name), data, { mode: 0o700 });
const source = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const lock = ".signal-hub-deploy.lock";
const transition = ".signal-hub/web-transition";
let child;
try {
  for (const name of ["scripts", ".signal-hub", "current"]) mkdirSync(path(name));
  write(auto, source(auto));
  // Keep the production lock, pull and re-exec. Replace only the actual build and cutover.
  const deploy = source(manual);
  const boundary = deploy.indexOf('[[ ! -e "$CURRENT_LINK"');
  assert.ok(boundary > 0);
  write(manual, deploy.slice(0, boundary) + `
[[ /proc/$$/fd/9 -ef .signal-hub-deploy.lock ]]
if flock -n .signal-hub-deploy.lock true; then exit 44; fi
echo build >> calls
touch .signal-hub/web-transition
if [[ -e pause ]]; then
  for i in {1..300}; do [[ ! -e pause ]] && break; sleep 0.03; done
fi
git rev-parse HEAD >current/.release-commit
unlink .signal-hub/web-transition
`);
  write("df", "#!/bin/bash\nprintf 'Filesystem Available\\nfs 0 0 20000000\\n'\n");
  const setup = run("-ec", `git init -q -b main
git config user.name Test
git config user.email test@example.invalid
git add scripts; git commit -qm base
git remote add origin "$PWD"
git rev-parse HEAD >current/.release-commit
git commit --allow-empty -qm new`);
  assert.equal(setup.status, 0, setup.stderr);
  for (const entry of [manual, auto]) {
    write("pause", "");
    child = spawn("bash", [entry], { ...options, stdio: "ignore" });
    const done = once(child, "exit");
    for (let n = 0; n < 300 && !existsSync(path(transition)) && child.exitCode === null; n++) await setTimeout(25);
    assert.ok(existsSync(path(transition)), "deployment did not reach cutover");
    const busy = run(auto);
    assert.equal(busy.status, 0, busy.stderr);
    assert.match(busy.stdout, /skipped/);
    // A spoofed flag and unrelated fd must not bypass the lock.
    const rival = run("-c", 'exec 9>foreign; SIGNAL_HUB_DEPLOY_LOCK_HELD=1 bash ' + manual);
    assert.equal(rival.status, 75, rival.stderr);
    rmSync(path("pause"));
    assert.equal((await done)[0], 0);
    const latest = run(auto);
    assert.equal(latest.status, 0, latest.stderr);
    assert.match(latest.stdout, /no build/);
    assert.equal(read("calls"), "build", "same SHA must not be rebuilt");
    for (const file of [lock, ".signal-hub-auto-update.lock"]) assert.equal(run("-c", "flock -n " + file + " true").status, 0);
    rmSync(path("calls"));
    assert.equal(run("-c", "git commit --allow-empty -qm next").status, 0);
  }
  // Emulate the previous deploy script after it pulls a new main and execs its replacement.
  const legacy = run("-ec", `exec 9>.signal-hub-deploy.lock; flock -n 9
exec env SIGNAL_HUB_DEPLOY_REEXEC=1 SIGNAL_HUB_DEPLOY_LOCK_HELD=1 bash ${manual}`);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(read("calls"), "build");
  write(transition, "stale");
  assert.equal(run(auto).status, 1);
  rmSync(path(transition));
  write("flock", "#!/bin/bash\nexit 71\n");
  assert.equal(run(auto).status, 71, "flock error is not contention");
  console.log("ok - competing manual/timer, legacy re-exec, no duplicate builds or leaked locks");
} finally {
  if (child && child.exitCode === null) child.kill();
  rmSync(root, { recursive: true, force: true });
}
