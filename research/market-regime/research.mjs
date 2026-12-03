// Market-regime split of the runner signals (see PREREGISTRATION.md).
// node research.mjs <bars dir> <BTCUSDT.json>
// Bars are [openTime, open, high, low, close, quoteVolume, takerBuyQuote] per hour, as built by
// research/runner-derivatives/build_bars.py; BTCUSDT.json has the same shape.
import { readdirSync, readFileSync } from "node:fs";

const [barsDir, btcFile] = process.argv.slice(2);
const H = 3_600_000, D = 24 * H;
const SPLIT = Date.parse("2026-09-01T00:00:00Z");
const MIN_QUOTE_VOLUME = 5_000_000, MIN_BREADTH_COINS = 30;

function load(file) {
  const rows = JSON.parse(readFileSync(file, "utf8"));
  const n = rows.length;
  const s = { sym: file.split("/").pop().replace(".json", ""), n, T: new Float64Array(n), Hi: new Float64Array(n), L: new Float64Array(n), C: new Float64Array(n), QV: new Float64Array(n), run: new Int32Array(n) };
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    s.T[i] = r[0]; s.Hi[i] = r[2]; s.L[i] = r[3]; s.C[i] = r[4]; s.QV[i] = r[5];
    s.run[i] = i && r[0] === rows[i - 1][0] + H ? s.run[i - 1] + 1 : 1;
  }
  return s;
}
const maxOf = (a, f, t) => { let m = -Infinity; for (let k = f; k <= t; k++) if (a[k] > m) m = a[k]; return m; };
const minOf = (a, f, t) => { let m = Infinity; for (let k = f; k <= t; k++) if (a[k] < m) m = a[k]; return m; };
const argMax = (a, f, t) => { let m = -Infinity, j = f; for (let k = f; k <= t; k++) if (a[k] > m) { m = a[k]; j = k; } return j; };
const argMin = (a, f, t) => { let m = Infinity, j = f; for (let k = f; k <= t; k++) if (a[k] < m) { m = a[k]; j = k; } return j; };

const series = readdirSync(barsDir).filter(f => f.endsWith(".json") && !/^(BTC|ETH)USDT/.test(f)).map(f => load(`${barsDir}/${f}`));
console.log("symbols", series.length);

// ---- signals: copied unchanged from research/runner-derivatives/research.mjs
function longTrades(s, setup) {
  const out = [];
  for (let i = 0; i < s.n; i++) {
    if (s.run[i] <= 336 || !setup(s, i)) continue;
    const p = s.C[i]; let peak = p, k = i + 1, ret = null;
    for (; k < s.n && k - i <= 14 * 24 && s.T[k] === s.T[k - 1] + H; k++) {
      if (s.L[k] <= p * 0.85) { ret = -0.15; break; }
      peak = Math.max(peak, s.C[k]);
      if (s.C[k] < peak * 0.75) { ret = s.C[k] / p - 1; break; }
    }
    if (ret === null) { if (k - i <= 14 * 24) { i = k; continue; } ret = s.C[k - 1] / p - 1; }
    out.push({ sym: s.sym, t: s.T[i] + H, ret });
    i = k;
  }
  return out;
}
const runSetup = (s, i) => s.C[i] / minOf(s.L, i - 167, i) - 1 >= 0.5 && s.C[i] >= maxOf(s.Hi, i - 71, i) * 0.95;
const stairSetup = (s, i) => s.C[i] > s.C[i - 24] && s.C[i - 24] > s.C[i - 48] && s.C[i - 48] > s.C[i - 72] &&
  s.C[i] / minOf(s.L, i - 71, i) - 1 >= 0.25 && s.C[i] >= maxOf(s.Hi, i - 71, i) * 0.92;
function shortTrade(s, i, peak) {
  const p = s.C[i]; let low = p, k = i + 1, ret = null;
  for (; k < s.n && k - i <= 14 * 24 && s.T[k] === s.T[k - 1] + H; k++) {
    if (s.C[k] > peak) { ret = 1 - s.C[k] / p; break; }
    low = Math.min(low, s.C[k]);
    if (s.C[k] > low * 1.2) { ret = 1 - s.C[k] / p; break; }
  }
  if (ret === null) { if (k - i <= 14 * 24) return null; ret = 1 - s.C[k - 1] / p; }
  return { ret, k };
}
function exitTrades(s) {
  const out = [];
  for (let i = 336; i < s.n; i++) {
    if (s.run[i] <= 336) continue;
    const j = argMax(s.Hi, i - 71, i); if (j >= i) continue;
    const peak = s.Hi[j], lowIdx = argMin(s.L, j - 168, j), gain = peak / s.L[lowIdx] - 1, dd = 1 - s.C[i] / peak;
    if (gain < 1 || dd < 0.3 || s.C[i] >= minOf(s.L, i - 12, i - 1)) continue;
    const tr = shortTrade(s, i, peak);
    if (!tr) { i = s.n; continue; }
    out.push({ sym: s.sym, t: s.T[i] + H, ret: tr.ret, strong: gain >= 2 });
    i = tr.k;
  }
  return out;
}

