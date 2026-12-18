import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import knownGaps from "../../config/x-owned-reader-known-gaps.json" with { type: "json" };
import { summarizeXOwnedReaderCoverage } from "./system-health.ts";
import { getXOwnedReaderConfig, loadKnownHistoryGaps, normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { getXAccountCoverageSnapshot, initXOwnedReaderStateDb, prepareXOwnedReaderAccounts } from "./x-owned-reader-state.ts";
import { initXPipelineDb } from "./x-pipeline-store.ts";

const now = new Date("2026-12-18T00:00:00Z");
const health = accounts => summarizeXOwnedReaderCoverage({ snapshot: { enabled: true, accounts }, now });
const shift = (time, ms) => new Date(Date.parse(time) + ms).toISOString();

function loadFixture(t, contents) {
  const root = mkdtempSync(join(tmpdir(), "reader-gaps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "x-owned-reader-known-gaps.json");
  if (contents === null) mkdirSync(file); // A directory cannot be read as a config file.
  else if (contents !== undefined) writeFileSync(file, contents);
  return loadKnownHistoryGaps(file);
}

const sample = {
  username: "semianalysis_",
  historyGapFromAt: "2026-10-27T15:10:00.003Z",
  historyGapThroughAt: "2026-11-09T12:33:27.177Z",
  acknowledgedOn: "2026-12-18",
  reason: "超出回补范围",
};

for (const [issue, contents] of [
  ["missing file", undefined], ["unreadable file", null], ["invalid JSON", "[{broken json"],
  ["non-array root", "{}"], ["null entry", "[null]"],
]) {
  test(`${issue} leaves gaps unacknowledged without blocking startup`, t => {
    assert.deepEqual(loadFixture(t, contents), []);
  });
}

test("only complete, canonical records can suppress alerts in a mixed config", t => {
  const valid = { ...sample, username: "valid_author" };
  const invalid = [
    { username: "" }, { username: "@invalid" }, { username: "bad!" },
    { username: "UpperCase" }, { username: " padded " }, { username: 123 },
    { username: undefined }, { historyGapFromAt: undefined }, { historyGapThroughAt: undefined },
    { historyGapFromAt: "not-a-date" }, { historyGapThroughAt: "not-a-date" },
    { historyGapFromAt: "2026-10-27T15:10:00Z" }, { historyGapFromAt: "2026-10-27T15:10:00.003+00:00" },
    { historyGapThroughAt: "2026-11-31T12:33:27.177Z" },
    { historyGapFromAt: sample.historyGapThroughAt }, { historyGapThroughAt: "2026-10-01T00:00:00.000Z" },
    { acknowledgedOn: undefined }, { acknowledgedOn: "2026-12-1" }, { acknowledgedOn: "2026-02-30" },
    { reason: undefined }, { reason: "  " }, { reason: 42 },
  ].map(change => ({ ...sample, ...change }));
  assert.deepEqual(loadFixture(t, JSON.stringify([null, 42, [], ...invalid, valid])), [valid]);
});

test("@fffffiyes_yu keeps the unacknowledged gap and alerts again after recovery", t => {
  const username = "fffffiyes_yu";
  const env = { X_OWNED_READER_ENABLED: "true", X_OWNED_READER_USERNAMES: username };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  initXPipelineDb(db);
  initXOwnedReaderStateDb(db);
  prepareXOwnedReaderAccounts([username], getXOwnedReaderConfig(env), db, now.getTime());
  db.prepare(`update x_owned_reader_state set status='unavailable', reason='account_unavailable',
    history_gap_from_at='2026-12-15T14:44:36.237Z', history_gap_through_at='2026-12-16T10:19:55.825Z'`).run();
  const read = () => getXAccountCoverageSnapshot([username], db, env, now.getTime()).accounts;
  const unavailable = read();
  assert.equal(unavailable[0].historyGapAcknowledged, false);
  assert.equal(health(unavailable).status, "ok");
  assert.equal(health(unavailable).meta.unavailableCount, 1);
  assert.equal(health(unavailable).meta.historyGapCount, 0);
  db.prepare(`update x_owned_reader_state set status='complete', reason=null,
    covered_through_at=?, last_successful_check_at=?`).run(now.toISOString(), now.toISOString());
  const recovered = read();
  assert.equal(recovered[0].historyGapAcknowledged, false);
  assert.equal(health(recovered).status, "warning");
  assert.equal(health(recovered).meta.historyGapCount, 1);
});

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
