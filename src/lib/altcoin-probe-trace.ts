// Attribute observed transfers chronologically. At a relay, earlier observed inventory is spent first.
import type {
  LabelLookup,
  ProbeChain,
  ProbeEntity,
  ProbePathRow,
  ProbeTransferEvidence,
} from "./altcoin-probe-types.ts";

export type ProbeTransfer = Omit<ProbeTransferEvidence, "creditedAmount"> & { inventoryOnly?: boolean };
export const TRACE_RULES = {
  depositForwardShare: 0.8,
  depositSweepMs: 6 * 3600_000,
  relayShare: 0.9,
  maxHops: 4,
} as const;

export type NodeKind = "source" | "relay" | "deposit" | "exchange" | "sink";
export type TraceNode = {
  address: string;
  kind: NodeKind;
  entity: ProbeEntity | null;
  exchange: string | null;
  inflow: number;
  outflow: number;
  /** Only this source's credited share, even when several senders share a relay. */
  creditedToExchange?: number;
};
export type ExchangeFlow = {
  exchange: string;
  sources: string[];
  amount: number;
  firstMs: number;
  lastMs: number;
  depositAddresses: string[];
  hops: number;
};
/** A deposit address (or hot wallet) moving coins into a hot wallet of the same exchange. Never an external inflow. */
export type InternalSweep = {
  exchange: string;
  from: string;
  to: string;
  amount: number;
  /** Part of this sweep traced back to an upstream sender; that part is already counted once in `flows`. */
  attributed: number;
  /**
   * "已标注": both ends carry an exchange label for this chain; "行为推断": the sending end was inferred from observed
   * deposit→sweep behaviour; "跨链推断": an end is labelled only by cross-chain inference. Only "已标注" sweeps are
   * confirmed internal; the untraced part of the others is pending (待核实).
   */
  fromStatus: "已标注" | "行为推断" | "跨链推断";
  transfer: ProbeTransfer;
};
/**
 * Coins that landed on an exchange but are neither traced to an upstream sender nor a confirmed internal sweep (待核实).
 * For every landing: traced external (flows) + confirmed internal + pending = the amount that actually arrived.
 */
export type PendingLanding = {
  exchange: string;
  from: string;
  to: string;
  amount: number;
  reason: "来源未追溯" | "推断充值地址" | "跨链推断标签";
  transfer: ProbeTransfer;
};
export type TraceResult = {
  nodes: Map<string, TraceNode>;
  internalSweeps: InternalSweep[];
  pending: PendingLanding[];
  flows: ExchangeFlow[];
  withdrawals: {
    exchange: string;
    to: string;
    amount: number;
    atMs: number;
    newWallet: boolean;
    /** The sending exchange wallet is known only by cross-chain inference. */
    inferred: boolean;
    transfer: ProbeTransfer;
  }[];
  path: ProbePathRow[];
};
export const short = (a: string) => a.slice(0, 6);
export function wan(n: number) {
  if (n >= 1e8) return `${(n / 1e8).toFixed(2).replace(/\.?0+$/, "")} 亿`;
  return `${Math.round(n / 1e4)} 万`;
}

function order(a: ProbeTransfer, b: ProbeTransfer) {
  return a.atMs - b.atMs || a.blockNumber - b.blockNumber || a.logIndex - b.logIndex || 0;
}

// The same queue rule is used for identifying sweeps and for attributing paths. No future or
// indistinguishably ordered credit may fund a debit. Excess debits never create negative inventory.
type Lot = { received: ProbeTransfer; amount: number; path: ProbeTransfer[] };
type Inventory = Map<string, Lot[]>;
function credit(inventory: Inventory, address: string, lot: Lot) {
  const queue = inventory.get(address);
  if (queue) queue.push(lot);
  else inventory.set(address, [lot]);
}
function spend(inventory: Inventory, transfer: ProbeTransfer, consume: (lot: Lot, amount: number) => void) {
  const queue = inventory.get(transfer.from);
  let remaining = transfer.amount,
    used = 0;
  while (queue && used < queue.length && remaining > 0) {
    const lot = queue[used];
    if (order(lot.received, transfer) >= 0) break;
    const amount = Math.min(lot.amount, remaining);
    consume(lot, amount);
    lot.amount -= amount;
    remaining -= amount;
    if (lot.amount === 0) used++;
  }
  if (used) queue!.splice(0, used);
  return remaining;
}

