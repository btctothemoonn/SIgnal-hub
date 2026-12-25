import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { summarizeOpsHealth } from "./system-health-ops.ts";

test("reports failed releases, accepts deployed ancestors, and flags long deployments", () => {
  const root = mkdtempSync(join(tmpdir(), "signal-ops-health-"));
  const app = join(root, "app");
  const current = join(root, "current");
  try {
    mkdirSync(app);
    mkdirSync(current);
    const git = (...args) => execFileSync("git", args, { cwd: app, encoding: "utf8" }).trim();
    git("init", "-q");
    const commit = message => {
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", message);
      return git("rev-parse", "HEAD");
    };
    const older = commit("active");
    const newer = commit("attempt");
    const env = { SIGNAL_HUB_APP_DIR: app, SIGNAL_HUB_CURRENT_LINK: current };
    const now = new Date();
    const health = (activeState = "inactive", minutes = 0) =>
      summarizeOpsHealth(env, now, { name: "auto", activeState,
        changedAt: new Date(now.getTime() - minutes * 60000).toISOString() });
    const release = (...args) => health(...args).find(x => x.id === "ops-release");
    const duration = (...args) => health(...args).find(x => x.id === "ops-deploy-duration");
    writeFileSync(join(current, ".release-commit"), older);
    writeFileSync(join(app, ".signal-hub-auto-update-attempt"), newer);
    assert.equal(release().status, "error");
    assert.equal(release().meta.failedCommit, newer);
    assert.equal(release("activating").status, "unknown");
    assert.equal(duration("activating", 29).status, "ok");
    assert.equal(duration("activating", 30).status, "error");
    assert.equal(duration().status, "ok");
    writeFileSync(join(current, ".release-commit"), newer);
    assert.equal(release().status, "ok");
    writeFileSync(join(app, ".signal-hub-auto-update-attempt"), older);
    assert.equal(release().status, "ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
