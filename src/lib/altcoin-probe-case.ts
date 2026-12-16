// 山寨尽调: turn one coin's trace + market data into a ProbeCase card (pure; the AI only rewrites verdict/why/next).
import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
import type { ProbeCase, ProbeChain, ProbeInternalSweep, ProbeTag } from "./altcoin-probe-types.ts";
import { short, wan, type ProbeTransfer, type TraceResult } from "./altcoin-probe-trace.ts";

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
  /** Coverage gaps found by the worker (rate-limited node, unsupported chain). */
  coverage?: string[];
};

const MAX_SWEEPS_ON_CARD = 20;
const PENDING_REASON_TEXT: Record<TraceResult["pending"][number]["reason"], string> = {
  来源未追溯: "来源未追溯：发送方可能是交易所未标注的充值地址（内部归集），也可能是持有旧库存的大户",
  推断充值地址: "推断充值地址：充值地址按转入后转出的行为推断，没追到上游",
  跨链推断标签: "跨链推断标签：交易所地址只在其他链上有标签，本链未核实",
};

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
function exchangeLabel(trace: TraceResult, exchange: string) {
  // The highlighted legs belong to the selected flow. A same-name wallet elsewhere may be inferred.
  const labels = new Set<string>();
  for (const leg of trace.path) {
    if (!leg.highlight) continue;
    for (const { to } of leg.transfers ?? []) {
      const node = trace.nodes.get(to);
      if (node?.kind === "exchange" && node.exchange === exchange && node.entity) labels.add(node.entity.label);
    }
  }
  return labels.size ? [...labels].sort().join("、") : exchange;
}

