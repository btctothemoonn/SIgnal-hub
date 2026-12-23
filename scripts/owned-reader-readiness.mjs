import { X_OWNED_READER_DEFAULT_USERNAMES } from "../src/lib/x-owned-reader-config.ts";

// Known structural timeline failures. Isolated authors are skipped for hours and
// never receive a post-activation success, so they must not block a release.
const STRUCTURAL_REASONS = new Set([
  "structural_isolated",
  "unknown_conversation_module",
  "timeline_structure_unrecognized",
]);
const SESSION_REASONS = new Set([
  "session_unavailable",
  "login_or_access_challenge",
  "authentication_required",
]);
const CONFIG_REASONS = new Set(["configuration_missing"]);
const PROCESS_REASONS = new Set([
  "bridge_failed",
  "bridge_timeout",
  "bridge_missing_completion",
  "bridge_output_limit",
  "bridge_line_limit",
  "sdk_unavailable",
  "protocol_invalid",
]);
const SEED_USERNAMES = new Set(X_OWNED_READER_DEFAULT_USERNAMES);

function outcome(ready, fatal, reason, warnings = []) {
  return { ready, fatal, reason, warnings };
}

function normalizeUsername(value) {
  return String(value || "").trim().replace(/^@+/, "").toLowerCase();
}

function isStructural(account) {
  return account?.structuralIsolated === true
    || account?.structuralIncomplete === true
    || STRUCTURAL_REASONS.has(account?.reason)
    || STRUCTURAL_REASONS.has(account?.lastIncompleteReason);
}

function isUnavailable(account) {
  return account?.reason === "account_unavailable";
}

function eligibleForSample(account) {
  return !isStructural(account) && !isUnavailable(account);
}

function blocking(account) {
  return ["paused", "error", "failed"].includes(account?.status);
}

function checkedAfterActivation(account, activatedAt) {
  if (!Number.isFinite(activatedAt)) return false;
  if (["incomplete", "paused", "error", "failed", "starting", "connecting", "reading"].includes(account.status)) return false;
  const checkedAt = Date.parse(account.lastSuccessfulCheckAt || "");
  const attemptedAt = Date.parse(account.lastAttemptAt || "");
  return Number.isFinite(checkedAt) && Number.isFinite(attemptedAt) && checkedAt >= activatedAt && attemptedAt >= activatedAt;
}

function structuralWarnings(accounts) {
  return accounts
    .filter(isStructural)
    .map(account => `structural:${normalizeUsername(account.username)}:${account.reason || "structural_isolated"}`);
}

function fatalReason(assigned) {
  for (const account of assigned) {
    if (!blocking(account)) continue;
    if (CONFIG_REASONS.has(account.reason)) return "configuration_missing";
    if (SESSION_REASONS.has(account.reason)) return "session_unavailable";
  }
  const live = assigned.filter(eligibleForSample);
  const pool = live.length ? live : assigned;
  const processDown = pool.every(account => blocking(account) && (PROCESS_REASONS.has(account.reason) || (["error", "failed"].includes(account.status) && !account.reason)));
  return processDown ? "process_down" : null;
}

function globalCooldown(assigned) {
  const live = assigned.filter(eligibleForSample);
  if (!live.length) return false;
  return live.every(account => account.status === "paused"
    && !CONFIG_REASONS.has(account.reason)
    && !SESSION_REASONS.has(account.reason)
    && !PROCESS_REASONS.has(account.reason));
}

// Activity tiers (PM #100): a quiet author the post-activation round did not have to check keeps its earlier,
// still-fresh check. Only complete, non-stale, multi-round authors not attempted since activation qualify.
function deferredQuiet(account, activatedAt) {
  if (!(Number(account.checkRounds) > 1) || account.status !== "complete" || account.stale !== false) return false;
  const checkedAt = Date.parse(account.lastSuccessfulCheckAt || "");
  const attemptedAt = Date.parse(account.lastAttemptAt || "");
  return Number.isFinite(checkedAt) && Number.isFinite(attemptedAt) && attemptedAt < activatedAt;
}

// allowSeeds: the seed rule may stand in for 80% only when every eligible seed author is in this sample.
function ratioOrSeeds(eligible, passes, allowSeeds = true) {
  const passed = eligible.filter(passes);
  const ratioMet = passed.length * 5 >= eligible.length * 4;
  const seeds = eligible.filter(isSeed);
  const seedMet = allowSeeds && seeds.length > 0 && seeds.every(passes);
  return { passed: passed.length, eligible: eligible.length, ratioMet, seedMet, met: eligible.length > 0 && (ratioMet || seedMet) };
}
function isSeed(account) {
  return SEED_USERNAMES.has(normalizeUsername(account.username));
}

