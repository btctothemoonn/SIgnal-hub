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
// from BlockPI's official read-only `blockpi_packageExpiration`, called at most once an hour. A failed call keeps the
// previous sample unchanged, so the broker's existing rules still apply: a sample older than 6 h is expired and
// BlockPI is closed (fail-closed). After the package expiry the official API is asked once a day only, and the file
// keeps the old expiry so the broker answers "plan_expired" quietly instead of erroring.
//
// If the btw-shadow ledger is back (~/.hermes/btw-shadow/muse-gap/bsc.sqlite3), its own exporter owns the file and
// this sampler writes nothing. The API key is read from env (never printed): BLOCKPI_SAMPLE_URL, RPC_BLOCKPI_BSC_URL
// or the BlockPI entry of WATCH_COIN_BSC_RPC (https://bsc.blockpi.network/v1/rpc/<key>).
import { existsSync, closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad answer");
  if (body.error) {
    const code = typeof body.error.code === "number" || typeof body.error.code === "string" ? String(body.error.code) : "?";
    throw new Error(`rpc error ${code.slice(0, 12)}`);
  }
  const result = body.result;
  if (!result || typeof result !== "object" || !Array.isArray(result.details)) throw new Error("bad result");
  if (result.totalCount === 0 && result.details.length === 0) return { none: true };
  if (result.details.length !== 1) throw new Error("unexpected package count");
  const p = result.details[0];
  const total = p?.ruTotalAmount;
  const remaining = p?.ruLeftAmount;
  const expires = p?.expireTime;
  if (!isCount(total) || !isCount(remaining) || !isTime(expires) || total <= 0 || total > MAX_UNITS || remaining > total) {
    throw new Error("bad package fields");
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

/** Build the rpc-blockpi.json body (existing format) from the last good sample. */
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
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parsePackageAnswer(await res.json());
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
    lastFailure: typeof prev.lastFailure === "string" ? prev.lastFailure.slice(0, 60) : null,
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
  const sampleAge = state.sample ? nowMs - state.sample.checked : Infinity;
  const sinceAttempt = nowMs - state.lastAttemptMs;
  const due = planExpired
    ? sinceAttempt >= EXPIRED_RECHECK_MS
    : sampleAge >= SAMPLE_EVERY_MS && (state.lastFailure == null || sinceAttempt >= RETRY_AFTER_FAILURE_MS);

  let message;
  let status = planExpired ? "plan_expired" : "fresh";
  if (due) {
    state.lastAttemptMs = nowMs;
    try {
      const pkg = await fetchPackage(key, fetchImpl, timeoutMs);
      state.lastFailure = null;
      if (pkg.none) {
        // No package at all (e.g. after expiry): zero remaining, no plan. The broker denies BlockPI quietly.
        state.sample = { checked: nowMs, remaining: 0, total: null, expires: null };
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
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : String(error?.message ?? "error").slice(0, 60);
      state.lastFailure = reason;
      status = planExpired ? "plan_expired" : "sample_failed";
      // The previous sample is kept as is; it expires in the broker 6 h after it was taken (fail-closed).
      message = planExpired ? undefined : transition("failing", `blockpi-sample: package check failed (${reason}); keeping previous sample`);
    }
  } else if (planExpired) {
    message = transition("plan_expired", "blockpi-sample: package expired; asking BlockPI once a day from now on");
  }

  writeJsonAtomic(snapshotPath, buildSnapshot(nowMs, state.since, state.sample));
  writeJsonAtomic(statePath, state);
  return { status, wrote: true, message };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
      console.error(`blockpi-sample: ${String(error?.message ?? error).slice(0, 120)}`);
      process.exit(1);
    });
}
