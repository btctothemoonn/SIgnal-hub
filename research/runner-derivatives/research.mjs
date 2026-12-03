// Derivatives research for the runner board (see PREREGISTRATION.md).
// node research.mjs <dir> need  -> writes need.json (metrics days per symbol)
// node research.mjs <dir> run   -> baseline + H1..H4 tables (needs deriv/<SYM>.json from build_deriv.py)
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";

const [root, mode] = process.argv.slice(2);
const H = 3_600_000, D = 24 * H;
const SPLIT = Date.parse("2026-09-01T00:00:00Z");

function load(file) {
  const rows = JSON.parse(readFileSync(`${root}/bars/${file}`, "utf8"));
  const n = rows.length;
  const s = { sym: file.replace(".json", ""), n, T: new Float64Array(n), Hi: new Float64Array(n), L: new Float64Array(n), C: new Float64Array(n), run: new Int32Array(n) };
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    s.T[i] = r[0]; s.Hi[i] = r[2]; s.L[i] = r[3]; s.C[i] = r[4];
    s.run[i] = i && r[0] === rows[i - 1][0] + H ? s.run[i - 1] + 1 : 1;
  }
  return s;
}
const maxOf = (a, f, t) => { let m = -Infinity; for (let k = f; k <= t; k++) if (a[k] > m) m = a[k]; return m; };
const minOf = (a, f, t) => { let m = Infinity; for (let k = f; k <= t; k++) if (a[k] < m) m = a[k]; return m; };
const argMax = (a, f, t) => { let m = -Infinity, j = f; for (let k = f; k <= t; k++) if (a[k] > m) { m = a[k]; j = k; } return j; };
const argMin = (a, f, t) => { let m = Infinity, j = f; for (let k = f; k <= t; k++) if (a[k] < m) { m = a[k]; j = k; } return j; };

const subset = process.env.SUBSET ? new Set(readFileSync(process.env.SUBSET, "utf8").split("\n").filter(Boolean).map(x => `${x}.json`)) : null;
const series = readdirSync(`${root}/bars`).filter(f => f.endsWith(".json") && !/^(BTC|ETH)USDT/.test(f) && (!subset || subset.has(f))).map(load);
console.log("symbols", series.length);

// ---- baseline signals, same rules as docs/market-runners.md (sim.mjs trend7d50/trail25, sim2.mjs short)
function runTrades(s) {
  const out = [];
  for (let i = 0; i < s.n; i++) {
    if (s.run[i] <= 336) continue;
    if (!(s.C[i] / minOf(s.L, i - 167, i) - 1 >= 0.5 && s.C[i] >= maxOf(s.Hi, i - 71, i) * 0.95)) continue;
    const p = s.C[i]; let peak = p, k = i + 1, ret = null;
    for (; k < s.n && k - i <= 14 * 24 && s.T[k] === s.T[k - 1] + H; k++) {
      if (s.L[k] <= p * 0.85) { ret = -0.15; break; }
      peak = Math.max(peak, s.C[k]);
      if (s.C[k] < peak * 0.75) { ret = s.C[k] / p - 1; break; }
    }
    if (ret === null) { if (k - i <= 14 * 24) { i = k; continue; } ret = s.C[k - 1] / p - 1; }
    out.push({ sym: s.sym, i, t: s.T[i] + H, ret, hold: k - i });
    i = k;
  }
  return out;
}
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
    const fwd = i + 24 < s.n && s.T[i + 24] === s.T[i] + 24 * H ? 1 - s.C[i + 24] / s.C[i] : null;
    out.push({ sym: s.sym, i, t: s.T[i] + H, ret: tr.ret, hold: tr.k - i, gain, strong: gain >= 2, lowT: s.T[lowIdx], fwd24: fwd });
    i = tr.k;
  }
  return out;
}
// H3 price setup: 72h max close >= 2x the lowest low of the 7 days before it, close within 15% of that high.
function h3Setups(s) {
  const out = [];
  for (let i = 336; i < s.n; i++) {
    if (s.run[i] <= 336) continue;
    const j = argMax(s.C, i - 71, i), lowIdx = argMin(s.L, j - 168, j);
    if (s.C[j] / s.L[lowIdx] < 2 || s.C[i] < s.C[j] * 0.85) continue;
    out.push({ i, j, lowIdx });
  }
  return out;
}

const days = (fromMs, toMs) => { const out = []; for (let d = Math.floor(fromMs / D) * D; d <= toMs; d += D) out.push(new Date(d).toISOString().slice(0, 10)); return out; };

