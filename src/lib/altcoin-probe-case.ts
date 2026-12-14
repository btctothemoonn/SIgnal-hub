// 山寨尽调: turn one coin's trace + market data into a ProbeCase card (pure; the AI only rewrites verdict/why/next).
import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
import type { ProbeCase, ProbeChain, ProbeInternalSweep, ProbeTag } from "./altcoin-probe-types.ts";
import { short, wan, type ProbeTransfer, type TraceResult } from "./altcoin-probe-trace.ts";
import { summarizeFollowUps, type DispersalEvent } from "./altcoin-probe-dispersal.ts";
import { MULTISIG_RULES, type MultisigCluster } from "./altcoin-probe-multisig.ts";

export const CASE_RULES = {
  /** A flow into an exchange, or a withdrawal batch, must be worth this much to make a card. */
  minUsd: 100_000,
  /** Push when a project / multisig / whale lands at least this much on an exchange. */
  pushUsd: 1_000_000,
} as const;

export type CaseInput = {
  symbol: string;
  chain: ProbeChain;
  contract: string;
  trigger: ProbeCase["trigger"];
  nowMs: number;
  openedAtMs: number;
  price: number;
  change24hPct: number;
  totalSupply: number | null;
  closes: [number, number][];
  trace: TraceResult;
  activeReceipts?: ProbeTransfer[];
  positioning: { oiChange24hPct: number | null; retailLongShort: number | null; retailLongShortBefore: number | null; topLongShort: number | null };
  hlPosition: string | null;
  /** Batch distributions from the case ledger (already merged across scans). */
  dispersals?: DispersalEvent[];
  /** Same-signer Safe clusters from the case ledger (rolling 72h). */
  clusters?: MultisigCluster[];
  /** Coverage gaps found by the worker (rate-limited node, unsupported chain). */
  coverage?: string[];
};

const MAX_SWEEPS_ON_CARD = 20;
const MAX_LEGS_ON_CARD = 200;

function internalSweeps(trace: TraceResult): ProbeInternalSweep[] {
  return (trace.internalSweeps ?? []).map((s) => {
    const from = trace.nodes.get(s.from)?.entity ?? null;
    const to = trace.nodes.get(s.to)?.entity ?? null;
    return {
      exchange: s.exchange,
      from: { address: s.from, label: from?.label ?? `${s.exchange} 充值地址 ${short(s.from)}`, status: s.fromStatus, source: from?.labelSource ?? (from ? from.source : "转入后 6 小时内归集（行为推断，待核实）") },
      to: { address: s.to, label: to?.label ?? s.exchange, source: to?.labelSource ?? to?.source ?? "label_db" },
      amount: s.amount,
      attributed: s.attributed,
      transfer: { ...s.transfer, chain: s.transfer.chain, creditedAmount: s.amount },
    };
  });
}

