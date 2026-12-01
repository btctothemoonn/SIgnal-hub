import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RULES, buildRunnerSnapshot, classifyRunner } from "./market-runners.ts";

const H = 3_600_000;
const origin = Date.UTC(2026, 10, 1);
/** Hourly bars from a list of closes; the first bar opens at `origin`. */
const series = (closes, extra = () => ({})) => closes.map((close, i) => ({ hourMs: origin + i * H, close, oiValue: null, funding: null, ...extra(i) }));
const flat = (n, value = 1) => Array.from({ length: n }, () => value);
const ramp = (n, from, to) => Array.from({ length: n }, (_, i) => from + (to - from) * (i + 1) / n);

test("a +100% climb that stays near its high is a running run with a 25% trail", () => {
  const closes = [...flat(200), ...ramp(48, 1, 2), ...flat(10, 1.95)];
  const coin = classifyRunner("RUNUSDT", series(closes));
  assert.equal(coin?.stage, "running");
  assert.equal(coin.base, 1);
  assert.equal(coin.peak, 2);
  assert.equal(coin.trail, 1.5);
  assert.equal(coin.price, 1.95);
  assert.equal(coin.gainPct, 95);
  assert.equal(coin.drawdownPct, 2.5);
  // The peak is the last ramp bar; times are bar close times.
  assert.equal(coin.peakAt, origin + 248 * H);
  assert.equal(coin.asOfMs, origin + closes.length * H);
  assert.equal(coin.spark.length, RUNNER_RULES.sparkHours);
  assert.equal(coin.sparkStartMs, coin.asOfMs - (RUNNER_RULES.sparkHours - 1) * H);
  // The run started at the first hour that was +50% and within 5% of the 72h high.
  assert.ok(coin.startedAt > origin + 200 * H && coin.startedAt < coin.peakAt);
});

test("a run 15% below its peak is topping, and below the trail it leaves the board", () => {
  const climb = [...flat(200), ...ramp(48, 1, 2)];
  assert.equal(classifyRunner("TOPUSDT", series([...climb, ...flat(5, 1.66)]))?.stage, "topping");
  // 1.45 is below the 1.5 trail. The pump is +100%, but 27.5% off the peak is short of the 30% exit.
  assert.equal(classifyRunner("TOPUSDT", series([...climb, ...flat(5, 1.45)])), null);
});

test("a run keeps the peak it set days ago instead of restarting", () => {
  // Peak at 3.0, then 4 days of drifting 12% lower: still running from the original base and peak.
  const closes = [...flat(200), ...ramp(48, 1, 3), ...ramp(96, 3, 2.64)];
  const coin = classifyRunner("LONGUSDT", series(closes));
  assert.equal(coin?.stage, "running");
  assert.equal(coin.peak, 3);
  assert.equal(coin.base, 1);
  assert.equal(coin.trail, 2.25);
});

test("a pump of at least 100% that breaks down 30% is an exit; 200% marks it strong", () => {
  const medium = classifyRunner("EXITUSDT", series([...flat(210), ...ramp(24, 1, 2), ...flat(12, 1.6), 1.3, 1.29]));
  assert.equal(medium?.stage, "exit");
  assert.equal(medium.strength, "medium");
  assert.equal(medium.peak, 2);
  assert.equal(medium.base, 1);
  assert.equal(medium.pumpPct, 100);
  assert.equal(medium.triggerPrice, 1.3);
  assert.equal(medium.triggeredAt, origin + 247 * H);
  assert.equal(medium.drawdownPct, 35.5);

  const strong = classifyRunner("EXITUSDT", series([...flat(210), ...ramp(24, 1, 3), ...flat(12, 2.4), 2.0]));
  assert.equal(strong?.stage, "exit");
  assert.equal(strong.strength, "strong");
});

test("an exit needs a large pump and a fresh breakdown, expires after 72h, and is cancelled by a new high", () => {
  // +60% pump falling 35% is not an exit.
  assert.equal(classifyRunner("SMALLUSDT", series([...flat(210), ...ramp(24, 1, 1.6), ...flat(12, 1.2), 1.04])), null);
  const exitBars = [...flat(210), ...ramp(24, 1, 2), ...flat(12, 1.6), 1.3];
  assert.equal(classifyRunner("OLDUSDT", series([...exitBars, ...flat(72, 1.25)]))?.stage, "exit");
  assert.equal(classifyRunner("OLDUSDT", series([...exitBars, ...flat(73, 1.25)])), null);
  const reclaimed = classifyRunner("BACKUSDT", series([...exitBars, 1.5, 2.1]));
  assert.notEqual(reclaimed?.stage, "exit");
});

test("three rising daily closes and +25% over 72h is a watch", () => {
  const closes = [...flat(200), ...ramp(24, 1, 1.05), ...ramp(24, 1.05, 1.15), ...ramp(24, 1.15, 1.3)];
  const coin = classifyRunner("WATCHUSDT", series(closes));
  assert.equal(coin?.stage, "watch");
  assert.ok(Math.abs(coin.gain3dPct - 29.73) < 0.01, String(coin.gain3dPct));
  // A flat series is in no stage.
  assert.equal(classifyRunner("FLATUSDT", series(flat(300))), null);
});

test("only the contiguous tail is used, and short history is not classified", () => {
  const closes = [...flat(200), ...ramp(48, 1, 2), ...flat(10, 1.95)];
  const bars = series(closes);
  assert.equal(classifyRunner("GAPUSDT", bars.filter((_, i) => i !== 100)), null);
  assert.equal(classifyRunner("SHORTUSDT", bars.slice(-239)), null);
});

test("OI change and the latest funding come from the newest bars", () => {
  const closes = [...flat(200), ...ramp(48, 1, 2), ...flat(10, 1.95)];
  const coin = classifyRunner("OIUSDT", series(closes, i => ({
    oiValue: i === closes.length - 1 ? 150 : i === closes.length - 25 ? 100 : null,
    funding: i === closes.length - 3 ? -0.0005 : null,
  })));
  assert.equal(coin.oi24Pct, 50);
  assert.equal(coin.funding, -0.0005);
});

test("the snapshot ignores coins without the latest hour and orders exits first", () => {
  const map = new Map([
    ["RUNUSDT", series([...flat(200), ...ramp(48, 1, 2), ...flat(10, 1.95)])],
    ["EXITUSDT", series([...flat(222), ...ramp(24, 1, 3), ...flat(11, 2.4), 2.0])],
    ["STALEUSDT", series([...flat(200), ...ramp(48, 1, 2), ...flat(9, 1.95)])],
    ["FLATUSDT", series(flat(258))],
  ]);
  const snapshot = buildRunnerSnapshot(map, origin + 300 * H);
  assert.equal(snapshot.hourMs, origin + 257 * H);
  assert.equal(snapshot.universe, 3);
  assert.deepEqual(snapshot.coins.map(coin => [coin.symbol, coin.stage]), [["EXITUSDT", "exit"], ["RUNUSDT", "running"]]);
  assert.equal(buildRunnerSnapshot(new Map(), 0), null);
});
