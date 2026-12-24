#!/usr/bin/env node
// PM #95: standalone BlockPI package sampler. Replaces the rpc-blockpi.json export that stopped when btw-shadow was
// retired on 2026-12-17 (the lease broker then saw a stale file and locked BlockPI to 0).
//
//   node scripts/blockpi-sample.mjs <runtime dir>        (systemd: deploy/systemd/signal-hub-blockpi-sample.*)
//
// Every run (timer: 5 min) rewrites <runtime dir>/rpc-blockpi.json atomically in the existing format:
//   { at, since, today, month, spent, checked?, remaining?, total?, expires? }   (times in ms)
// today/month/spent are btw-shadow's own BlockPI ledger, which is 0 now that btw-shadow is retired (the broker still
// keeps its 2x reserve from stored samples or the fallback). The package (checked/remaining/total/expires) comes only
// from BlockPI's official read-only `blockpi_packageExpiration`, called at most once an hour after a success.
// PM #95 R1: a failed call closes BlockPI at once: the snapshot is written WITHOUT the package fields, so every reader
// (broker, /settings/rpc) treats it as "no sample" and grants nothing until the next successful sample (retried every
// 15 min). The last good sample stays in the sampler's own state file for diagnosis. After the package expiry, or when
// BlockPI reports no package at all, the official API is asked once a day only; an expired package keeps its expiry so
// the broker answers "plan_expired" quietly.
// Failures are recorded and printed only as fixed categories (timeout, network, http_<status>, rpc_<code>, bad_answer,
// error); no upstream text ever reaches the state file, the snapshot or the journal.
//
// If the btw-shadow ledger is back (~/.hermes/btw-shadow/muse-gap/bsc.sqlite3), its own exporter owns the file and
// this sampler writes nothing. The API key is read from env (never printed): BLOCKPI_SAMPLE_URL, RPC_BLOCKPI_BSC_URL
// or the BlockPI entry of WATCH_COIN_BSC_RPC (https://bsc.blockpi.network/v1/rpc/<key>).
import { existsSync, closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BLOCKPI_OPENAPI_URL = "https://api.blockpi.io/openapi/v1/rpc";
export const SAMPLE_EVERY_MS = 60 * 60_000;
export const RETRY_AFTER_FAILURE_MS = 15 * 60_000;
export const EXPIRED_RECHECK_MS = 24 * 60 * 60_000;
export const SNAPSHOT_FILE = "rpc-blockpi.json";
export const STATE_FILE = "rpc-blockpi-sampler.json";
const KEY_URL = /^https:\/\/bsc\.blockpi\.network\/v1\/rpc\/([A-Za-z0-9_-]{8,256})\/?$/;
const MAX_UNITS = 1e12;

const isCount = (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isTime = (n) => isCount(n) && n > 0 && n < 1e13;

/** Fixed failure categories only (never upstream text). */
const FAILURE_CATEGORY = /^(timeout|network|bad_answer|error|http_[1-5]\d\d|rpc_-?\d{1,6})$/;

class SampleError extends Error {
  constructor(category) {
    super(category);
    this.name = "SampleError";
    this.category = FAILURE_CATEGORY.test(category) ? category : "error";
  }
}

/** Map any thrown value to a fixed category; upstream messages are never kept. */
export function failureCategory(error) {
  if (error instanceof SampleError) return error.category;
  if (error && typeof error === "object" && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  if (error instanceof TypeError) return "network";
  return "error";
}

/** The BlockPI BSC API key from env, or null. Never logged. */
export function blockpiKey(env = process.env) {
  const candidates = [
    env.BLOCKPI_SAMPLE_URL,
    env.RPC_BLOCKPI_BSC_URL,
    ...(env.WATCH_COIN_BSC_RPC ?? "").split(/[\s,]+/),
  ];
  for (const raw of candidates) {
    const match = KEY_URL.exec((raw ?? "").trim());
    if (match) return match[1];
  }
  return null;
}

/**
 * Parse the official answer. Returns { remaining, total, expires } for one package, { none: true } when BlockPI
 * reports no package at all, or throws on anything else (treated as a failed sample).
 */
export function parsePackageAnswer(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SampleError("bad_answer");
  if (body.error) {
    const code = body.error.code;
    throw new SampleError(Number.isSafeInteger(code) && Math.abs(code) < 1e6 ? `rpc_${code}` : "bad_answer");
  }
  const result = body.result;
  if (!result || typeof result !== "object" || !Array.isArray(result.details)) throw new SampleError("bad_answer");
  if (result.totalCount === 0 && result.details.length === 0) return { none: true };
  if (result.details.length !== 1) throw new SampleError("bad_answer");
  const p = result.details[0];
  const total = p?.ruTotalAmount;
  const remaining = p?.ruLeftAmount;
  const expires = p?.expireTime;
  if (!isCount(total) || !isCount(remaining) || !isTime(expires) || total <= 0 || total > MAX_UNITS || remaining > total) {
    throw new SampleError("bad_answer");
  }
  return { remaining, total, expires };
}

function readJson(path) {
  try {
    if (!existsSync(path)) return null;
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Write JSON atomically (temp file in the same directory, fsync, rename), mode 0600. */
export function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const data = Buffer.from(JSON.stringify(value));
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function validSample(s) {
  return (
    s && isTime(s.checked) && isCount(s.remaining) && s.remaining <= MAX_UNITS &&
    (s.total == null || (isCount(s.total) && s.total >= s.remaining && isTime(s.expires)))
  );
}

/**
 * Build the rpc-blockpi.json body (existing format). `sample` is null while sampling is failing: the file then carries
 * no package fields and every reader treats BlockPI as unsampled (closed).
 */
export function buildSnapshot(nowMs, since, sample) {
  const out = { at: nowMs, since: Math.min(since, nowMs), today: 0, month: 0, spent: 0 };
  if (sample && sample.checked <= nowMs) {
    out.checked = sample.checked;
    out.remaining = sample.remaining;
    if (sample.total != null) {
      out.total = sample.total;
      out.expires = sample.expires;
    }
  }
  return out;
}

async function fetchPackage(key, fetchImpl, timeoutMs) {
  const res = await fetchImpl(BLOCKPI_OPENAPI_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "blockpi_packageExpiration", params: [{ apiKey: key }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new SampleError(Number.isSafeInteger(res.status) && res.status >= 100 && res.status <= 599 ? `http_${res.status}` : "error");
  let body;
  try {
    body = await res.json();
  } catch {
    throw new SampleError("bad_answer");
  }
  return parsePackageAnswer(body);
}

/**
 * One sampler run. Returns { status, wrote, message? } where message is a one-line log to print (only on a change of
 * state, so a 5-minute timer never floods the journal).
 */
export async function runBlockpiSample({
  root,
  env = process.env,
  nowMs = Date.now(),
  fetchImpl = fetch,
  home = env.HOME?.trim() || homedir(),
  timeoutMs = 8_000,
}) {
  const snapshotPath = join(root, SNAPSHOT_FILE);
  const statePath = join(root, STATE_FILE);
  const prev = readJson(statePath) ?? {};
  const state = {
    since: isTime(prev.since) ? prev.since : nowMs,
    sample: validSample(prev.sample) ? prev.sample : null,
    lastAttemptMs: isTime(prev.lastAttemptMs) ? prev.lastAttemptMs : 0,
    lastFailure: typeof prev.lastFailure === "string" ? (FAILURE_CATEGORY.test(prev.lastFailure) ? prev.lastFailure : "error") : null,
    mode: typeof prev.mode === "string" ? prev.mode : null,
  };
  const transition = (mode, text) => {
    const changed = state.mode !== mode;
    state.mode = mode;
    return changed ? text : undefined;
  };

  if (existsSync(join(home, ".hermes", "btw-shadow", "muse-gap", "bsc.sqlite3"))) {
    const message = transition("btw_shadow", "blockpi-sample: btw-shadow ledger present, its exporter owns rpc-blockpi.json; not writing");
    writeJsonAtomic(statePath, state);
    return { status: "btw_shadow_active", wrote: false, message };
  }

  const key = blockpiKey(env);
  if (!key) {
    // Misconfiguration: fail loudly; without a sample the broker keeps BlockPI closed (no write needed).
    return { status: "no_key", wrote: false, message: "blockpi-sample: no BlockPI BSC URL in env (BLOCKPI_SAMPLE_URL / RPC_BLOCKPI_BSC_URL / WATCH_COIN_BSC_RPC)" };
  }

  const planExpired = Boolean(state.sample?.expires && state.sample.expires <= nowMs);
  // No package at all is just as quiet as an expired one: asked once a day (PM #95 R1 suggestion 3).
  const noPackage = Boolean(state.sample?.none);
  const sampleAge = state.sample ? nowMs - state.sample.checked : Infinity;
  const sinceAttempt = nowMs - state.lastAttemptMs;
  const due = planExpired || noPackage
    ? sinceAttempt >= EXPIRED_RECHECK_MS
    : sampleAge >= SAMPLE_EVERY_MS && (state.lastFailure == null || sinceAttempt >= RETRY_AFTER_FAILURE_MS);

  let message;
  let status = planExpired ? "plan_expired" : noPackage ? "no_package" : state.lastFailure ? "sample_failed" : "fresh";
  if (due) {
    state.lastAttemptMs = nowMs;
    try {
      const pkg = await fetchPackage(key, fetchImpl, timeoutMs);
      state.lastFailure = null;
      if (pkg.none) {
        // No package at all (e.g. after expiry): zero remaining, no plan. The broker denies BlockPI quietly.
        state.sample = { checked: nowMs, remaining: 0, total: null, expires: null, none: true };
        status = "no_package";
        message = transition("no_package", "blockpi-sample: BlockPI reports no active package; remaining set to 0");
      } else {
        state.sample = { checked: nowMs, remaining: pkg.remaining, total: pkg.total, expires: pkg.expires };
        const expired = pkg.expires <= nowMs;
        status = expired ? "plan_expired" : "sampled";
        message = expired
          ? transition("plan_expired", "blockpi-sample: package expired; asking BlockPI once a day from now on")
          : transition("ok", "blockpi-sample: package sample ok");
      }
    } catch (error) {
      const reason = failureCategory(error);
      state.lastFailure = reason;
      status = planExpired ? "plan_expired" : noPackage ? "no_package" : "sample_failed";
      // The previous sample stays in the state file only; the snapshot drops it, so BlockPI is closed until a sample
      // succeeds again (an expired or empty package needs no fresh sample to stay closed).
      message = planExpired || noPackage ? undefined : transition("failing", `blockpi-sample: package check failed (${reason}); BlockPI closed until the next successful sample`);
    }
  } else if (planExpired) {
    message = transition("plan_expired", "blockpi-sample: package expired; asking BlockPI once a day from now on");
  }

  const failing = state.lastFailure != null && !planExpired && !noPackage;
  writeJsonAtomic(snapshotPath, buildSnapshot(nowMs, state.since, failing ? null : state.sample));
  writeJsonAtomic(statePath, state);
  return { status, wrote: true, message };
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // systemd passes an absolute path through the signal-hub-current symlink.
    return realpathSync(entry) === realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMain()) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: blockpi-sample.mjs <runtime dir>");
    process.exit(2);
  }
  runBlockpiSample({ root })
    .then((out) => {
      if (out.message) console.log(out.message);
      process.exit(out.status === "no_key" ? 1 : 0);
    })
    .catch((error) => {
      console.error(`blockpi-sample: unexpected failure (${failureCategory(error)})`);
      process.exit(1);
    });
}