type Landing = { exchange: string; path: ProbeTransfer[]; amount: number };
function summarize(landings: Landing[], nodes: Map<string, TraceNode>) {
  // Group same-exchange routes that actually share a source, relay or deposit.
  const groups: { exchange: string; project: boolean; via: Set<string>; landings: Landing[] }[] = [];
  for (const landing of landings) {
    const via = new Set(landing.path.map((t) => t.from));
    const project = nodes.get(landing.path[0].from)?.entity?.role === "project";
    const group = { exchange: landing.exchange, project, via, landings: [landing] };
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i];
      if (
        other.exchange !== group.exchange ||
        other.project !== project ||
        ![...other.via].some((a) => via.has(a))
      )
        continue;
      for (const address of other.via) via.add(address);
      group.landings.push(...other.landings);
      groups.splice(i, 1);
    }
    groups.push(group);
  }
  return groups
    .map((group) => {
      const parts = group.landings;
      const times = parts.map((p) => p.path.at(-1)!.atMs);
      const flow: ExchangeFlow = {
        exchange: group.exchange,
        sources: [...new Set(parts.map((p) => p.path[0].from))],
        amount: parts.reduce((n, p) => n + p.amount, 0),
        firstMs: Math.min(...times),
        lastMs: Math.max(...times),
        depositAddresses: [...group.via].filter((a) => nodes.get(a)?.kind === "deposit"),
        hops: Math.max(...parts.map((p) => p.path.length)),
      };
      return { flow, parts };
    })
    .sort((a, b) => b.flow.amount - a.flow.amount);
}

/** An exchange hot wallet or deposit address labelled for this chain (not by cross-chain inference). */
function localExchange(n: TraceNode) {
  const e = n.entity;
  return !!e && (e.role === "exchange_hot" || e.role === "exchange_deposit") && e.source !== "inferred";
}

function unlabelledNode(n: TraceNode | undefined) {
  const e = n?.entity;
  return !e || e.source === "nonce" || e.role === "unknown" || e.role === "new_wallet";
}

function name(n: TraceNode) {
  if (n.kind === "exchange") return n.entity?.label ?? n.exchange ?? short(n.address);
  if (n.entity?.role === "multisig" || n.entity?.role === "project")
    return `${n.entity.role === "project" ? "项目方" : "多签"} ${short(n.address)}`;
  if (n.entity && n.entity.role !== "unknown") return n.entity.label;
  if (n.kind === "relay") return `中转 ${short(n.address)}`;
  if (n.kind === "deposit") return `充值地址 ${short(n.address)}`;
  return short(n.address);
}

