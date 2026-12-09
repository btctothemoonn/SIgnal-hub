// 山寨尽调 rule engine: turn a window of large token transfers into "who moved coins where".
// Pure functions only; the worker feeds transfers + a LabelLookup and renders the result into a ProbeCase.
import type { EntityRole, LabelLookup, ProbeChain, ProbeEntity, ProbePathRow } from "./altcoin-probe-types.ts";

export type ProbeTransfer = { atMs: number; from: string; to: string; amount: number; tx: string };

export const TRACE_RULES = {
  /** An address that forwards at least this share of what it received to one exchange is that exchange's deposit address. */
  depositForwardShare: 0.8,
  /** ...within this long after receiving. Exchanges sweep deposits in minutes to hours. */
  depositSweepMs: 6 * 3600_000,
  /** An unlabelled address that passes on at least this share of its inflow, and keeps nothing, is a relay (中转). */
  relayShare: 0.9,
  maxHops: 4,
} as const;

export type NodeKind = "source" | "relay" | "deposit" | "exchange" | "sink";

export type TraceNode = { address: string; kind: NodeKind; entity: ProbeEntity | null; exchange: string | null; inflow: number; outflow: number };

export type ExchangeFlow = {
  exchange: string;
  sources: string[];          // origin addresses (multisig / whale) that the coins came from
  amount: number;             // tokens that landed in the exchange hot wallet(s) from those sources
  firstMs: number;
  lastMs: number;
  depositAddresses: string[];
  hops: number;               // longest source → exchange hop count
};

export type TraceResult = {
  nodes: Map<string, TraceNode>;
  flows: ExchangeFlow[];      // biggest first
  withdrawals: { exchange: string; to: string; amount: number; atMs: number; newWallet: boolean }[];
  path: ProbePathRow[];
};

const lc = (a: string) => a.toLowerCase();
export const short = (a: string) => a.slice(0, 6);
export function wan(n: number) {
  if (n >= 1e8) return `${(n / 1e8).toFixed(2).replace(/\.?0+$/, "")} 亿`;
  return `${Math.round(n / 1e4)} 万`;
}

const EXCHANGE_ROLES: ReadonlySet<EntityRole> = new Set(["exchange_hot"]);

