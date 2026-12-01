import assert from "node:assert/strict";
import { buildCardRows, eventTime, getCardChart, isSpecialAlert } from "./market-signal-card-model.ts";

const now = Date.UTC(2026, 10, 20, 4);
const ago = minutes => now - minutes * 60_000;
const iso = ms => new Date(ms).toISOString();
function alert(symbol, minutes, values = {}) {
  return {
    id: symbol + "-" + minutes, symbol, type: "volatility", side: "LONG", level: 1,
    createdAt: iso(ago(minutes)), occurredAt: iso(ago(minutes + 1)),
    price: 1.2, trigger: "A趋势·实时", volumeRatio: 5, metrics: {}, ...values,
  };
}

const megaEarly = alert("MEGAUSDT", 14, {
  side: "SHORT", trigger: "B加速·实时", price: 0.05484, changePct: -3.72,
  volumeRatio: 136.77, metrics: { strengthPct: 5.1273 },
});
const megaUpgrade = alert("MEGAUSDT", 10, { side: "SHORT", level: 2, price: 0.05039, changePct: -12.04 });
const megaNormal = alert("MEGAUSDT", 2);
const up = alert("UPUSDT", 28, { level: 3 });

const atThreshold = { ...megaEarly, trigger: "A趋势实时+B加速确认", metrics: { strengthPct: 5 }, volumeRatio: 20 };
assert.ok(isSpecialAlert(atThreshold));
for (const override of [
  { metrics: {} }, { metrics: { strengthPct: 4.999 } }, { metrics: { strengthPct: Infinity } },
  { volumeRatio: 19.99 }, { volumeRatio: null }, { trigger: "D先行·实时" }, { side: null },
]) assert.equal(isSpecialAlert({ ...atThreshold, ...override }), false);

const data = {
  events: [
    megaEarly, megaNormal, megaUpgrade, up,
    alert("OLDUSDT", 61, { level: 3 }), alert("FUTUREUSDT", -1, { level: 3 }),
    alert("OTHERUSDT", 8, { level: 3 }), alert("ORDINARYUSDT", 1),
  ],
  searchSymbols: ["MEGAUSDT", "UPUSDT", "OLDUSDT", "FUTUREUSDT", "ORDINARYUSDT"],
};
const rows = buildCardRows(data, { startMs: ago(60), endMs: now });
// Out-of-window, future, unlisted and ordinary-only symbols open no card.
assert.deepEqual(rows.map(row => row.symbol), ["MEGAUSDT", "UPUSDT"]);
const mega = rows[0];
assert.equal(mega.focus, megaUpgrade);
assert.equal(mega.latestAt, eventTime(megaUpgrade), "ordinary events cannot reorder focused cards");
assert.deepEqual(mega.events, [megaNormal, megaUpgrade, megaEarly], "early crash and upgrade share a timeline");
const earlyOnly = buildCardRows(data, { startMs: ago(18), endMs: ago(12) });
assert.equal(earlyOnly.find(row => row.symbol === "MEGAUSDT").focus, megaEarly);

// A four-hour window ends at the last closed five-minute boundary. Missing slots keep their position.
const chart = getCardChart([245, 240, 70, 5, 2, 0].map(minutes => ({ at: ago(minutes) })), now + 170_000, mega);
assert.equal(chart.startMs, ago(240));
assert.equal(chart.endMs, now);
assert.deepEqual(chart.bars.map(bar => bar.at), [ago(240), ago(70), ago(5)]);
const allSlots = Array.from({ length: 49 }, (_, i) => ({ at: ago(240 - i * 5) }));
assert.equal(getCardChart(allSlots, now, mega).bars.length, 48);
assert.equal(chart.marks[0].at, eventTime(megaUpgrade));
assert.ok(chart.marks.some(mark => mark.at === eventTime(megaEarly) && mark.kind === "down"));
assert.ok(chart.marks.some(mark => mark.at === eventTime(megaNormal) && mark.kind === "up"));
console.log("ok - equity cards, upgrades and card chart context");
