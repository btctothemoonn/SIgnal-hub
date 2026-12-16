// Both workers share the HK database. Join on mined Transfer identities, never a symbol,
// amount, address alone or an event id (a late origin keeps the original batch id).
import type { DatabaseSync } from "node:sqlite";
import type { ProbeCase, ProbeTransferEvidence } from "./altcoin-probe-types.ts";
import type { OnchainEvent } from "./onchain-scan-types.ts";
import { short } from "./altcoin-probe-trace.ts";

function tokens(n: number) {
  return n >= 10_000 ? `${Number((n / 10_000).toFixed(4))} 万` : String(Number(n.toFixed(4)));
}

export function linkDispersals(db: DatabaseSync, card: ProbeCase): ProbeCase {
  if (card.tag !== "提币新地址" && card.tag !== "大额转入") return card;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='onchain_scan_events'").get()) return card;
  const origins = new Map<string, ProbeTransferEvidence>(card.path.flatMap(leg => (leg.transfers ?? [])
    .filter(t => !t.chain || t.chain === card.chain)
    .map(t => [`${t.tx.toLowerCase()}:${t.logIndex}`, t] as const)));
  if (!origins.size) return card;
  // Include archived events beyond the UI's first 40. A matching batch must have been updated
  // since the earliest receipt, except for clock skew between the compute node and the chain.
  const since = Array.from(origins.values()).reduce((min, t) => Math.min(min, t.atMs), Infinity) - 3600_000;
  const events = db.prepare(`SELECT json FROM onchain_scan_events WHERE kind='dispersal'
    AND chain=? AND updated_ms>=? AND lower(json_extract(json,'$.contract'))=? ORDER BY updated_ms DESC, event_id`)
    .all(card.chain, since, card.contract.toLowerCase());
  const dispersals: NonNullable<ProbeCase["dispersals"]> = [];
  for (const row of events) {
    const { id, facts: f } = JSON.parse(String(row.json)) as OnchainEvent;
    if (typeof f.originTx !== "string" || typeof f.originLog !== "number" || !Number.isSafeInteger(f.originLog)
      || typeof f.distributed !== "number" || typeof f.recipients !== "number" || !f.recipients) continue;
    const key = `${f.originTx.toLowerCase()}:${f.originLog}`;
    const origin = origins.get(key);
    if (!origin || origin.to.toLowerCase() !== String(f.source).toLowerCase()) continue;
    origins.delete(key);
    dispersals.push({ eventId: id, originTx: origin.tx, originLog: origin.logIndex, source: origin.to,
      recipients: f.recipients, distributed: f.distributed, remaining: typeof f.remaining === "number" ? f.remaining : null });
  }
  // Keep an AI explanation only while it describes exactly this version of the evidence.
  dispersals.sort((a, b) => a.eventId.localeCompare(b.eventId));
  if (!dispersals.length || JSON.stringify(card.dispersals) === JSON.stringify(dispersals)) return card;
  return dispersalRule(card, dispersals);
}

type Dispersals = NonNullable<ProbeCase["dispersals"]>;

// Numeric claims are generated from the ledger. Accept a model repeating the exact
// short summary, but never admit a number merely because it appears somewhere in the facts.
function shortSummary(d: Dispersals[number]) {
  return `已分发 ${tokens(d.distributed)} 枚，${d.remaining === null ? "余额待核实" : `余 ${tokens(d.remaining)} 枚`}`;
}

export function validDispersalText(dispersals: Dispersals, text: Pick<ProbeCase, "verdict" | "why" | "next">) {
  const qualitative = (s: string) => !/[\p{N}零〇十百千万亿兆拾佰仟萬億壹贰叁肆伍陆柒捌玖枚]|[一二三四五六七八九两]+(?:点|个|币|元|成|倍|笔)|囤币|新地址/u.test(s.normalize("NFKC"));
  if (![...text.why, ...text.next].every(qualitative)) return false;
  if (qualitative(text.verdict)) return true;
  const compact = (s: string) => s.normalize("NFKC").replace(/[\s枚]/g, "");
  return dispersals.length === 1 && compact(text.verdict) === compact(shortSummary(dispersals[0]));
}

export function dispersalRule(card: ProbeCase, dispersals: Dispersals): ProbeCase {
  const amount = dispersals.reduce((sum, d) => sum + d.distributed, 0);
  const lines = dispersals.map(d => `${short(d.source)} 向 ${d.recipients} 个地址${shortSummary(d)}`);
  const originLabels = [...new Set(card.path.map(p => p.from))].join("/");
  const withdrawal = card.withdrawal ?? card.tag === "提币新地址";
  const history = withdrawal ? `从 ${originLabels} 提出` : "收到";
  const headline = `${history} ${tokens(card.amountTokens)} 枚，后续批量分发 ${tokens(amount)} 枚`;
  return {
    ...card, tag: "大额转入", withdrawal, dispersals, headline, detail: lines.join("；"),
    stats: card.stats.map((s, i) => {
      if (i === 0) return { ...s, value: tokens(card.amountTokens) + " 枚" };
      if (i === 1) return { label: "已分发", value: tokens(amount) + " 枚", sub: "后续流水，不累加到提币额", tone: "info" };
      return s;
    }),
    verdictSource: "rule", verdict: lines.join("；"),
    why: [...lines, "源地址余额按本批期间观察到的全部收支估算，分发用途待核实", ...(originLabels.includes("跨链推断") ? [`来源含跨链推断，身份待核实（${originLabels}）`] : [])],
    next: ["观察子钱包后续转账、兑换及回流交易所的情况", "跟踪源地址是否继续分发"],
  };
}