export function traceTransfers(chain: ProbeChain, transfers: readonly ProbeTransfer[], lookup: LabelLookup): TraceResult {
  const sorted = [...transfers].sort((a, b) => a.atMs - b.atMs).map((t) => ({ ...t, from: lc(t.from), to: lc(t.to) }));
  const nodes = new Map<string, TraceNode>();
  const node = (address: string) => {
    let n = nodes.get(address);
    if (!n) {
      const entity = lookup(chain, address);
      n = { address, kind: "sink", entity, exchange: entity && EXCHANGE_ROLES.has(entity.role) ? entity.exchange ?? entity.label : null, inflow: 0, outflow: 0 };
      if (n.exchange) n.kind = "exchange";
      nodes.set(address, n);
    }
    return n;
  };
  for (const t of sorted) {
    node(t.from).outflow += t.amount;
    node(t.to).inflow += t.amount;
  }

  // Deposit addresses: labelled ones, or ones that sweep most of what they got into a single exchange soon after.
  for (const n of nodes.values()) {
    if (n.kind === "exchange") continue;
    if (n.entity?.role === "exchange_deposit") { n.kind = "deposit"; n.exchange = n.entity.exchange ?? n.entity.label; continue; }
    if (n.inflow <= 0) continue;
    const byExchange = new Map<string, number>();
    const firstIn = sorted.find((t) => t.to === n.address)?.atMs ?? 0;
    for (const t of sorted) {
      if (t.from !== n.address || t.atMs - firstIn > TRACE_RULES.depositSweepMs) continue;
      const ex = nodes.get(t.to)?.kind === "exchange" ? nodes.get(t.to)!.exchange! : null;
      if (ex) byExchange.set(ex, (byExchange.get(ex) ?? 0) + t.amount);
    }
    for (const [ex, amt] of byExchange) {
      if (amt >= n.inflow * TRACE_RULES.depositForwardShare) { n.kind = "deposit"; n.exchange = ex; }
    }
  }
  // Relays: unlabelled pass-through addresses. Sources: everything that mainly sends and is not an exchange/deposit.
  for (const n of nodes.values()) {
    if (n.kind !== "sink") continue;
    const known = n.entity && n.entity.role !== "unknown" && n.entity.role !== "new_wallet";
    if (!known && n.inflow > 0 && n.outflow >= n.inflow * TRACE_RULES.relayShare) n.kind = "relay";
    else if (n.outflow > n.inflow) n.kind = "source";
  }

  // Walk each source forward (≤ maxHops) and credit what reaches an exchange back to that source.
  const out = new Map<string, ProbeTransfer[]>();
  for (const t of sorted) (out.get(t.from) ?? out.set(t.from, []).get(t.from)!).push(t);
  const flowsByKey = new Map<string, ExchangeFlow>();
  for (const src of nodes.values()) {
    if (src.kind !== "source") continue;
    const visit = (addr: string, depth: number, share: number, seen: Set<string>) => {
      if (depth > TRACE_RULES.maxHops) return;
      const n = nodes.get(addr)!;
      const sends = out.get(addr) ?? [];
      const total = sends.reduce((s, t) => s + t.amount, 0);
      for (const t of sends) {
        if (seen.has(t.to)) continue;
        const to = nodes.get(t.to)!;
        // Fraction of this hop attributable to `src`: our share of the sender's inflow (sources own all of theirs).
        const part = (addr === src.address ? 1 : share) * t.amount;
        if (to.kind === "exchange") {
          const ex = to.exchange!;
          const key = `${src.address}|${ex}`;
          const f = flowsByKey.get(key) ?? { exchange: ex, sources: [src.address], amount: 0, firstMs: t.atMs, lastMs: t.atMs, depositAddresses: [], hops: 0 };
          f.amount += part; f.firstMs = Math.min(f.firstMs, t.atMs); f.lastMs = Math.max(f.lastMs, t.atMs); f.hops = Math.max(f.hops, depth + 1);
          if (n.kind === "deposit" && !f.depositAddresses.includes(addr)) f.depositAddresses.push(addr);
          flowsByKey.set(key, f);
        } else if (to.kind === "relay" || to.kind === "deposit") {
          const toIn = to.inflow || total || 1;
          visit(t.to, depth + 1, part / toIn, new Set([...seen, t.to]));
        }
      }
    };
    visit(src.address, 0, 1, new Set([src.address]));
  }
  // Merge sources that feed the same exchange through shared relays (e.g. two multisigs → one 中转).
  const merged = new Map<string, ExchangeFlow>();
  for (const f of flowsByKey.values()) {
    const relayKey = `${f.exchange}|${[...f.depositAddresses].sort().join(",")}`;
    const hit = [...merged.values()].find((m) => m.exchange === f.exchange && m.depositAddresses.some((d) => f.depositAddresses.includes(d)));
    if (hit) {
      hit.sources.push(...f.sources); hit.amount += f.amount; hit.firstMs = Math.min(hit.firstMs, f.firstMs); hit.lastMs = Math.max(hit.lastMs, f.lastMs);
      hit.hops = Math.max(hit.hops, f.hops);
      for (const d of f.depositAddresses) if (!hit.depositAddresses.includes(d)) hit.depositAddresses.push(d);
    } else merged.set(relayKey, { ...f, sources: [...f.sources], depositAddresses: [...f.depositAddresses] });
  }
  const flows = [...merged.values()].sort((a, b) => b.amount - a.amount);

  const withdrawals = sorted
    .filter((t) => nodes.get(t.from)?.kind === "exchange" && nodes.get(t.to)?.kind !== "exchange")
    .map((t) => ({ exchange: nodes.get(t.from)!.exchange!, to: t.to, amount: t.amount, atMs: t.atMs, newWallet: nodes.get(t.to)?.entity?.role === "new_wallet" }));

  return { nodes, flows, withdrawals, path: buildPath(sorted, nodes, flows[0] ?? null) };
}