function buildPath(parts: Landing[], nodes: Map<string, TraceNode>): ProbePathRow[] {
  const rows = new Map<string, { depth: number; terminal: boolean; amounts: Map<ProbeTransfer, number> }>();
  for (const { path, amount } of parts) {
    path.forEach((t, depth) => {
      const terminal = depth === path.length - 1;
      // First hops remain individual. Final sweeps are grouped separately for each receiving wallet.
      const key = depth === 0 ? `first:${t.tx}:${t.logIndex}` : terminal ? `sweep:${t.to}` : `relay:${depth}`;
      const row = rows.get(key) ?? { depth, terminal, amounts: new Map<ProbeTransfer, number>() };
      row.amounts.set(t, (row.amounts.get(t) ?? 0) + amount);
      rows.set(key, row);
    });
  }
  const describe = (addresses: Set<string>) => {
    if (addresses.size === 1) return name(nodes.get([...addresses][0])!);
    const kinds = new Set([...addresses].map((a) => nodes.get(a)!.kind));
    const label =
      kinds.size === 1 && kinds.has("deposit")
        ? "充值地址"
        : kinds.size === 1 && kinds.has("relay")
          ? "中转地址"
          : "地址";
    return `${addresses.size} 个${label}`;
  };
  return [...rows.values()]
    .map((row) => {
      const transfers = [...row.amounts]
        .sort(([a], [b]) => order(a, b))
        .map(([t, creditedAmount]) => ({ ...t, creditedAmount }));
      const from = describe(new Set(transfers.map((t) => t.from)));
      let to = describe(new Set(transfers.map((t) => t.to)));
      if (row.terminal && row.depth > 0) to += " 热钱包";
      const amount = transfers.reduce((s, t) => s + t.creditedAmount, 0);
      return {
        depth: row.depth,
        row: {
          fromMs: transfers[0].atMs,
          toMs: transfers.at(-1)!.atMs,
          from,
          to,
          amount,
          amountText: wan(amount),
          highlight: row.terminal,
          transfers,
        },
      };
    })
    .sort(
      (a, b) =>
        Number(a.row.highlight) - Number(b.row.highlight) || a.depth - b.depth || a.row.fromMs - b.row.fromMs,
    )
    .map((r) => r.row);
}

