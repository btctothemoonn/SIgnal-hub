import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./deploy-vps.sh", import.meta.url), "utf8");
const serviceRegistry = readFileSync(
  new URL("../src/lib/signal-hub-services.ts", import.meta.url),
  "utf8",
);
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

assert.match(source, /set -euo pipefail/);
assert.match(source, /require\("node:sqlite"\)/);
assert.match(source, /git pull --ff-only origin/);
assert.match(source, /SIGNAL_HUB_DEPLOY_REEXEC/);
assert.ok(source.includes('flock -n -E 75 9') && source.indexOf('flock -n -E 75 9') < source.indexOf('git pull --ff-only'), "lock must precede all checkout changes");
assert.match(source, /SIGNAL_HUB_DEPLOY_LOCK_HELD=1/);
assert.match(source, /\.release-commit/);
assert.match(source, /exec env SIGNAL_HUB_DEPLOY_REEXEC=1 SIGNAL_HUB_PREVIOUS_COMMIT=/);
assert.match(source, /node_modules\/next\/dist\/bin\/next build/);
const installCommand = '"$PNPM_BIN" install --frozen-lockfile --ignore-scripts';
const installIndex = source.indexOf(installCommand);
const testIndex = source.indexOf('"$NODE_BIN" scripts/run-tests.mjs');
const lintIndex = source.indexOf('"$NODE_BIN" node_modules/eslint/bin/eslint.js .');
const buildIndex = source.indexOf('"$NODE_BIN" node_modules/next/dist/bin/next build');
assert.ok(installIndex >= 0, "deployment must install the locked dependencies");
assert.ok(testIndex >= 0, "deployment must run the project test suite");
assert.ok(lintIndex >= 0, "deployment must run ESLint");
assert.ok(installIndex < testIndex, "dependencies must be installed before tests");
assert.ok(testIndex < lintIndex, "tests must run before lint");
assert.ok(lintIndex < buildIndex, "lint must run before build");
assert.ok(source.indexOf('activate "$release"') > buildIndex, "activation must follow a successful isolated build");
assert.match(source, /git archive HEAD \| tar -x -C "\$release"/);
assert.match(source, /mv -Tf "\$pending_link" "\$CURRENT_LINK"/);
assert.match(source, /trap rollback ERR/);
assert.match(source, /activate "\$previous_release"/);
assert.match(source, /scripts\/check-deployment\.mjs/);
assert.match(source, /systemctl restart/);
assert.match(source, /systemctl is-active --quiet signal-hub-eqn-news[\s\S]*?services\+=\(signal-hub-eqn-news\)/);
assert.match(source, /if \[\[ "\$service" == "signal-hub-eqn-news" \]\]; then continue; fi/);
assert.match(source, /signal-hub-web/);
assert.match(source, /signal-hub-stocks-cache/);
assert.match(source, /signal-hub-daily-brief/);
assert.match(source, /signal-hub-tiger-holdings/);
assert.match(source, /signal-hub-douyin/);
assert.match(source, /daily-brief-worker\.mjs/);
assert.match(source, /Environment=SIGNAL_HUB_RUNTIME_DIR=\$APP_DIR\/\.signal-hub/);
assert.match(packageJson.engines.node, />=22\.5\.0/);
assert.match(serviceRegistry, /signal-hub-market-opportunity/);
assert.match(source, /signal-hub-market-opportunity/);
assert.match(source, /market-opportunity-worker\.mjs/);
assert.match(serviceRegistry, /signal-hub-watchdog/);
assert.match(source, /signal-hub-market-opportunity signal-hub-watchdog/);
assert.match(source, /market-opportunity-worker\.mjs ops-watchdog-worker\.mjs/);
assert.match(source, /signal-hub-watchdog" \]\][\s\S]*?resources\.conf[\s\S]*?MemoryMax=192M\nCPUQuota=25%/);
assert.match(source, /signal-hub-wecom-receiver/);
assert.doesNotMatch(source, /wecom-receiver\.mjs|douyin-worker\.mjs|WECOM_SYNC_ENABLED/);
assert.match(source, /systemctl disable --now "\$service"/);
assert.doesNotMatch(Object.keys(packageJson.scripts).join(" "), /douyin:|wecom:/);
assert.equal(packageJson.scripts["market:opportunity"].includes("market-opportunity-worker.mjs"), true);
assert.equal(packageJson.scripts["market:opportunity:once"].includes("--once"), true);

console.log("ok - vps deploy script contract");