export function buildProbeCase(input: CaseInput): ProbeCase | null {
  const { trace, price } = input;
  const sweeps = internalSweeps(trace);
  // 待核实: reached an exchange without a traced upstream or a confirmed internal sweep. Shown, never pushed.
  const pendingRows = trace.pending ?? [];
  const pendingAmount = pendingRows.reduce((sum, p) => sum + p.amount, 0);
  const pending = pendingRows.length
    ? { amount: pendingAmount, transfers: pendingRows.length, reasons: [...new Set(pendingRows.map(p => p.reason))] }
    : null;
  const pendingLine = pending
    ? [`另有 ${wan(pending.amount)}枚进了交易所但 **待核实**（${pending.reasons.join("、")}），不计入外部流入，也不触发推送`]
    : [];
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
    ...(pending ? { pending } : {}),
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
    // Flows hold only verified external inflow; 待核实 coins never enter flow.amount and are listed apart.
    const amountUsd = flow.amount * price;
    return {
      ...common, tag, headline,
      detail: `${shared}${wan(flow.amount)}枚 ≈ ${usdWan(amountUsd)}${supplyPct(flow.amount)}${after ? ` · ${after}` : ""}${pending ? ` · 另有待核实 ${wan(pending.amount)}枚（不计入）` : ""}`,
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
        ...pendingLine,
      ],
      next: [
        `${flow.exchange} 盘口有没有 **持续卖压**`,
        `${multisigCount ? "多签" : projectAttributed ? "项目方" : "大户"}会不会 **继续往交易所打币**`,
        pos.retailLongShort !== null ? `散户多空比 ${pos.retailLongShort.toFixed(2)}${pos.retailLongShort < 0.8 ? "，**空头扎堆** 有轧空风险" : pos.retailLongShort > 1.5 ? "，**多头拥挤**" : ""}` : "合约持仓变化",
      ],
      verdict: `${input.symbol} ${projectAttributed ? "项目方" : walletSimpleText ? "多签" : "大户"}${span(flow.lastMs - startMs)}内往 ${flow.exchange} 充了 ${wan(flow.amount)}枚（约 ${usdWan(amountUsd)}），${after || "留意卖压"}`,
    };
  }

  // Withdrawals: coins leaving exchanges to unlabelled addresses (accumulation or OTC delivery).
  const receipts = input.activeReceipts ?? [];
  const activeAddress = receipts[0]?.to;
  // Baseline filter: each withdrawal worth at least half the card threshold, to an address with no label at all.
  const big = trace.withdrawals.filter(w => w.amount * price >= CASE_RULES.minUsd / 2 && !trace.nodes.get(w.to)?.entity && w.to !== activeAddress);
  const total = big.reduce((s, w) => s + w.amount, 0);
  if (!big.length || total * price < CASE_RULES.minUsd) {
    const amountTokens = receipts.reduce((sum, t) => sum + t.amount, 0);
    const amountUsd = amountTokens * price;
    // Only sweeps labelled at both ends (on this chain) are confirmed internal; the untraced rest is pending.
    const confirmed = sweeps.filter(s => s.from.status === "已标注");
    const swept = confirmed.reduce((sum, s) => sum + s.amount - s.attributed, 0);
    const quiet = !activeAddress || amountUsd < CASE_RULES.minUsd;
    if (quiet && swept * price >= CASE_RULES.minUsd) {
      const exs = [...new Set(confirmed.map(s => s.exchange))];
      const sweptUsd = swept * price;
      const other = sweeps.length - confirmed.length;
      const hotOnly = confirmed.every(s => trace.nodes.get(s.from.address)?.entity?.role === "exchange_hot");
      return {
        ...common, tag: "交易所内部归集",
        headline: `${exs.join("/")} ${hotOnly ? "热钱包之间互转" : "充值地址归集进热钱包"} ${wan(swept)}枚（交易所内部，不计外部流入）`,
        detail: `${confirmed.length} 笔两端已标注 · 约 ${usdWan(sweptUsd)}${other ? ` · 另有 ${other} 笔推断归集` : ""}${pending ? ` · 待核实 ${wan(pending.amount)}枚` : ""}${sweeps.length > MAX_SWEEPS_ON_CARD ? `（明细只列前 ${MAX_SWEEPS_ON_CARD} 笔）` : ""}`,
        amountTokens: swept, amountUsd: sweptUsd, amountTone: "neutral",
        stats: [
          { label: "确认内部归集", value: `${wan(swept)}枚`, sub: `${confirmed.length} 笔`, tone: "info" },
          { label: "待核实", value: pending ? `${wan(pending.amount)}枚` : "—", sub: pending ? pending.reasons.join("、") : "无", tone: "info" },
          priceCard, oiCard,
        ],
        path: sweeps.slice(0, MAX_SWEEPS_ON_CARD).map(s => ({ fromMs: s.transfer.atMs, toMs: s.transfer.atMs, from: s.from.status === "已标注" ? s.from.label : `${s.from.label}（${s.from.status}，待核实）`, to: s.to.label, amount: s.amount, amountText: wan(s.amount), highlight: false, transfers: [s.transfer] })),
        markers: [],
        why: [`转出端是 **交易所${hotOnly ? "热钱包" : "充值地址"}**，收款端是 **同一交易所热钱包**，两端都有本链标签`, "这是交易所内部归集，真正的外部充值发生在更早转入充值地址时", "不计为新的外部流入", ...pendingLine],
        next: ["充值地址的上游来源", "热钱包后续是否大额转出"],
        verdict: `${input.symbol} 的 ${wan(swept)}枚是 ${exs.join("/")} 内部归集，不是新的外部流入`,
      };
    }
    if (quiet && pending && pending.amount * price >= CASE_RULES.minUsd) {
      // Nothing verified to report, but coins did reach an exchange: show them as 待核实 (never pushed).
      const top = [...pendingRows].sort((a, b) => b.amount - a.amount);
      const exs = [...new Set(top.map(p => p.exchange))];
      const senders = [...new Set(top.map(p => p.from))];
      const pendingUsd = pending.amount * price;
      return {
        ...common, tag: "大户充值", unverifiedSource: true,
        headline: `${senders.length > 1 ? `${senders.length} 个地址` : senderName(trace, senders[0])}打进 ${exs.join("/")} ${wan(pending.amount)}枚（来源待核实）`,
        detail: `${pending.transfers} 笔 · 约 ${usdWan(pendingUsd)} · ${pending.reasons.join("、")}`,
        amountTokens: pending.amount, amountUsd: pendingUsd, amountTone: "sell",
        stats: [
          { label: "待核实转入", value: `${wan(pending.amount)}枚`, sub: `约 ${usdWan(pendingUsd)}${supplyPct(pending.amount)}`, tone: "warn" },
          { label: "原因", value: `${pending.transfers} 笔`, sub: pending.reasons.join("、"), tone: "info" },
          priceCard, oiCard,
        ],
        // The biggest 20 rows, shown in time order.
        path: top.slice(0, MAX_SWEEPS_ON_CARD).sort((a, b) => a.transfer.atMs - b.transfer.atMs || a.transfer.logIndex - b.transfer.logIndex).map(p => {
          const fromLabel = trace.nodes.get(p.from)?.entity?.label ?? `未标注地址 ${short(p.from)}`;
          const toLabel = trace.nodes.get(p.to)?.entity?.label ?? p.exchange;
          return { fromMs: p.transfer.atMs, toMs: p.transfer.atMs, from: `${fromLabel}（待核实）`, to: toLabel, amount: p.amount, amountText: wan(p.amount), highlight: true, transfers: [{ ...p.transfer, creditedAmount: p.amount }] };
        }),
        markers: [],
        why: [
          `这些币进了交易所，但 **待核实**（${pending.reasons.join("、")}），也不是两端已标注的内部归集`,
          ...pending.reasons.map(r => PENDING_REASON_TEXT[r]),
          "只作提示，**不计入外部流入，不推送**",
        ],
        next: ["发送方更早的转入来源", "是否继续有同类转入"],
        verdict: `${input.symbol} 有 ${wan(pending.amount)}枚进入 ${exs.join("/")}，来源待核实`,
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
  // Grade each sending wallet before grouping for display. One exchange can have both grades.
  const exName = (w: TraceResult["withdrawals"][number]) => w.inferred ? `${w.exchange}（跨链推断）` : w.exchange;
  const amounts = new Map<string, number>();
  let inferredAmount = 0;
  for (const w of big) {
    const name = exName(w);
    amounts.set(name, (amounts.get(name) ?? 0) + w.amount);
    if (w.inferred) inferredAmount += w.amount;
  }
  const mixed = inferredAmount > 0 && big.some(w => !w.inferred);
  const exchanges = mixed
    ? [...amounts.keys()].sort().map(name => `${name} ${wan(amounts.get(name)!)}枚`).join("、")
    : [...amounts.keys()].join("/");
  const addrs = [...new Set(big.map(w => w.to))];
  const amountUsd = total * price;
  const recipients = addrs.length > 1 ? `${addrs.length} 个地址` : `地址 ${short(addrs[0])}`;
  return {
    ...common, tag: "提币新地址", withdrawal: true,
    headline: mixed ? `${recipients}共提出 ${wan(total)}枚（${exchanges}）` : `${recipients}从 ${exchanges} 提出 ${wan(total)}枚`,
    detail: `${big.length} 笔 · ≈ ${usdWan(amountUsd)}${supplyPct(total)}`,
    amountTokens: total, amountUsd, amountTone: "neutral",
    stats: [
      { label: "从交易所提出", value: `${wan(total)}枚`, sub: `约 ${usdWan(amountUsd)}${supplyPct(total)}`, tone: "info" },
      { label: "接收地址", value: `${addrs.length} 个`, sub: exchanges, tone: "info" },
      priceCard, oiCard,
    ],
    path: big.map(w => ({ transfers: [{...w.transfer, creditedAmount: w.amount}], fromMs: w.atMs, toMs: w.atMs, from: exName(w), to: `地址 ${short(w.to)}`, amount: w.amount, amountText: wan(w.amount), highlight: true })),
    markers: big.slice(0, 8).map(w => ({ atMs: w.atMs, amount: w.amount, text: `${hm(w.atMs)} ${exName(w)} → ${short(w.to)} ${wan(w.amount)}` })),
    why: ["币从交易所 **提到未标注地址**", addrs.length > 1 ? `分散到 **${addrs.length} 个地址**` : "集中到 **一个地址**", "仅凭提币无法判断后续用途",
      ...(inferredAmount ? [`其中 **${wan(inferredAmount)}枚** 的转出钱包仅有 **跨链推断** 标签，交易所身份待核实`] : [])],
    next: ["接收地址会不会 **再转回交易所**", "是否 **继续提币**", "解锁与项目方动向"],
    verdict: mixed ? `${input.symbol} 有 ${wan(total)}枚转到未标注地址（${exchanges}），推断部分待核实`
      : `${input.symbol} 有 ${wan(total)}枚（约 ${usdWan(amountUsd)}）从 ${exchanges} 提到未标注地址，用途待核实`,
  };
}

export function shouldPush(c: ProbeCase) {
  return (c.tag === "项目方充值" || c.tag === "大户充值") && !c.unverifiedSource && c.amountUsd >= CASE_RULES.pushUsd;
}

function senderName(trace: TraceResult, address: string) {
  const e = trace.nodes.get(address)?.entity;
  return e && e.role !== "unknown" && e.role !== "new_wallet" ? `${e.label} ${short(address)} ` : `未标注地址 ${short(address)}`;
}

function nearestClose(closes: [number, number][], ms: number) {
  let best: number | null = null, d = Infinity;
  for (const [t, p] of closes) if (Math.abs(t - ms) < d) { d = Math.abs(t - ms); best = p; }
  return best;
}
function fmtPrice(p: number) { return p >= 1 ? p.toFixed(3) : p.toPrecision(3); }
function cn(n: number) { return ["零", "一", "两", "三", "四", "五"][n] ?? String(n); }
function chainName(c: ProbeChain) { return c === "ethereum" ? "Ethereum" : c === "bsc" ? "BSC" : "Base"; }