// ---- regime at time t (a bar close)
const btcRows = JSON.parse(readFileSync(btcFile, "utf8"));
const btcClose = new Map(btcRows.map(r => [r[0] + H, r[4]]));
const dailyCloses = btcRows.filter(r => new Date(r[0]).getUTCHours() === 23).map(r => ({ at: r[0] + H, close: r[4] }));
function btcAbove50(t) {
  const price = btcClose.get(t);
  if (price === undefined) return null;
  let end = dailyCloses.length; while (end > 0 && dailyCloses[end - 1].at > t) end--;
  if (end < 50) return null;
  let sum = 0; for (let k = end - 50; k < end; k++) sum += dailyCloses[k].close;
  return price > sum / 50;
}
const breadthUp = new Map(), breadthAll = new Map();
for (const s of series) {
  const index = new Map(); for (let i = 0; i < s.n; i++) index.set(s.T[i], i);
  let lo = 0, qv = 0;
  for (let i = 0; i < s.n; i++) {
    qv += s.QV[i];
    while (s.T[lo] <= s.T[i] - D) qv -= s.QV[lo++];
    const j = index.get(s.T[i] - 168 * H);
    if (j === undefined || qv < MIN_QUOTE_VOLUME) continue;
    const t = s.T[i] + H;
    breadthAll.set(t, (breadthAll.get(t) ?? 0) + 1);
    if (s.C[i] > s.C[j]) breadthUp.set(t, (breadthUp.get(t) ?? 0) + 1);
  }
}
function breadth(t) {
  const all = breadthAll.get(t) ?? 0;
  return all >= MIN_BREADTH_COINS ? (breadthUp.get(t) ?? 0) / all : null;
}

// ---- stats
const pct = x => (x === null || Number.isNaN(x) ? "—" : `${(100 * x).toFixed(1)}%`);
function stats(trades) {
  const r = trades.map(t => t.ret), n = r.length;
  if (!n) return { n: 0 };
  const pf = rs => { const a = rs.filter(x => x > 0).reduce((p, q) => p + q, 0), b = -rs.filter(x => x <= 0).reduce((p, q) => p + q, 0); return b ? a / b : Infinity; };
  return { n, win: r.filter(x => x > 0).length / n, mean: r.reduce((a, b) => a + b, 0) / n, pf: pf(r), pfNet: pf(r.map(x => x - 0.001)) };
}
const fmt = st => st.n ? `n=${String(st.n).padStart(4)} win=${pct(st.win).padStart(6)} mean=${pct(st.mean).padStart(6)} PF=${st.pf.toFixed(2)} net PF=${st.pfNet.toFixed(2)}` : "n=   0";
function table(title, trades, group, labels) {
  console.log(`\n## ${title}`);
  const known = trades.filter(t => group(t) !== null);
  console.log(`  regime unknown: ${trades.length - known.length} of ${trades.length}`);
  for (const [label, part] of [["all", known], ["May-Aug", known.filter(t => t.t < SPLIT)], ["Sep-Nov (validation)", known.filter(t => t.t >= SPLIT)]]) {
    console.log(`  ${label}`);
    console.log(`    ${labels[0].padEnd(14)} ${fmt(stats(part.filter(t => group(t) === true)))}`);
    console.log(`    ${labels[1].padEnd(14)} ${fmt(stats(part.filter(t => group(t) === false)))}`);
  }
}

// How much of each half sits in each regime (hours), for context.
for (const [label, from, to] of [["May-Aug", Date.parse("2026-05-01T00:00:00Z"), SPLIT], ["Sep-Nov", SPLIT, Date.parse("2026-12-01T00:00:00Z")]]) {
  let up = 0, down = 0, wide = 0, narrow = 0;
  for (let t = from + H; t <= to; t += H) {
    const b = btcAbove50(t); if (b === true) up++; else if (b === false) down++;
    const w = breadth(t); if (w !== null) { if (w >= 0.5) wide++; else narrow++; }
  }
  console.log(`hours ${label}: BTC above 50d ${up}, below ${down}; breadth >=50% ${wide}, <50% ${narrow}`);
}

const runs = series.flatMap(s => longTrades(s, runSetup)), stairs = series.flatMap(s => longTrades(s, stairSetup)), exits = series.flatMap(exitTrades);
const strong = exits.filter(t => t.strong), medium = exits.filter(t => !t.strong);
const btcUp = t => btcAbove50(t.t), wide = t => { const b = breadth(t.t); return b === null ? null : b >= 0.5; };
const btcDown = t => { const b = btcAbove50(t.t); return b === null ? null : !b; };

console.log("\n# Preregistered");
table("R1 主升: BTC above vs below 50d", runs, btcUp, ["BTC above", "BTC below"]);
table("R2 主升: breadth >=50% vs <50%", runs, wide, ["breadth>=50%", "breadth<50%"]);
table("R3 撤退·强 (short): BTC below vs above 50d", strong, btcDown, ["BTC below", "BTC above"]);

console.log("\n# Reported only");
table("三日阶梯: BTC above vs below 50d", stairs, btcUp, ["BTC above", "BTC below"]);
table("三日阶梯: breadth >=50% vs <50%", stairs, wide, ["breadth>=50%", "breadth<50%"]);
table("撤退·中 (short): BTC below vs above 50d", medium, btcDown, ["BTC below", "BTC above"]);
table("撤退·强 (short): breadth <50% vs >=50%", strong, t => { const w = wide(t); return w === null ? null : !w; }, ["breadth<50%", "breadth>=50%"]);
const both = t => { const a = btcAbove50(t.t), w = breadth(t.t); return a === null || w === null ? null : a && w >= 0.5; };
table("主升: BTC above AND breadth >=50% vs the rest", runs, both, ["both", "rest"]);