if (mode === "need") {
  const need = {};
  let nRun = 0, nExit = 0, nSetup = 0;
  for (const s of series) {
    const set = new Set();
    for (const tr of runTrades(s)) { nRun++; for (const d of days(tr.t - 24 * H, tr.t)) set.add(d); }
    for (const tr of exitTrades(s)) { nExit++; for (const d of days(tr.lowT, tr.t)) set.add(d); }
    for (const st of h3Setups(s)) { nSetup++; for (const d of days(s.T[st.lowIdx], s.T[st.i] + H)) set.add(d); }
    if (set.size) need[s.sym] = [...set].sort();
  }
  writeFileSync(`${root}/need.json`, JSON.stringify(need));
  console.log({ symbols: Object.keys(need).length, days: Object.values(need).reduce((a, b) => a + b.length, 0), nRun, nExit, nSetup });
  process.exit(0);
}

// ---- run
const deriv = {};
for (const s of series) {
  const f = `${root}/deriv/${s.sym}.json`;
  if (existsSync(f)) deriv[s.sym] = JSON.parse(readFileSync(f, "utf8"));
}
const oiAt = (sym, ms) => deriv[sym]?.oi[ms] ?? null;
const takerAt = (sym, ms) => deriv[sym]?.tk[ms] ?? null; // median of the 12 five-minute ratios ending at ms
function fundingAt(sym, ms) {
  const fr = deriv[sym]?.fr; if (!fr?.length) return null;
  let lo = 0, hi = fr.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (fr[mid][0] <= ms) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans < 0 ? null : fr[ans][1];
}
function oiPeak(sym, fromMs, toMs) {
  let m = null;
  for (let t = Math.ceil(fromMs / H) * H; t <= toMs; t += H) { const v = oiAt(sym, t); if (v !== null && (m === null || v > m)) m = v; }
  return m;
}

const pct = x => (x === null || Number.isNaN(x) ? "—" : `${(100 * x).toFixed(1)}%`);
function stats(trades) {
  const r = trades.map(t => t.ret), n = r.length;
  if (!n) return { n: 0 };
  const w = r.filter(x => x > 0);
  const pf = (rs) => { const a = rs.filter(x => x > 0).reduce((p, q) => p + q, 0), b = -rs.filter(x => x <= 0).reduce((p, q) => p + q, 0); return b ? a / b : Infinity; };
  return { n, win: w.length / n, mean: r.reduce((a, b) => a + b, 0) / n, pf: pf(r), pfNet: pf(r.map(x => x - 0.001)) };
}
const fmt = st => st.n ? `n=${String(st.n).padStart(4)} win=${pct(st.win).padStart(6)} mean=${pct(st.mean).padStart(6)} PF=${st.pf.toFixed(2)} net PF=${st.pfNet.toFixed(2)}` : "n=   0";
function table(title, trades, inGroup, note = "") {
  console.log(`\n## ${title}${note ? `  (${note})` : ""}`);
  const known = trades.filter(t => inGroup(t) !== null);
  console.log(`  missing derivatives data: ${trades.length - known.length} of ${trades.length}`);
  for (const [label, part] of [["all", known], ["May-Aug", known.filter(t => t.t < SPLIT)], ["Sep-Nov (validation)", known.filter(t => t.t >= SPLIT)]]) {
    console.log(`  ${label}`);
    console.log(`    signal   ${fmt(stats(part.filter(t => inGroup(t) === true)))}`);
    console.log(`    control  ${fmt(stats(part.filter(t => inGroup(t) === false)))}`);
  }
}

// 三日阶梯 (启动观察) with the same long management as 主升.
function staircaseTrades(s) {
  const out = [];
  for (let i = 0; i < s.n; i++) {
    if (s.run[i] <= 336) continue;
    if (!(s.C[i] > s.C[i - 24] && s.C[i - 24] > s.C[i - 48] && s.C[i - 48] > s.C[i - 72] && s.C[i] / minOf(s.L, i - 71, i) - 1 >= 0.25 && s.C[i] >= maxOf(s.Hi, i - 71, i) * 0.92)) continue;
    const p = s.C[i]; let peak = p, k = i + 1, ret = null;
    for (; k < s.n && k - i <= 14 * 24 && s.T[k] === s.T[k - 1] + H; k++) {
      if (s.L[k] <= p * 0.85) { ret = -0.15; break; }
      peak = Math.max(peak, s.C[k]);
      if (s.C[k] < peak * 0.75) { ret = s.C[k] / p - 1; break; }
    }
    if (ret === null) { if (k - i <= 14 * 24) { i = k; continue; } ret = s.C[k - 1] / p - 1; }
    out.push({ t: s.T[i] + H, ret });
    i = k;
  }
  return out;
}
const runs = series.flatMap(runTrades), exits = series.flatMap(exitTrades), stairs = series.flatMap(staircaseTrades);
console.log("# Baseline by period (all / May-Aug / Sep-Nov)");
for (const [label, rows] of [["主升", runs], ["三日阶梯", stairs], ["撤退 强", exits.filter(t => t.strong)], ["撤退 中", exits.filter(t => !t.strong)]]) {
  console.log(`  ${label.padEnd(8)} ${fmt(stats(rows))} | ${fmt(stats(rows.filter(t => t.t < SPLIT)))} | ${fmt(stats(rows.filter(t => t.t >= SPLIT)))}`);
}
console.log("# Baseline (should match docs/market-runners.md)");
console.log(`  主升          ${fmt(stats(runs))}`);
console.log(`  撤退 ≥100%    ${fmt(stats(exits))}`);
console.log(`  撤退 强 ≥200% ${fmt(stats(exits.filter(t => t.strong)))}`);
console.log(`  撤退 中       ${fmt(stats(exits.filter(t => !t.strong)))}`);

