import assert from "node:assert/strict";
import {
  HOLDING_NEWS_OFFLINE_ERROR,
  HOLDING_NEWS_STALE_MS,
  holdingNewsSourceError,
} from "./holding-news-health.ts";

const now = Date.parse("2026-12-01T03:40:00.000Z");

// One failing channel: worker connected, other channels polled recently.
assert.equal(
  holdingNewsSourceError({ connected: true, lastMessageAt: now - 30_000, error: "cz MCP unavailable; persisted watermark held" }, now),
  null,
  "a single upstream channel failure must not degrade holding",
);
assert.equal(holdingNewsSourceError({ connected: true, lastMessageAt: now - HOLDING_NEWS_STALE_MS }, now), null);

// Real outages.
assert.equal(holdingNewsSourceError({ connected: false, lastMessageAt: now - 1_000 }, now), HOLDING_NEWS_OFFLINE_ERROR, "stale heartbeat or disabled worker");
assert.equal(holdingNewsSourceError({ connected: true, lastMessageAt: null }, now), HOLDING_NEWS_OFFLINE_ERROR, "never polled");
assert.equal(
  holdingNewsSourceError({ connected: true, lastMessageAt: now - HOLDING_NEWS_STALE_MS - 1 }, now),
  HOLDING_NEWS_OFFLINE_ERROR,
  "no successful channel poll for too long",
);

console.log("ok - holding news health ignores single-channel failures and flags real outages");
