import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import knownGaps from "../../config/x-owned-reader-known-gaps.json" with { type: "json" };
import { summarizeXOwnedReaderCoverage } from "./system-health.ts";
import { getXOwnedReaderConfig, normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { getXAccountCoverageSnapshot, initXOwnedReaderStateDb, prepareXOwnedReaderAccounts } from "./x-owned-reader-state.ts";
import { initXPipelineDb } from "./x-pipeline-store.ts";

const now = new Date("2026-12-18T00:00:00Z");
const health = accounts => summarizeXOwnedReaderCoverage({ snapshot: { enabled: true, accounts }, now });
const shift = (time, ms) => new Date(Date.parse(time) + ms).toISOString();

for (const gap of knownGaps) {
  test(`coverage preserves the exact acknowledged gap for @${gap.username} without masking other alerts`, t => {
    const { username, historyGapFromAt: from, historyGapThroughAt: through } = gap;
    assert.equal(normalizeXOwnedUsername(username), username);
    assert.ok(Date.parse(from) < Date.parse(through));
    assert.match(gap.acknowledgedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(gap.reason.trim());

    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    initXPipelineDb(db);
    initXOwnedReaderStateDb(db);
    const env = { X_OWNED_READER_ENABLED: "true", X_OWNED_READER_USERNAMES: username };
    prepareXOwnedReaderAccounts([username], getXOwnedReaderConfig(env), db, now.getTime());
    db.prepare(`update x_owned_reader_state set status='complete', last_successful_check_at=?,
      covered_through_at=?, history_gap_from_at=?, history_gap_through_at=? where username_key=?`)
      .run(now.toISOString(), now.toISOString(), from, through, username);
    const read = () => getXAccountCoverageSnapshot([username.toUpperCase()], db, env, now.getTime()).accounts[0];
    const account = read();
    assert.equal(account.historyGapFromAt, from);
    assert.equal(account.historyGapThroughAt, through);
    assert.equal(account.historyGapAcknowledged, true);
    assert.equal(account.historyGapAcknowledgedOn, gap.acknowledgedOn);
    assert.equal(account.historyGapAcknowledgmentReason, gap.reason);
    assert.equal(health([account]).status, "ok");
    assert.equal(health([account]).meta.historyGapCount, 0);
    assert.doesNotMatch(health([account]).detail, /历史缺口/);

    for (const [change, status, metric] of [
      [{ stale: true }, "warning", "staleCount"],
      [{ status: "failed", reason: "bridge_timeout" }, "error", "failedCount"],
      [{ status: "paused", reason: "login_or_access_challenge" }, "error", "failedCount"],
      [{ status: "incomplete" }, "warning", "incompleteCount"],
      [{ status: "incomplete", structuralIsolated: true }, "warning", "structuralIncomplete"],
      [{ subscriberContentExcluded: 1 }, "warning", "subscriberContentExcluded"],
      [{ status: "unavailable", reason: "account_unavailable" }, "ok", "unavailableCount"],
    ]) {
      const result = health([{ ...account, ...change }]);
      assert.equal(result.status, status, metric);
      assert.equal(result.meta[metric], 1);
      assert.equal(result.meta.historyGapCount, 0);
    }

    const mixed = health([account, { ...account, username: "other_author" }]);
    assert.equal(mixed.status, "warning");
    assert.equal(mixed.meta.historyGapCount, 1);
    for (const [start, end] of [[shift(from, -1), through], [from, shift(through, 1)], [shift(through, 1), shift(through, 2)], [null, through]]) {
      db.prepare("update x_owned_reader_state set history_gap_from_at=?, history_gap_through_at=?").run(start, end);
      const changed = read();
      assert.equal(changed.historyGapAcknowledged, false);
      assert.equal(changed.historyGapAcknowledgedOn, null);
      assert.equal(changed.historyGapAcknowledgmentReason, null);
      assert.equal(health([changed]).status, "warning");
      assert.equal(health([changed]).meta.historyGapCount, 1);
    }
  });
}
