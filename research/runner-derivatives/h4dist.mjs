// Distribution of the H4 inputs at 撤退 triggers (explanatory only; thresholds stay as registered).
import { readFileSync, readdirSync } from "node:fs";
const root = process.argv[2], H = 3_600_000;
const q = (a, p) => { const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; };
const oi1 = [], tk = [];
for (const f of readdirSync(`${root}/deriv`)) {
  const d = JSON.parse(readFileSync(`${root}/deriv/${f}`, "utf8"));
  for (const [t, v] of Object.entries(d.oi)) { const prev = d.oi[Number(t) - H]; if (prev) oi1.push(v / prev - 1); }
  for (const v of Object.values(d.tk)) tk.push(v);
}
console.log("all hours: OI 1h change p1/p5/p50", [0.01, 0.05, 0.5].map(p => (100 * q(oi1, p)).toFixed(1) + "%").join(" / "), " share <=-5%:", (100 * oi1.filter(x => x <= -0.05).length / oi1.length).toFixed(2) + "%");
console.log("all hours: taker ratio p1/p5/p50", [0.01, 0.05, 0.5].map(p => q(tk, p).toFixed(2)).join(" / "), " share <=0.7:", (100 * tk.filter(x => x <= 0.7).length / tk.length).toFixed(2) + "%");