export function traceTransfers(
  chain: ProbeChain,
  transfers: readonly ProbeTransfer[],
  lookup: LabelLookup,
): TraceResult {
  const sorted = transfers
    .map((t) => ({ ...t, from: t.from.toLowerCase(), to: t.to.toLowerCase() }))
    .filter((t) => t.from !== t.to && Number.isFinite(t.amount) && t.amount > 0)
    .sort(order);
  const nodes = new Map<string, TraceNode>();
  function node(address: string) {
    let n = nodes.get(address);
    if (!n) {
      const label = lookup(chain, address);
      const entity = label?.source === "nonce" ? null : label;
      const exchange =
        entity?.role === "exchange_hot" || entity?.role === "exchange_deposit"
          ? (entity.exchange ?? entity.label)
          : null;
      n = {
        address,
        entity,
        exchange,
        kind:
          entity?.role === "exchange_hot"
            ? "exchange"
            : entity?.role === "exchange_deposit"
              ? "deposit"
              : "sink",
        inflow: 0,
        outflow: 0,
      };
      nodes.set(address, n);
    }
    return n;
  }

  const receipts: Inventory = new Map();
  const sweeps = new Map<string, Map<string, number>>();
  for (const t of sorted) {
    node(t.from).outflow += t.amount;
    const dest = node(t.to);
    dest.inflow += t.amount;
    spend(receipts, t, (lot, amount) => {
      if (
        lot.received.inventoryOnly ||
        t.inventoryOnly ||
        dest.kind !== "exchange" ||
        t.atMs - lot.received.atMs > TRACE_RULES.depositSweepMs
      )
        return;
      const totals = sweeps.get(t.from) ?? new Map<string, number>();
      totals.set(dest.exchange!, (totals.get(dest.exchange!) ?? 0) + amount);
      sweeps.set(t.from, totals);
    });
    credit(receipts, t.to, { received: t, amount: t.amount, path: [] });
  }
  for (const n of nodes.values()) {
    if (n.kind !== "sink") continue;
    const known = n.entity && n.entity.role !== "unknown" && n.entity.role !== "new_wallet";
    // A deposit address forwards what it received. One that sends far more than it was seen receiving holds its own
    // inventory, so it stays a holder (source) instead of turning the unexplained part into an "internal" sweep.
    const deposit =
      !known &&
      n.outflow <= n.inflow / TRACE_RULES.depositForwardShare &&
      [...(sweeps.get(n.address) ?? [])].find(
        ([, amount]) => amount >= n.inflow * TRACE_RULES.depositForwardShare,
      );
    if (deposit) {
      n.kind = "deposit";
      n.exchange = deposit[0];
    } else if (!known && n.inflow > 0 && n.outflow >= n.inflow * TRACE_RULES.relayShare) n.kind = "relay";
    else if (n.outflow > n.inflow) n.kind = "source";
  }

  const inventory: Inventory = new Map();
  const landings: Landing[] = [];
  const internalSweeps: InternalSweep[] = [];
  const pending: PendingLanding[] = [];
  for (const t of sorted) {
    const from = nodes.get(t.from)!,
      to = nodes.get(t.to)!;
    const toExchange = !t.inventoryOnly && to.kind === "exchange";
    // Any end known only by cross-chain inference keeps the whole landing 待核实, traced or not.
    const crossChain = from.entity?.source === "inferred" || to.entity?.source === "inferred";
    // Exchange business between two different exchanges is left out, but only when both ends carry a label for this
    // chain (a deposit address or hot wallet of one exchange sending into another exchange's hot wallet).
    const interExchange = toExchange && !crossChain && localExchange(from) && from.exchange !== to.exchange;
    const internal =
      toExchange && (from.kind === "deposit" || from.kind === "exchange") && from.exchange === to.exchange;
    // External inflow only counts verified landings: never across exchanges, never onto/from an inferred wallet.
    const countable = toExchange && !crossChain && !interExchange;
    let landed = 0;
    const receive = (path: ProbeTransfer[], amount: number) => {
      if (countable && path.length) {
        landings.push({ exchange: to.exchange!, path, amount });
        const source = nodes.get(path[0].from)!;
        source.creditedToExchange = (source.creditedToExchange ?? 0) + amount;
        landed += amount;
      }
      if (to.kind === "relay" || to.kind === "deposit")
        credit(inventory, t.to, { received: t, amount, path });
    };
    if (from.kind === "source") {
      // An unlabelled holder sending straight into a hot wallet may be that exchange's own unlabelled deposit address:
      // with no upstream, the landing is 待核实. Its sends into relays still start a path.
      const unverifiedDirect = toExchange && unlabelledNode(from);
      receive(t.inventoryOnly || unverifiedDirect ? [] : [t], t.amount);
    } else {
      const unfunded = spend(inventory, t, (lot, amount) => {
        const follow =
          !t.inventoryOnly &&
          lot.path.length > 0 &&
          lot.path.length < TRACE_RULES.maxHops &&
          !lot.path.some((p) => p.from === t.to);
        receive(follow ? [...lot.path, t] : [], amount);
      });
      if (unfunded > 0) receive([], unfunded);
    }
    const status: InternalSweep["fromStatus"] = crossChain
      ? "跨链推断"
      : localExchange(from) ? "已标注" : "行为推断";
    if (internal)
      internalSweeps.push({ exchange: to.exchange!, from: t.from, to: t.to, amount: t.amount, attributed: landed, fromStatus: status, transfer: t });
    // traced external (landed) + confirmed internal + pending = what arrived. Inter-exchange moves are in none of them.
    const untraced = t.amount - landed;
    if (toExchange && !interExchange && untraced > 1e-9 && !(internal && status === "已标注"))
      pending.push({
        exchange: to.exchange!, from: t.from, to: t.to, amount: untraced, transfer: t,
        reason: crossChain ? "跨链推断标签" : internal ? "推断充值地址" : "来源未追溯",
      });
  }
  const groups = summarize(landings, nodes);
  const withdrawals = sorted
    // A move into another exchange's deposit address is exchange-bound, not a withdrawal to a holder.
    .filter(
      (t) =>
        !t.inventoryOnly &&
        node(t.from).kind === "exchange" &&
        node(t.to).kind !== "exchange" &&
        node(t.to).kind !== "deposit",
    )
    .map((t) => ({
      exchange: node(t.from).exchange!,
      to: t.to,
      amount: t.amount,
      atMs: t.atMs,
      newWallet: node(t.to).entity?.role === "new_wallet",
      inferred: node(t.from).entity?.source === "inferred",
      transfer: t,
    }));
  return {
    nodes,
    internalSweeps,
    pending,
    flows: groups.map((g) => g.flow),
    withdrawals,
    path: buildPath(groups[0]?.parts ?? [], nodes),
  };
}
