import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMarketSignalsStore } from "./market-signals.ts";
import { fetchHoldingRiskSeries, holdingBenchmarkOf, readHoldingSignalContext } from "./holding-risk-sources.ts";

const H = 3_600_000;
const dir = mkdtempSync(join(tmpdir(), "holding-risk-sources-"));
try {
  const path = join(dir, "signals.sqlite");
  assert.deepEqual(readHoldingSignalContext(path), { runner: [], equities: [], nonCoinSymbols: new Set() }, "missing file: empty boards");
  const signals = openMarketSignalsStore(path);
  signals.writeRunnerSnapshot({ hourMs: 0, computedAt: new Date(0).toISOString(), universe: 1, checks: [], coins: [{ symbol: "EXUSDT", stage: "exit" }] });
  signals.replaceSymbolClasses([
    { symbol: "EXUSDT", underlyingType: "COIN", activeUsdtPerpetual: true },
    { symbol: "NVDAUSDT", underlyingType: "EQUITY", activeUsdtPerpetual: true },
  ], 0);
  signals.writeEquitySnapshot({ hourMs: 0, computedAt: new Date(0).toISOString(), lastSession: "2026-12-09", symbols: [{ symbol: "NVDAUSDT", lastClose: 1 }] });
  signals.close();
  const context = readHoldingSignalContext(path);
  assert.deepEqual(context.runner.map(c => c.symbol), ["EXUSDT"]);
  assert.deepEqual(context.equities.map(e => e.symbol), ["NVDAUSDT"]);
  assert.deepEqual([...context.nonCoinSymbols], ["NVDAUSDT"]);
  const benchmarkOf = holdingBenchmarkOf(context);
  assert.deepEqual([benchmarkOf("EXUSDT"), benchmarkOf("NVDAUSDT")], ["BTCUSDT", "QQQUSDT"]);

  const now = Date.parse("2026-12-10T12:30:00.000Z");
  const calls = [];
  const client = {
    async getKlinesSince(symbol, interval, startTime, limit) {
      calls.push([symbol, interval, startTime, limit]);
      if (symbol === "BADUSDT") throw new Error("451");
      // Two closed hours and the one still open.
      return [10, 11, 12].map(h => [Date.parse("2026-12-10T00:00:00.000Z") + h * H, "1", "1", "1", String(h), "0", Date.parse("2026-12-10T00:00:00.000Z") + (h + 1) * H - 1]);
    },
  };
  const { series, failed } = await fetchHoldingRiskSeries(client, ["EXUSDT", "NVDAUSDT", "BADUSDT"], benchmarkOf, now);
  assert.deepEqual(failed, ["BADUSDT"]);
  assert.deepEqual([...series.keys()].sort(), ["BTCUSDT", "EXUSDT", "NVDAUSDT", "QQQUSDT"]);
  assert.deepEqual(series.get("EXUSDT").map(r => r.close), [10, 11], "the open 12:00 bar is left out");
  assert.equal(calls[0][1], "1h");
  assert.equal(calls[0][2], Date.parse("2026-12-10T12:00:00.000Z") - 721 * H, "30 days plus one hour of bars");
  assert.deepEqual((await fetchHoldingRiskSeries({}, ["EXUSDT"], benchmarkOf, now)).failed, ["BTCUSDT", "EXUSDT"]);
  console.log("ok - holding risk sources read the boards and closed hourly bars");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
