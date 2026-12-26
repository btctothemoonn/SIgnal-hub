import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAlertFlow } from "./market-alert-flow.ts";

const t0 = Date.parse("2026-12-01T08:00:00.000Z");
let seq = 0;
const alert = (symbol, minutes, { type = "volatility", side = "LONG", level = 1, changePct = 5 } = {}) => {
  const at = new Date(t0 + minutes * 60_000).toISOString();
  return { id: `a${++seq}`, symbol, type, side, level, stage: "", trigger: "", price: 1, changePct, occurredAt: at, createdAt: at };
};

test("an escalation of the same move is one wave carrying its strongest level", () => {
  const waves = buildAlertFlow([
    alert("EULUSDT", 0, { side: "SHORT", changePct: -6 }),
    alert("EULUSDT", 2, { side: "SHORT", level: 2, changePct: -9 }),
    alert("EULUSDT", 4, { side: "SHORT", level: 3, changePct: -14 }),
  ]);
  assert.equal(waves.length, 1);
  assert.deepEqual({ ...waves[0], id: undefined }, {
    id: undefined, symbol: "EULUSDT", direction: "down", level: 3, count: 3, squeeze: false,
    firstAt: t0, lastAt: t0 + 4 * 60_000, changePct: -14, choppy: false,
  });
});

test("a squeeze stays in its own neutral wave and does not merge into a bullish rally", () => {
  const waves = buildAlertFlow([
    alert("MANTRAUSDT", 0, { level: 2, changePct: 11 }),
    alert("MANTRAUSDT", 0.5, { type: "short_squeeze", level: 3, changePct: 4 }),
  ]);
  assert.equal(waves.length, 2);
  const squeezeWave = waves.find(w => w.direction === "squeeze");
  const upWave = waves.find(w => w.direction === "up");
  assert.equal(squeezeWave.count, 1);
  assert.equal(squeezeWave.level, 3);
  assert.equal(squeezeWave.squeeze, true);
  assert.equal(squeezeWave.choppy, false);
  assert.equal(upWave.count, 1);
  assert.equal(upWave.changePct, 11);
  assert.equal(upWave.squeeze, false);
});

test("a gap over an hour or a reversal starts a new wave; a quick reversal is choppy", () => {
  const waves = buildAlertFlow([
    alert("JCTUSDT", 0, { level: 3, changePct: 20 }),
    alert("JCTUSDT", 30, { side: "SHORT", level: 2, changePct: -15 }),
    alert("JCTUSDT", 300, { side: "SHORT", changePct: -5 }),
    alert("BERAUSDT", 0),
    alert("BERAUSDT", 61),
  ]);
  assert.deepEqual(waves.map(w => [w.symbol, w.direction, w.count, w.choppy]), [
    ["JCTUSDT", "down", 1, false],
    ["BERAUSDT", "up", 1, false],
    ["JCTUSDT", "down", 1, true],
    ["BERAUSDT", "up", 1, false],
    ["JCTUSDT", "up", 1, false],
  ]);
});