function name(n: TraceNode) {
  if (n.kind === "exchange") return n.entity?.label ?? n.exchange ?? short(n.address);
  if (n.entity?.role === "multisig" || n.entity?.role === "project") return `${n.entity.role === "project" ? "项目方" : "多签"} ${short(n.address)}`;
  if (n.entity && n.entity.role !== "unknown") return n.entity.label;
  if (n.kind === "relay") return `中转 ${short(n.address)}`;
  if (n.kind === "deposit") return `充值地址 ${short(n.address)}`;
  return short(n.address);
}

/** The 资金路径 table for the main flow: each source hop listed, fan-outs and sweeps grouped into one row each. */
export function buildPath(transfers: readonly ProbeTransfer[], nodes: ReadonlyMap<string, TraceNode>, flow: ExchangeFlow | null): ProbePathRow[] {
  if (!flow) return [];
  const rows: ProbePathRow[] = [];
  const srcs = new Set(flow.sources);
  const deposits = new Set(flow.depositAddresses);
  const relays = new Set<string>();
  for (const t of transfers) if (srcs.has(t.from) && nodes.get(t.to)?.kind === "relay") relays.add(t.to);
  for (const t of transfers) {
    if (!srcs.has(t.from)) continue;
    const to = nodes.get(t.to)!;
    if (to.kind !== "relay" && to.kind !== "deposit" && to.kind !== "exchange") continue;
    rows.push({ fromMs: t.atMs, toMs: t.atMs, from: name(nodes.get(t.from)!), to: name(to), amount: t.amount, amountText: wan(t.amount), highlight: to.kind === "exchange" });
  }
  const group = (pick: (t: ProbeTransfer) => boolean, from: string, to: string, highlight: boolean, perTransfer: boolean) => {
    const ts = transfers.filter(pick);
    if (!ts.length) return;
    const amts = ts.map((t) => t.amount);
    const total = amts.reduce((s, a) => s + a, 0);
    const lo = Math.min(...amts), hi = Math.max(...amts);
    const amountText = perTransfer && ts.length > 1 ? (wan(lo) === wan(hi) ? `${wan(lo)} / 笔` : `${wan(lo).replace(" 万", "")} — ${wan(hi)} / 笔`) : wan(total);
    rows.push({ fromMs: ts[0].atMs, toMs: ts[ts.length - 1].atMs, from, to, amount: total, amountText, highlight });
  };
  // One row per relay layer: layer 1 = relays fed by the sources, layer k+1 = what layer k sent on, until deposits.
  let layer = relays;
  for (let hop = 0; hop < TRACE_RULES.maxHops && layer.size; hop++) {
    const cur = layer;
    const pick = (t: ProbeTransfer) => cur.has(t.from) && (deposits.has(t.to) || nodes.get(t.to)?.kind === "relay");
    const sends = transfers.filter(pick);
    if (!sends.length) break;
    const next = new Set(sends.map((t) => t.to));
    const nextDeposits = [...next].filter((a) => deposits.has(a)).length;
    const layerName = (h: number) => (h === 0 ? "中转" : `${["", "二", "三", "四", "五"][h] ?? h + 1}层中转`);
    const fromName = cur.size === 1 ? `${layerName(hop)} ${short([...cur][0])}` : `${cur.size} 个${layerName(hop)}`;
    const toName = next.size === 1 ? `${nextDeposits ? "充值地址" : layerName(hop + 1)} ${short([...next][0])}`
      : nextDeposits === next.size ? `${next.size} 个充值地址`
      : nextDeposits === 0 ? `${next.size} 个${layerName(hop + 1)}` : `${next.size} 个地址（${nextDeposits} 个为充值地址）`;
    group(pick, sends.length > 1 && cur.size === 1 ? `${fromName} 拆成 ${sends.length} 笔` : fromName, toName, false, true);
    layer = new Set([...next].filter((a) => !deposits.has(a)));
  }
  const exName = nodes.get(transfers.find((t) => deposits.has(t.from) && nodes.get(t.to)?.kind === "exchange")?.to ?? "")?.entity?.label ?? flow.exchange;
  const depName = deposits.size === 1 ? `充值地址 ${short([...deposits][0])}` : `${deposits.size} 个充值地址`;
  group((t) => deposits.has(t.from) && nodes.get(t.to)?.kind === "exchange", depName, `${exName} 热钱包`, true, false);
  return rows;
}