for (const t of runs) {
  const now = oiAt(t.sym, t.t), before = oiAt(t.sym, t.t - 24 * H);
  t.oi24 = now !== null && before ? now / before - 1 : null;
  t.fr8 = fundingAt(t.sym, t.t);
}
table("H1 主升：OI 24h >0 且资金费 ≤0", runs, t => (t.oi24 === null || t.fr8 === null ? null : t.oi24 > 0 && t.fr8 <= 0), "signal better = adopt label");
table("H2 主升：资金费 ≥0.03% 且 OI 24h ≥+50%", runs, t => (t.oi24 === null || t.fr8 === null ? null : t.fr8 >= 0.0003 && t.oi24 >= 0.5), "signal worse = adopt downgrade");

for (const t of exits) {
  const now = oiAt(t.sym, t.t), before = oiAt(t.sym, t.t - H), tk = takerAt(t.sym, t.t), pk = oiPeak(t.sym, t.lowT, t.t);
  t.oi1 = now !== null && before ? now / before - 1 : null;
  t.tk = tk;
  t.oiDd = now !== null && pk ? 1 - now / pk : null;
}
table("H3b 中档撤退：OI 较峰值回落 ≥20%", exits.filter(t => !t.strong), t => (t.oiDd === null ? null : t.oiDd >= 0.2), "signal better = usable filter");
table("H4 撤退：OI 1h ≤-5% 且主动买卖比 ≤0.7", exits, t => (t.oi1 === null || t.tk === null ? null : t.oi1 <= -0.05 && t.tk <= 0.7), "signal better = continuation");
console.log("\n  H4 forward 24h short-side return (mean):");
for (const [label, part] of [["all", exits], ["May-Aug", exits.filter(t => t.t < SPLIT)], ["Sep-Nov", exits.filter(t => t.t >= SPLIT)]]) {
  const g = (b) => part.filter(t => t.oi1 !== null && t.tk !== null && (t.oi1 <= -0.05 && t.tk <= 0.7) === b && t.fwd24 !== null).map(t => t.fwd24);
  const m = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  console.log(`    ${label.padEnd(8)} signal n=${g(true).length} ${pct(m(g(true)))}  control n=${g(false).length} ${pct(m(g(false)))}`);
}

// H3a: price still near the high but OI already 20% off its peak since the run started.
const h3 = [];
for (const s of series) {
  let busyUntil = -1, lastLow = -1;
  for (const st of h3Setups(s)) {
    if (st.i <= busyUntil || st.lowIdx === lastLow) continue;
    const t = s.T[st.i] + H, now = oiAt(s.sym, t), pk = oiPeak(s.sym, s.T[st.lowIdx], t);
    if (now === null || !pk || now > pk * 0.8) continue;
    const tr = shortTrade(s, st.i, maxOf(s.Hi, st.i - 71, st.i)); // stop: a close above the 72h high, as for 撤退
    if (!tr) continue;
    const later = exits.find(e => e.sym === s.sym && e.t > t && e.t - t <= 14 * D);
    h3.push({ sym: s.sym, t, ret: tr.ret, leadH: later ? (later.t - t) / H : null, laterRet: later?.ret ?? null, priceEdge: later ? s.C[st.i] / s.C[later.i] - 1 : null });
    busyUntil = tr.k; lastLow = st.lowIdx;
  }
}
console.log("\n## H3a 高位 OI 回落 ≥20% 提前做空（撤退规则管理）");
for (const [label, part] of [["all", h3], ["May-Aug", h3.filter(t => t.t < SPLIT)], ["Sep-Nov (validation)", h3.filter(t => t.t >= SPLIT)]]) {
  const paired = part.filter(t => t.leadH !== null);
  const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
  console.log(`  ${label}: H3a ${fmt(stats(part))}`);
  console.log(`    later 撤退 signal within 14d: ${paired.length}; median lead ${paired.length ? paired.map(t => t.leadH).sort((a, b) => a - b)[paired.length >> 1] : "—"}h; mean entry price edge ${pct(avg(paired.map(t => t.priceEdge)))}; those 撤退 trades ${fmt(stats(paired.map(t => ({ ret: t.laterRet }))))}`);
}
console.log(`  baseline 撤退 for comparison: all ${fmt(stats(exits))}; validation ${fmt(stats(exits.filter(t => t.t >= SPLIT)))}`);