const pct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
const usdWan = (v: number) => (v >= 1e8 ? `${(v / 1e8).toFixed(2)} 亿美元` : `${Math.max(1, Math.round(v / 1e4))} 万美元`);
const hm = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
const span = (ms: number) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))} 分钟` : `${Math.round(ms / 3600_000)} 小时`);
const exchangeLabel = (trace: TraceResult, exchange: string) =>
  [...trace.nodes.values()].find(n => n.kind === "exchange" && n.exchange === exchange)?.entity?.label ?? exchange;

export function buildProbeCase(input: CaseInput): ProbeCase | null {
  const { trace, price } = input;
  const sweeps = internalSweeps(trace);
  const flow = trace.flows.find(f => f.amount * price >= CASE_RULES.minUsd) ?? null;
  const supplyPct = (n: number) => (input.totalSupply ? ` · 约占总量 ${((100 * n) / input.totalSupply).toFixed(1)}%` : "");
  const high = input.closes.length ? Math.max(...input.closes.map(c => c[1])) : price;
  const pos = input.positioning;
  const derivatives = { oiChange24hPct: pos.oiChange24hPct, retailLongShort: pos.retailLongShort, topLongShort: pos.topLongShort, hlPosition: input.hlPosition };
  const common = {
    attributionVersion: PROBE_ATTRIBUTION_VERSION as typeof PROBE_ATTRIBUTION_VERSION,
    id: `${input.symbol}-${input.openedAtMs}`, symbol: input.symbol, chain: input.chain, contract: input.contract,
    openedAtMs: input.openedAtMs, updatedAtMs: input.nowMs, trigger: input.trigger, change24hPct: input.change24hPct, price,
    derivatives, priceSeries: input.closes, verdictSource: "rule" as const,
    sources: [`${chainName(input.chain)} 链上转账`, "地址标签库", "Safe 多签探测", "Binance 合约数据", ...(input.hlPosition ? ["Hyperliquid"] : [])],
    coverage: [
      input.totalSupply ? "流通量缺数据，占比按总供应量计算" : "总供应量读取失败，未计算占比",
      ...(input.coverage ?? []),
    ],
    // Totals use every sweep; only the list on the card is capped.
    ...(sweeps.length ? { internalSweeps: sweeps.slice(0, MAX_SWEEPS_ON_CARD) } : {}),
  };
  const oiCard = { label: "币安 OI 24h", value: pos.oiChange24hPct === null ? "—" : pct(pos.oiChange24hPct), sub: pos.retailLongShort === null ? "散户多空比 —" : `散户多空比 ${pos.retailLongShort.toFixed(2)}`, tone: (pos.oiChange24hPct ?? 0) >= 0 ? "down" as const : "info" as const };
  const priceCard = { label: "币价 24h", value: pct(input.change24hPct), sub: `最高 ${fmtPrice(high)} · 现价 ${fmtPrice(price)}`, tone: input.change24hPct >= 0 ? "up" as const : "down" as const };

  if (flow) {
    const srcNodes = flow.sources.map(a => trace.nodes.get(a)!).filter(Boolean);
    const safes = srcNodes.filter(n => n.entity?.safe);
    const walletSimpleInfo = srcNodes.find(n => n.entity?.walletSimple)?.entity?.walletSimple;
    const walletSimpleText = walletSimpleInfo ? `${walletSimpleInfo.threshold}/${walletSimpleInfo.owners} WalletSimple` : null;
    const projectAttributed = srcNodes.every(n => n.entity?.role === "project");
    const multisigCount = srcNodes.filter(n => n.entity?.safe || n.entity?.walletSimple).length;
    const tag: ProbeTag = projectAttributed ? "项目方充值" : "大户充值";
    const s0 = safes[0]?.entity?.safe;
    const srcText = safes.length >= 2 && s0 ? `${cn(safes.length)}个 ${s0.threshold}/${s0.owners} 多签`
      : s0 ? `${s0.threshold}/${s0.owners} 多签 ${short(safes[0].address)}`
      : srcNodes.length > 1 ? `${srcNodes.length} 个大户地址`
      : walletSimpleText ? `${walletSimpleText} 多签 ${short(flow.sources[0])}`
      : srcNodes[0]?.entity && srcNodes[0].entity.role !== "unknown"
        ? `${projectAttributed ? "项目方" : srcNodes[0].entity.label} ${short(flow.sources[0])}`
        : `未标注地址 ${short(flow.sources[0])}（身份待核实）`;
    const ex = exchangeLabel(trace, flow.exchange);
    const split = flow.depositAddresses.length > 1 ? `，拆成 ${flow.depositAddresses.length} 笔归集` : "";
    // Duration runs from the source's first send (path row 1), not from the first landing on the exchange.
    const startMs = Math.min(flow.firstMs, ...trace.path.map(r => r.fromMs));
    const headline = `${srcText} ${span(flow.lastMs - startMs)}内打进 ${flow.exchange} ${wan(flow.amount)}枚${split}`;
    const shared = s0?.sharedOwnersWith?.length ? `两个多签共用 ${s0.sharedOwnersWith.length} 个签名人 · ` : "";
    const priceAtFirst = nearestClose(input.closes, flow.firstMs);
    const after = priceAtFirst ? (price >= priceAtFirst ? "到账后币价没被砸" : `到账后币价 ${pct((100 * (price - priceAtFirst)) / priceAtFirst)}`) : "";
    const amountUsd = flow.amount * price;
    // An unlabelled address sending straight into a hot wallet may itself be an unlabelled deposit address of that
    // exchange (an internal sweep). Without an upstream, the inflow is shown but never pushed.
    // Only the part with an upstream (or a labelled sender) counts toward a push.
    const unverified = flow.unverifiedAmount ?? 0;
    const unverifiedSource = unverified > 0 && (flow.amount - unverified) * price < CASE_RULES.pushUsd;
    return {
      ...common, tag, headline,
      ...(unverifiedSource ? { unverifiedSource: true } : {}),
      detail: `${shared}${wan(flow.amount)}枚 ≈ ${usdWan(amountUsd)}${supplyPct(flow.amount)}${after ? ` · ${after}` : ""}`,
      amountTokens: flow.amount, amountUsd, amountTone: "sell",
      stats: [
        { label: `进 ${flow.exchange}`, value: `${wan(flow.amount)}枚`, sub: `现价约 ${usdWan(amountUsd)}${supplyPct(flow.amount)}`, tone: "warn" },
        { label: "来源", value: multisigCount ? `${multisigCount} 个多签` : `${srcNodes.length} 个地址`, sub: s0 ? `${s0.threshold}/${s0.owners} Safe${shared ? ` · ${shared.replace(/ · $/, "")}` : ""}` : walletSimpleText ?? `最多 ${flow.hops} 跳`, tone: "info" },
        priceCard, oiCard,
      ],
      path: trace.path,
      markers: trace.path.filter(r => r.highlight || flow.sources.some(s => r.from.includes(short(s)))).map(r => ({ atMs: r.fromMs, amount: r.amount, text: `${hm(r.fromMs)} ${r.from} → ${r.to} ${r.amountText}` })),
      why: [
        `币来自 **${projectAttributed ? "已标注项目方地址" : walletSimpleText ? `${walletSimpleText} 多签` : multisigCount ? "多签钱包" : "大户地址"}**，经 ${flow.hops - 1} 层中转进 **${ex}**`,
        flow.depositAddresses.length > 1 ? `拆成 **${flow.depositAddresses.length} 个充值地址** 归集，常见于分批出货或做市备货`
          : flow.hops > 1 ? "资金经中间地址归集进交易所" : "资金直接进入交易所地址",
        after ? `${after}` : "币价反应待观察",
        ...(unverified > 0 ? [`其中 ${wan(unverified)}枚由未标注地址 **直接打进交易所**，没有上游，也可能是该交易所未标注的充值地址归集${unverifiedSource ? "，暂不推送" : ""}`] : []),
      ],
      next: [
        `${flow.exchange} 盘口有没有 **持续卖压**`,
        `${multisigCount ? "多签" : projectAttributed ? "项目方" : "大户"}会不会 **继续往交易所打币**`,
        pos.retailLongShort !== null ? `散户多空比 ${pos.retailLongShort.toFixed(2)}${pos.retailLongShort < 0.8 ? "，**空头扎堆** 有轧空风险" : pos.retailLongShort > 1.5 ? "，**多头拥挤**" : ""}` : "合约持仓变化",
      ],
      verdict: `${input.symbol} ${projectAttributed ? "项目方" : walletSimpleText ? "多签" : "大户"}${span(flow.lastMs - startMs)}内往 ${flow.exchange} 充了 ${wan(flow.amount)}枚（约 ${usdWan(amountUsd)}），${after || "留意卖压"}`,
    };
  }

  // Same-signer Safe clusters and batch distributions come from the case ledger; the larger one makes the card.
  const cluster = (input.clusters ?? []).find(c => c.safes.length >= MULTISIG_RULES.minSafes && c.total * price >= CASE_RULES.minUsd);
  const batch = (input.dispersals ?? []).find(d => d.chain === input.chain && (d.firstAmount ?? d.distributed) * price >= CASE_RULES.minUsd);
  if (cluster && (!batch || cluster.total >= (batch.firstAmount ?? batch.distributed))) {
    const amountUsd = cluster.total * price;
    const exText = cluster.byExchange.map(x => `${x.exchange} ${wan(x.amount)}`).join("、");
    const known = cluster.safes.filter(s => s.balance !== null);
    const balance = known.reduce((sum, s) => sum + s.balance!, 0);
    const sameText = cluster.ownersVerified ? "签名人完全相同" : "当前签名人相同";
    // Totals are what the scans observed (bounded ledger, probe rotation); coverage notes say when that is partial.
    const atLeast = (input.coverage ?? []).some(c => c.includes("多签")) || cluster.entries.length >= MULTISIG_RULES.maxEntries ? "至少 " : "";
    const headline = `${cluster.safes.length} 个${sameText}的多签 ${span(cluster.lastMs - cluster.firstMs)}内从 ${cluster.byExchange.length} 家交易所提出 ${atLeast}${wan(cluster.total)}枚`;
    return {
      ...common, tag: "多签集中提币", headline,
      detail: `${exText} · ≈ ${usdWan(amountUsd)}${supplyPct(cluster.total)}`,
      amountTokens: cluster.total, amountUsd, amountTone: "buy",
      stats: [
        { label: "72h 观测到的提币", value: `${atLeast}${wan(cluster.total)}枚`, sub: `约 ${usdWan(amountUsd)}${supplyPct(cluster.total)}`, tone: "up" },
        { label: "多签余额", value: known.length ? `${wan(balance)}枚` : "—", sub: known.length === cluster.safes.length ? `${cluster.safes.length} 个 Safe · 本币余额，读取于 ${hm(Math.min(...known.map(s => s.balanceAtMs ?? input.nowMs)))}` : `${known.length}/${cluster.safes.length} 个 Safe 已读余额`, tone: "info" },
        priceCard, oiCard,
      ],
      path: cluster.entries.map(e => ({ fromMs: e.atMs, toMs: e.atMs, from: e.exchange, to: `多签 ${short(e.safe)}`, amount: e.amount, amountText: wan(e.amount), highlight: true, transfers: [e.transfer] })),
      markers: cluster.entries.slice(0, 8).map(e => ({ atMs: e.atMs, amount: e.amount, text: `${hm(e.atMs)} ${e.exchange} → 多签 ${short(e.safe)} ${wan(e.amount)}` })),
      why: [
        cluster.ownersVerified
          ? `${cluster.safes.length} 个 Safe 在各自提币区块的 **${cluster.owners.length} 个签名人完全一致**`
          : `${cluster.safes.length} 个 Safe **仅当前签名人相同**（${cluster.owners.length} 个）；节点取不到提币时的签名人，不能确认当时是同一组`,
        `72 小时内分别从 **${cluster.byExchange.map(x => x.exchange).join("、")}** 提币`,
        "共用签名人不能单独证明是项目方，提币时价格也不等于真实成本",
      ],
      next: ["是否 **继续从交易所提币**", "多签余额会不会 **回流交易所**", "签名人集合有没有 **变更**"],
      verdict: `${input.symbol} 有 ${cluster.safes.length} 个${cluster.ownersVerified ? "同签名人" : "当前签名人相同的"}多签在 72 小时内从 ${cluster.byExchange.length} 家交易所提出 ${atLeast}${wan(cluster.total)}枚（约 ${usdWan(amountUsd)}）`,
      multisig: {
        ownerKey: cluster.ownerKey, owners: cluster.owners.length,
        safes: cluster.safes.map(s => ({ address: s.address, threshold: s.threshold, withdrawn: s.withdrawn, balance: s.balance, balanceAtMs: s.balanceAtMs })),
        byExchange: cluster.byExchange, total: cluster.total, firstMs: cluster.firstMs, lastMs: cluster.lastMs, ownersVerified: cluster.ownersVerified,
      },
    };
  }
  if (batch) {
    const first = batch.firstAmount ?? batch.distributed;
    const amountUsd = first * price;
    const follow = summarizeFollowUps(batch);
    const exchange = batch.origin?.exchange ?? null;
    // Bounds hit (legs, unplaced times, follow-ups): totals are lower bounds and no exact remainder is claimed.
    const atLeast = batch.truncated ? "至少 " : "";
    const decimals = batch.origin?.decimals ?? batch.legs[0]?.decimals ?? 0;
    const headline = exchange
      ? `从 ${exchange} 提出 ${wan(first)}枚后向 ${atLeast}${batch.recipients} 个地址批量分发 ${atLeast}${wan(batch.distributed)}枚`
      : `地址 ${short(batch.source)} 向 ${atLeast}${batch.recipients} 个地址批量分发 ${atLeast}${wan(batch.distributed)}枚（未见提币来源）`;
    const originRow = batch.origin ? [{ fromMs: batch.origin.atMs, toMs: batch.origin.atMs, from: batch.origin.exchange, to: `地址 ${short(batch.source)}`, amount: first, amountText: wan(first), highlight: false, transfers: [batch.origin] }] : [];
    const legTimes = batch.legs.map(l => l.atMs).filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    const legAt = legTimes.length ? Math.min(...legTimes) : Number.NaN;
    const remainingText = batch.remaining === null ? (batch.origin ? "—（有截断）" : "—") : wan(batch.remaining) + "枚";
    const extra = [
      batch.otherIn > 0 ? `其后另收 ${wan(batch.otherIn)}枚` : "",
      batch.unattributed > 0 ? `${wan(batch.unattributed)}枚来自未观测到的库存` : "",
    ].filter(Boolean).join(" · ");
    const followText = `回流交易所 ${follow.exchange.recipients} · 继续转出 ${follow.secondary.recipients}${follow.truncated ? "（后续动作有截断）" : ""}`;
    return {
      ...common, tag: exchange ? "集中提币后批量分发" : "批量分发", headline,
      detail: `${exchange ? `首笔 ${wan(first)}枚 · ` : ""}已分发 ${atLeast}${wan(batch.distributed)}枚 · 剩余 ${remainingText}${extra ? ` · ${extra}` : ""} · ≈ ${usdWan(amountUsd)}`,
      amountTokens: first, amountUsd, amountTone: "neutral",
      stats: [
        { label: exchange ? `从 ${exchange} 首笔提币` : "分发来源", value: exchange ? `${wan(first)}枚` : short(batch.source), sub: exchange ? `约 ${usdWan(amountUsd)}${supplyPct(first)}` : "未观测到交易所提币", tone: "info" },
        { label: "已分发", value: `${atLeast}${wan(batch.distributed)}枚`, sub: `剩余 ${remainingText}`, tone: "warn" },
        { label: "接收地址", value: `${atLeast}${batch.recipients} 个`, sub: followText, tone: "info" },
        priceCard,
      ],
      path: [...originRow, {
        fromMs: legAt, toMs: legAt, from: `地址 ${short(batch.source)}`, to: `${batch.recipients} 个未标注地址`,
        amount: batch.distributed, amountText: `${wan(batch.distributed)}（${batch.legs.length} 笔${batch.legs.length > MAX_LEGS_ON_CARD ? `，明细列前 ${MAX_LEGS_ON_CARD} 笔` : ""}）`, highlight: true,
        transfers: batch.legs.slice(0, MAX_LEGS_ON_CARD).map(l => ({
          chain: batch.chain, tx: l.tx, blockNumber: l.blockNumber, blockHash: l.blockHash, transactionIndex: l.transactionIndex ?? 0, logIndex: l.logIndex,
          atMs: typeof l.atMs === "number" ? l.atMs : Number.NaN, ...(typeof l.atMs === "number" ? {} : { timeUnknown: true }),
          from: batch.source, to: l.to, rawAmount: l.rawAmount, decimals: l.decimals ?? decimals, amount: l.amount, creditedAmount: l.amount,
        })),
      }],
      markers: batch.origin && Number.isFinite(batch.origin.atMs) ? [{ atMs: batch.origin.atMs, amount: first, text: `${hm(batch.origin.atMs)} ${batch.origin.exchange} → ${short(batch.source)} ${wan(first)}` }] : [],
      why: [
        exchange ? `${short(batch.source)} 先从 **${exchange}** 一次提出 ${wan(first)}枚` : `${short(batch.source)} 向大量地址转出，**扫描范围内未见交易所提币**，来源待核实`,
        `随后分发到 **${atLeast}${batch.recipients} 个未标注地址**，其中 ${batch.freshRecipients} 个在已扫描日志里此前没收过该币（是否新建钱包未核实）`,
        "批量分发本身不能认定为吸筹或出货",
      ],
      next: ["是否 **归集或回流交易所**", "剩余筹码是否继续分发"],
      verdict: `${input.symbol} ${exchange ? `从 ${exchange} 提出 ${wan(first)}枚后` : `地址 ${short(batch.source)} `}批量分发到 ${atLeast}${batch.recipients} 个地址，已分发 ${atLeast}${wan(batch.distributed)}枚`,
      dispersal: {
        id: batch.id, source: batch.source, exchange, firstAmount: batch.firstAmount, otherIn: batch.otherIn, unattributed: batch.unattributed,
        distributed: batch.distributed, remaining: batch.remaining, recipients: batch.recipients, freshRecipients: batch.freshRecipients,
        followUps: { exchange: follow.exchange.recipients, secondary: follow.secondary.recipients, swap: follow.swap.recipients, truncated: follow.truncated },
        scans: batch.scans, truncated: batch.truncated,
      },
    };
  }

  // Withdrawals: coins leaving exchanges to unlabelled addresses (accumulation or OTC delivery).
  const receipts = input.activeReceipts ?? [];
  const activeAddress = receipts[0]?.to;
  // Every tracked withdrawal counts (the reader already drops transfers under the $20k log threshold).
  const big = trace.withdrawals.filter(w => holderLike(trace.nodes.get(w.to)?.entity?.role) && w.to !== activeAddress);
  const total = big.reduce((s, w) => s + w.amount, 0);
  if (!big.length || total * price < CASE_RULES.minUsd) {
    const amountTokens = receipts.reduce((sum, t) => sum + t.amount, 0);
    const amountUsd = amountTokens * price;
    const swept = sweeps.reduce((sum, s) => sum + s.amount - s.attributed, 0);
    if ((!activeAddress || amountUsd < CASE_RULES.minUsd) && swept * price >= CASE_RULES.minUsd) {
      const exs = [...new Set(sweeps.map(s => s.exchange))];
      const labelled = sweeps.filter(s => s.from.status === "已标注").length;
      const sweptLabelled = sweeps.filter(s => s.from.status === "已标注").reduce((sum, s) => sum + s.amount - s.attributed, 0);
      const sweptUsd = swept * price;
      return {
        ...common, tag: "交易所内部归集",
        headline: `${exs.join("/")} 充值地址归集进热钱包 ${wan(swept)}枚（交易所内部，不计外部流入）`,
        detail: `${sweeps.length} 笔 · 约 ${usdWan(sweptUsd)} · 充值端 ${labelled} 笔已标注、${sweeps.length - labelled} 笔行为推断${sweeps.length > MAX_SWEEPS_ON_CARD ? `（明细只列前 ${MAX_SWEEPS_ON_CARD} 笔）` : ""}`,
        amountTokens: swept, amountUsd: sweptUsd, amountTone: "neutral",
        stats: [
          { label: "归集数量", value: `${wan(swept)}枚`, sub: `${sweeps.length} 笔`, tone: "info" },
          { label: "两端标签", value: `${labelled}/${sweeps.length}`, sub: `已标注 ${wan(sweptLabelled)}枚 · 推断 ${wan(swept - sweptLabelled)}枚`, tone: "info" },
          priceCard, oiCard,
        ],
        path: sweeps.slice(0, MAX_SWEEPS_ON_CARD).map(s => ({ fromMs: s.transfer.atMs, toMs: s.transfer.atMs, from: s.from.status === "已标注" ? s.from.label : `${s.from.label}（待核实）`, to: s.to.label, amount: s.amount, amountText: wan(s.amount), highlight: false, transfers: [s.transfer] })),
        markers: [],
        why: ["转出端是 **交易所充值地址**，收款端是 **同一交易所热钱包**", "这是交易所内部归集，真正的外部充值发生在更早转入充值地址时", "不计为新的外部流入"],
        next: ["充值地址的上游来源", "热钱包后续是否大额转出"],
        verdict: `${input.symbol} 的 ${wan(swept)}枚是 ${exs.join("/")} 内部归集，不是新的外部流入`,
      };
    }
    if (!activeAddress || amountUsd < CASE_RULES.minUsd) return null;
    const receiver = `未识别地址（高活跃） ${short(activeAddress)}`;
    const headline = `${receiver} 收到 ${wan(amountTokens)}枚`;
    return {
      ...common, tag: "大额转入", headline, detail: `${receipts.length} 笔 · 约 ${usdWan(amountUsd)}`,
      amountTokens, amountUsd, amountTone: "neutral",
      stats: [
        { label: "转入数量", value: wan(amountTokens) + "枚", sub: receipts.length + " 笔转账", tone: "info" },
        { label: "收款地址", value: short(activeAddress), sub: "高活跃 · 归属待核实", tone: "info" },
        priceCard, oiCard,
      ],
      path: receipts.map(t => ({
        fromMs: t.atMs, toMs: t.atMs, from: trace.nodes.get(t.from)?.entity?.label ?? short(t.from),
        to: receiver, amount: t.amount, amountText: wan(t.amount), highlight: true,
        transfers: [{...t, creditedAmount: t.amount}],
      })),
      markers: [], why: ["收款地址有较多历史交易，归属待核实"], next: ["观察收款地址后续转出路径"],
      verdict: headline, sources: [`${chainName(input.chain)} 链上转账`, "链上交易计数"],
    };
  }
  const exs = [...new Set(big.map(w => w.exchange))];
  const addrs = [...new Set(big.map(w => w.to))];
  const amountUsd = total * price;
  return {
    ...common, tag: "提币新地址",
    headline: `${addrs.length > 1 ? `${addrs.length} 个地址` : `地址 ${short(addrs[0])}`}从 ${exs.join("/")} 提出 ${wan(total)}枚`,
    detail: `${big.length} 笔 · ≈ ${usdWan(amountUsd)}${supplyPct(total)}`,
    amountTokens: total, amountUsd, amountTone: "neutral",
    stats: [
      { label: "从交易所提出", value: `${wan(total)}枚`, sub: `约 ${usdWan(amountUsd)}${supplyPct(total)}`, tone: "info" },
      { label: "接收地址", value: `${addrs.length} 个`, sub: exs.join(" / "), tone: "info" },
      priceCard, oiCard,
    ],
    path: big.map(w => ({ transfers: [{...w.transfer, creditedAmount: w.amount}], fromMs: w.atMs, toMs: w.atMs, from: w.exchange, to: `地址 ${short(w.to)}`, amount: w.amount, amountText: wan(w.amount), highlight: true })),
    markers: big.slice(0, 8).map(w => ({ atMs: w.atMs, amount: w.amount, text: `${hm(w.atMs)} ${w.exchange} → ${short(w.to)} ${wan(w.amount)}` })),
    why: ["币从交易所 **提到未标注地址**", addrs.length > 1 ? `分散到 **${addrs.length} 个地址**` : "集中到 **一个地址**", "提币通常是囤币或场外交割，不是直接卖压"],
    next: ["接收地址会不会 **再转回交易所**", "是否 **继续提币**", "解锁与项目方动向"],
    verdict: `${input.symbol} 有 ${wan(total)}枚（约 ${usdWan(amountUsd)}）从 ${exs.join("/")} 提到未标注地址，偏囤币信号`,
  };
}

/** Withdrawal receivers that still count as holders: unlabelled wallets and Safes found by the probe. */
function holderLike(role: string | undefined) {
  return role === undefined || role === "multisig" || role === "unknown" || role === "new_wallet";
}

export function shouldPush(c: ProbeCase) {
  return (c.tag === "项目方充值" || c.tag === "大户充值") && !c.unverifiedSource && c.amountUsd >= CASE_RULES.pushUsd;
}

function nearestClose(closes: [number, number][], ms: number) {
  let best: number | null = null, d = Infinity;
  for (const [t, p] of closes) if (Math.abs(t - ms) < d) { d = Math.abs(t - ms); best = p; }
  return best;
}
function fmtPrice(p: number) { return p >= 1 ? p.toFixed(3) : p.toPrecision(3); }
function cn(n: number) { return ["零", "一", "两", "三", "四", "五"][n] ?? String(n); }
function chainName(c: ProbeChain) { return c === "ethereum" ? "Ethereum" : c === "bsc" ? "BSC" : "Base"; }
