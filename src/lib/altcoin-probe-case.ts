// 山寨尽调: turn one coin's trace + market data into a ProbeCase card (pure; the AI only rewrites verdict/why/next).
import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
import type { ProbeCase, ProbeChain, ProbeTag } from "./altcoin-probe-types.ts";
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
};

const pct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
const usdWan = (v: number) => (v >= 1e8 ? `${(v / 1e8).toFixed(2)} 亿美元` : `${Math.max(1, Math.round(v / 1e4))} 万美元`);
const hm = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
const span = (ms: number) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))} 分钟` : `${Math.round(ms / 3600_000)} 小时`);
const exchangeLabel = (trace: TraceResult, exchange: string) =>
  [...trace.nodes.values()].find(n => n.kind === "exchange" && n.exchange === exchange)?.entity?.label ?? exchange;

export function buildProbeCase(input: CaseInput): ProbeCase | null {
  const { trace, price } = input;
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
      : `${projectAttributed ? "项目方" : "大户"} ${short(flow.sources[0])}`;
    const ex = exchangeLabel(trace, flow.exchange);
    const split = flow.depositAddresses.length > 1 ? `，拆成 ${flow.depositAddresses.length} 笔归集` : "";
    // Duration runs from the source's first send (path row 1), not from the first landing on the exchange.
    const startMs = Math.min(flow.firstMs, ...trace.path.map(r => r.fromMs));
    const headline = `${srcText} ${span(flow.lastMs - startMs)}内打进 ${flow.exchange} ${wan(flow.amount)}枚${split}`;
    const shared = s0?.sharedOwnersWith?.length ? `两个多签共用 ${s0.sharedOwnersWith.length} 个签名人 · ` : "";
    const priceAtFirst = nearestClose(input.closes, flow.firstMs);
    const after = priceAtFirst ? (price >= priceAtFirst ? "到账后币价没被砸" : `到账后币价 ${pct((100 * (price - priceAtFirst)) / priceAtFirst)}`) : "";
    const amountUsd = flow.amount * price;
    return {
      ...common, tag, headline,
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
  const big = trace.withdrawals.filter(w => w.amount * price >= CASE_RULES.minUsd / 2 && !trace.nodes.get(w.to)?.entity && w.to !== activeAddress);
  const total = big.reduce((s, w) => s + w.amount, 0);
  if (!big.length || total * price < CASE_RULES.minUsd) {
    const amountTokens = receipts.reduce((sum, t) => sum + t.amount, 0);
    const amountUsd = amountTokens * price;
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

export function shouldPush(c: ProbeCase) {
  return (c.tag === "项目方充值" || c.tag === "大户充值") && c.amountUsd >= CASE_RULES.pushUsd;
}

function nearestClose(closes: [number, number][], ms: number) {
  let best: number | null = null, d = Infinity;
  for (const [t, p] of closes) if (Math.abs(t - ms) < d) { d = Math.abs(t - ms); best = p; }
  return best;
}
function fmtPrice(p: number) { return p >= 1 ? p.toFixed(3) : p.toPrecision(3); }
function cn(n: number) { return ["零", "一", "两", "三", "四", "五"][n] ?? String(n); }
function chainName(c: ProbeChain) { return c === "ethereum" ? "Ethereum" : c === "bsc" ? "BSC" : "Base"; }