function scheduleTimes(snapshot) {
  const schedule = snapshot?.schedule;
  if (!schedule || typeof schedule !== "object") return null;
  return {
    generated: Date.parse(snapshot.generatedAt || ""), processStarted: Date.parse(schedule.processStartedAt || ""),
    lastStarted: Date.parse(schedule.lastStartedAt || ""), lastFinished: Date.parse(schedule.lastFinishedAt || ""),
    nextStart: Date.parse(schedule.nextStartAt || ""), interval: Number(schedule.intervalMs), lastStatus: schedule.lastStatus,
    lastKind: schedule.lastKind,
  };
}

// The worker keeps its start-to-start schedule across restarts (PM #100), so right after a deploy it may wait
// for the next scheduled round instead of reading at once. Like a rate-limit cooldown, that wait passes only when
// the restarted worker has recorded it (process started after activation, last round started by an earlier process,
// next start in the future and within one interval), the last finished round succeeded ("ok" as PM #98 counts it),
// no author is left incomplete by a process failure, and at least 80% of eligible authors hold a fresh check that
// does not lean on the restart slack (no seed shortcut here). Session, configuration and process-down failures
// were already handled as fatal before this point.
function scheduledWait(snapshot, eligible, activatedAt) {
  const times = scheduleTimes(snapshot);
  if (!times || !(times.interval > 0) || ![times.generated, times.processStarted, times.lastStarted, times.nextStart].every(Number.isFinite)) return null;
  if (times.processStarted < activatedAt || times.lastStarted >= times.processStarted) return null;
  if (times.nextStart <= times.generated || times.nextStart - times.generated > times.interval + 60_000) return null;
  if (times.lastKind !== "ok") return null;
  if (eligible.some(account => ["incomplete", "error", "failed"].includes(account.status) && PROCESS_REASONS.has(account.reason))) return null;
  const fresh = ratioOrSeeds(eligible, account => account.stale === false && account.restartGrace !== true
    && ["complete", "connecting"].includes(account.status) && Number.isFinite(Date.parse(account.lastSuccessfulCheckAt || "")), false);
  return { ...fresh, nextStartAt: snapshot.schedule.nextStartAt };
}

function postActivationRoundFinished(snapshot, activatedAt) {
  const times = scheduleTimes(snapshot);
  return Boolean(times && times.lastStarted >= activatedAt && times.lastFinished >= times.lastStarted && times.lastStatus === "live");
}

function samplePassed(eligible, activatedAt, allowSeeds) {
  return ratioOrSeeds(eligible, account => checkedAfterActivation(account, activatedAt), allowSeeds);
}

export function evaluateOwnedReaderReadiness(snapshot, startedAt) {
  if (snapshot?.enabled === false) return outcome(true, false, "disabled");
  if (snapshot?.enabled !== true || !Array.isArray(snapshot.accounts)) return outcome(false, true, "invalid_coverage");
  const assigned = snapshot.accounts.filter(account => account?.route === "owned-reader");
  if (!assigned.length) return outcome(false, true, "no_assigned_authors");

  const fatal = fatalReason(assigned);
  if (fatal) return outcome(false, true, fatal, structuralWarnings(assigned));

  const warnings = [
    ...structuralWarnings(assigned),
    ...assigned.filter(isUnavailable).map(account => `unavailable:${normalizeUsername(account.username)}`),
  ];
  // An ambiguous user lookup or partial GraphQL error pauses the bridge for
  // five minutes. That pause is not evidence of a rate limit or a checked author.
  if (assigned.some(account => account.status === "paused" && account.reason === "unexpected_api_response")) {
    return outcome(false, false, "unexpected_api_response", warnings);
  }
  if (globalCooldown(assigned)) {
    const reason = assigned.find(eligibleForSample)?.reason || "rate_limited";
    return outcome(true, false, "rate_limited_cooldown", [...warnings, `cooldown:${reason}`]);
  }

  const eligible = assigned.filter(eligibleForSample);
  if (!eligible.length) {
    const paused = assigned.find(account => account.status === "paused");
    if (paused) warnings.push(`cooldown:${paused.reason || "paused"}`);
    return outcome(true, false, assigned.every(isUnavailable) ? "account_unavailable" : "structural_isolated", warnings);
  }

  const activatedAt = Date.parse(startedAt);
  const sampled = eligible.filter(account => !deferredQuiet(account, activatedAt));
  // When tiers defer a seed author, the seed rule no longer covers the whole seed set: require 80% instead.
  const sample = samplePassed(sampled, activatedAt, eligible.filter(isSeed).every(account => sampled.includes(account)));
  if (sample.met) return outcome(true, false, "authors_checked", warnings);
  if (!sampled.length && postActivationRoundFinished(snapshot, activatedAt)) return outcome(true, false, "quiet_authors_not_due", warnings);
  const wait = scheduledWait(snapshot, eligible, activatedAt);
  if (wait?.met) return outcome(true, false, "scheduled_wait", [...warnings, `next_round:${wait.nextStartAt}`, `fresh:${wait.passed}/${wait.eligible}`]);
  return outcome(false, false, "waiting_for_first_checks", [...warnings, `sample:${sample.passed}/${sample.eligible}`]);
}
