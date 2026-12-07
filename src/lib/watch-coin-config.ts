// 重点监控币：one coin at a time, chosen by WATCH_COIN (default BTW). Everything coin-specific lives in one
// WatchCoinConfig, so switching coins means adding an entry here, not touching the worker or the page.
// Due-diligence text is a dated research snapshot with sources; live numbers come from the worker.
import type { EnvLike } from "./important-push-types.ts";

export type AddressRole = "vesting" | "project" | "treasury" | "exchange" | "dex" | "holder";

export type KnownAddress = {
  address: string;
  label: string;
  role: AddressRole;
  /** How we know: "链上推算" for our own inference, otherwise the public source. */
  basis: string;
};

/**
 * One linear tranche: `amount` tokens on `day` of each month, `count` times from `firstMonth` (YYYY-MM); the last
 * release takes whatever is left of `total`, so the tranches add up exactly to the locked supply.
 */
export type VestingTranche = {
  key: string;
  label: string;
  firstMonth: string;
  count: number;
  total: number;
  amount: number;
  day: number;
  /** "链上已确认" once observed on chain, otherwise the public source and its caveat. */
  basis: string;
};

export type Allocation = { label: string; pct: number; vesting: string };

/** A lockup contract (on Ethereum for BTW) holding one tranche: monthly accrual that the project must claim. */
export type Lockup = { key: string; tranche: string; label: string; address: string };

export type WatchCoinConfig = {
  symbol: string;
  name: string;
  perp: string;
  /**
   * `rpc` is the free node for live polling (it keeps ~1.5 days of logs). Archive nodes come from the
   * WATCH_COIN_BSC_RPC env (comma separated, they carry API keys) and enable full history from `deployBlock`.
   */
  chain: { id: "bsc"; name: string; explorer: string; rpc: string[]; deployBlock: number };
  /**
   * With an archive node, all transfers are backfilled this many days back (hourly flows, exchange deposits). The key
   * addresses (project, treasury, bridge, deployer) are scanned back to deployment regardless. Raising it later resumes
   * the backfill from where it stopped.
   */
  historyDays: number;
  /**
   * Uniswap-V3-style pool (with a stablecoin) whose `slot0` at a past block prices the archive backfill. Read from the
   * archive node itself, so old transfers are priced at their own hours with no third-party price service.
   */
  pricePool: { address: string; baseIsToken0: boolean; baseDecimals: number; quoteDecimals: number } | null;
  contract: string;
  decimals: number;
  totalSupply: number;
  tgeAt: string;
  /** Bithumb KRW market, e.g. "BTW_KRW"; null when not listed. */
  bithumb: string | null;
  defillama: string | null;
  allocations: Allocation[];
  tranches: VestingTranche[];
  /**
   * The contract holding the supply that is not on this chain (for BTW the LayerZero adapter: the locked tranches live
   * on Ethereum). Its balance drop means tokens were bridged in, i.e. claimed and brought to BSC.
   */
  vestingContract: string;
  /** Where the lockups actually are; read every cycle (claimable, claimed, parameter changes). */
  ethereum: { rpc: string[]; explorer: string; token: string; lockups: Lockup[] } | null;
  /** Venues whose listing would move the price; checked every 15 minutes, pushed once when one appears. */
  listings: { upbit: string | null; binanceSpot: string | null };
  /** Market signals against a short position. */
  shortRisk: { fundingRate: number; oiRisePct: number; oiWindowMs: number; priceFlatPct: number; premiumPct: number; premiumJumpPts: number };
  addresses: KnownAddress[];
  thresholds: {
    /** Transfers at or above this USD value are listed individually. */
    largeUsd: number;
    /** Stored (for later filtering) from this value; smaller ones only feed the hourly flow totals. */
    storeUsd: number;
    /** Push: a top-10 holder moving at least this much into an exchange. */
    holderDepositUsd: number;
    /** Push: anyone moving at least this much into an exchange in one transfer. */
    bigDepositUsd: number;
    /** Push: reminder this long before each scheduled unlock. */
    unlockReminderMs: number;
    /** Push: tokens bridged in (claimed lockups reaching BSC); smaller ones are bridge tests. */
    bridgeInTokens: number;
    /** Push: exchange reserves up at least this much in 24 h (both conditions). */
    reserveJumpTokens: number;
    reserveJumpPct: number;
  };
  diligence: {
    asOf: string;
    overview: string[];
    facts: { label: string; value: string }[];
    findings: { title: string; body: string; tone: "risk" | "neutral" | "positive" }[];
    catalysts: { date: string; text: string }[];
    sources: { label: string; url: string }[];
  };
};

const BTW: WatchCoinConfig = {
  symbol: "BTW",
  name: "Bitway",
  perp: "BTWUSDT",
  chain: {
    id: "bsc",
    name: "BNB Smart Chain",
    explorer: "https://bscscan.com",
    // Free full nodes keep only about 1.5 days of logs, so the worker must poll steadily (every 5 minutes).
    rpc: ["https://bsc-rpc.publicnode.com"],
    deployBlock: 72_170_674,
  },
  historyDays: 90,
  // BTW/USDT 0.3%, created at TGE; token0 = BTW, token1 = BSC USDT (18 decimals).
  pricePool: { address: "0xf7b5a9b7ef764606f900c9c1db39afc682049bc4", baseIsToken0: true, baseDecimals: 18, quoteDecimals: 18 },
  contract: "0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa",
  decimals: 18,
  totalSupply: 10_000_000_000,
  tgeAt: "2026-03-02T08:00:00Z",
  bithumb: "BTW_KRW",
  defillama: "bitway",
  allocations: [
    { label: "社区", pct: 26.67, vesting: "TGE 释放 7.5%，其余按月线性" },
    { label: "生态", pct: 20, vesting: "TGE 释放 15%，其余按月线性" },
    { label: "团队", pct: 20, vesting: "锁 12 个月，之后 36 个月线性" },
    { label: "投资方", pct: 16.33, vesting: "锁 12 个月，之后 24 个月线性" },
    { label: "合作方", pct: 12, vesting: "TGE 全部释放" },
    { label: "流动性", pct: 5, vesting: "TGE 全部释放" },
  ],
  // Read from the Ethereum lockup contracts (startTime, period count, getAvailableAmount, also simulated at future
  // dates): every tranche accrues on the 2nd of each month from TGE; the project claims when it wants.
  tranches: [
    {
      key: "community",
      label: "社区",
      firstMonth: "2026-04",
      count: 41,
      total: 2_466_766_667,
      amount: 60_165_041,
      day: 2,
      basis: "以太坊锁仓 0x8549…bf99（链上已确认）：TGE 后每月 2 日累积 60,165,041 枚，需项目方领取",
    },
    {
      key: "ecosystem",
      label: "生态",
      firstMonth: "2026-04",
      count: 41,
      total: 1_700_000_000,
      amount: 41_463_415,
      day: 2,
      basis: "以太坊锁仓 0x0f61…6fde（链上已确认）：TGE 后每月 2 日累积 41,463,415 枚，需项目方领取",
    },
    {
      key: "team",
      label: "团队",
      firstMonth: "2027-03",
      count: 36,
      total: 2_000_000_000,
      amount: 2_000_000_000 / 36,
      day: 2,
      basis: "以太坊锁仓 0x7172…b2b4（链上已确认，合约模拟 2027-03-02 起可领）：36 个月",
    },
    {
      key: "backers",
      label: "投资方",
      firstMonth: "2027-03",
      count: 24,
      total: 1_633_233_333,
      amount: 1_633_233_333 / 24,
      day: 2,
      basis: "以太坊锁仓 0x729d…1436（链上已确认，合约模拟 2027-03-02 起可领）：24 个月",
    },
  ],
  vestingContract: "0x76d77531258b4dddfa4087e97a6c89bc0f0f1e50",
  addresses: [
    { address: "0x76d77531258b4dddfa4087e97a6c89bc0f0f1e50", label: "LayerZero 跨链合约", role: "vesting", basis: "链上已确认：OFT Adapter，对端是以太坊 0x3a63…d25d；锁着的就是以太坊上 4 份锁仓的币" },
    { address: "0x7d455713a6e14967fa145c7f5204122aebfd9256", label: "项目方 · 解锁接收", role: "project", basis: "链上已确认：部署地址转入 95 亿枚后分发；领取的解锁份额跨链回 BSC 都进这里" },
    { address: "0xcd3e5e5ca176af4958ee33e346cc5ee93eca73d7", label: "Safe 多签（约 12%）", role: "treasury", basis: "链上已确认：2026-04 和 07 由项目地址转入约 12.8 亿枚，份额与合作方 12% 吻合" },
    { address: "0x8dafd691ef82f90b23fddb10a67d782f04073bd3", label: "部署地址", role: "project", basis: "链上已确认：铸造时收到全部 100 亿枚" },
    { address: "0x0d0707963952f2fba59dd06f2b425ace40b492fe", label: "Gate", role: "exchange", basis: "BscScan 标签" },
    { address: "0x1ab4973a48dc892cd9971ece8e01dcc7688f8f23", label: "Bitget", role: "exchange", basis: "BscScan 标签（Bitget 6）；2026-12-07 核对：nonce 1,300 万，BTW 进出 318 笔" },
    { address: "0x4982085c9e2f89f2ecb8131eca71afad896e89cb", label: "MEXC", role: "exchange", basis: "BscScan 标签" },
    { address: "0x0211f3cedbef3143223d3acf0e589747933e8527", label: "MEXC", role: "exchange", basis: "BscScan 标签" },
    { address: "0x2e8f79ad740de90dc5f5a9f0d8d9661a60725e64", label: "MEXC", role: "exchange", basis: "BscScan 标签" },
    { address: "0x8c128dba2cb66399341aa877315be1054be75da8", label: "BitMart", role: "exchange", basis: "BscScan 标签" },
    { address: "0x328130164d0f2b9d7a52edc73b3632e713ff0ec6", label: "BitMart", role: "exchange", basis: "BscScan 标签" },
    { address: "0x53f78a071d04224b8e254e243fffc6d9f2f3fa23", label: "KuCoin", role: "exchange", basis: "BscScan 标签" },
    { address: "0xefdca55e4bce6c1d535cb2d0687b5567eef2ae83", label: "HTX", role: "exchange", basis: "BscScan 标签" },
    { address: "0x8894e0a0c962cb723c1976a4421c95949be2d4e3", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0xf977814e90da44bfa03b6295a0616a897441acec", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0xe2fc31f816a9b94326492132018c3aecc4a93ae1", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0x3c783c21a0383057d128bae431894a5c19f9cf06", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0xdccf3b77da55107280bd850ea519df3705d1a75a", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0xeb2d2f1b8c558a40207669291fda468e50c8a0bb", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0x161ba15a5f335c9f06bb5bbb0a9ce14076fbb645", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0x515b72ed8a97f42c568d6a143232775018f133c8", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0xa180fe01b906a1be37be6c534a3300785b20d947", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0x73f5ebe90f27b46ea12e5795d16c4b408b19cc6f", label: "Binance", role: "exchange", basis: "BscScan 标签" },
    { address: "0xf7b5a9b7ef764606f900c9c1db39afc682049bc4", label: "Uniswap V3 池 0.3%", role: "dex", basis: "GoPlus" },
    { address: "0x94a177b18c83123e6b6202191dcdd092e5638fcb", label: "Uniswap V3 池 1%", role: "dex", basis: "GoPlus" },
    { address: "0xbf93f4589ad734b78dd9044c3cdb42c714111429", label: "PancakeSwap V3 池", role: "dex", basis: "GoPlus" },
    { address: "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df", label: "Uniswap V4", role: "dex", basis: "GoPlus" },
  ],
  thresholds: { largeUsd: 100_000, storeUsd: 20_000, holderDepositUsd: 500_000, bigDepositUsd: 1_000_000, unlockReminderMs: 24 * 3_600_000,
    bridgeInTokens: 1_000_000, reserveJumpTokens: 20_000_000, reserveJumpPct: 10 },
  ethereum: {
    rpc: ["https://ethereum-rpc.publicnode.com"],
    explorer: "https://etherscan.io",
    token: "0x3a63de3572c69a1307ff08394f3ee7702c16d25d",
    lockups: [
      { key: "community", tranche: "community", label: "社区", address: "0x8549f3c2def32734c27c57f16dc188f8c935bf99" },
      { key: "ecosystem", tranche: "ecosystem", label: "生态", address: "0x0f614ec11588e9cb53ad3c45de5dd71adc8f6fde" },
      { key: "team", tranche: "team", label: "团队", address: "0x71720ef192f5ae7ff616904feae4a7ec272ab2b4" },
      { key: "backers", tranche: "backers", label: "投资方", address: "0x729d894f658a12b562f372bf5cb6c039a1531436" },
    ],
  },
  listings: { upbit: "BTW", binanceSpot: "BTWUSDT" },
  shortRisk: { fundingRate: -0.001, oiRisePct: 20, oiWindowMs: 4 * 3_600_000, priceFlatPct: -1, premiumPct: 5, premiumJumpPts: 3 },
  diligence: {
    asOf: "2026-12-07",
    overview: [
      "Bitway 主打 BTCfi：比特币借贷与收益产品（Bitway Earn），代币 BTW 发在 BNB Chain，2026-03-02 TGE，首发 Binance Alpha，同日上 HTX、MEXC 等。",
      "11/27 Bithumb 开通 BTW/KRW，一周涨约 160%；12/4 在大盘普跌中再涨约 28% 至 $2.9 上方，突破 10/14 前高 $2.75。没有查到对应的项目新闻。",
    ],
    facts: [
      { label: "合约", value: "BEP-20 · 已开源 · 不可增发 · 非代理 · 无买卖税（GoPlus）" },
      { label: "总量", value: "100 亿枚" },
      { label: "审计", value: "BlockSec（Earn）、Salus（Earn 与代币）" },
      { label: "主要交易地", value: "Binance 永续、Bithumb 韩元、Gate、MEXC、HTX；链上 DEX 流动性仅约 20 万美元" },
    ],
    findings: [
      { tone: "risk", title: "锁仓在以太坊，解锁要项目方主动领取", body: "BSC 上的 0x76d7… 是 LayerZero 跨链合约，不是解锁合约。4 份锁仓（社区、生态、团队、投资方）在以太坊上，从 TGE 起每月 2 日累积，项目方领取后跨链回 BSC。8 月 8 日领过一次（5 期，5.08 亿枚），之后没再领：已解锁未领取的份额随时可以一次性领出。" },
      { tone: "risk", title: "锁仓合约可被管理员提走", body: "以太坊锁仓是可升级代理，带 emergencyWithdraw 和 setStartTime：管理员（0x082b… 与 Safe 0xd1e8…）在技术上能绕过时间表。本页每 5 分钟读一次，参数被改或余额异常减少都会推送。" },
      { tone: "risk", title: "真实流通盘很小", body: "以太坊锁仓约 72.9%，BSC 项目地址 5.1%（领出后一直没动），Safe 多签 12%。三者合计约 90%，市场上真正流通的大约 10 亿枚。" },
      { tone: "risk", title: "估值与基本面严重背离", body: "DefiLlama 上 Bitway Earn 的 TVL 约 2,500 万美元，而按全部 100 亿枚计算的完全稀释估值（FDV）在 250 亿美元以上，是 TVL 的上千倍。" },
      { tone: "risk", title: "2027-03 起月度解锁翻倍", body: "合约模拟确认：团队和投资方 2027-03-02 起每月可领，月度解锁从 1.02 亿枚升到约 2.26 亿枚。" },
    ],
    catalysts: [
      { date: "2026-03-02", text: "TGE，Binance Alpha 首发" },
      { date: "2026-04-02", text: "社区＋生态首次月度解锁（以太坊锁仓，需领取）" },
      { date: "2026-08-08", text: "项目方领取 5 期（5.08 亿枚）并跨链回 BSC，至今未动" },
      { date: "2026-10-14", text: "前高 $2.75" },
      { date: "2026-11-27", text: "Bithumb 开通 BTW/KRW" },
      { date: "2026-12-04", text: "大盘普跌中单日 +28%，创新高" },
      { date: "2026-12-05", text: "跨链测试：1 枚 BSC→以太坊，次日 1 枚以太坊→BSC 到新地址 0x16ec…" },
    ],
    sources: [
      { label: "GoPlus 合约安全与前十持仓", url: "https://gopluslabs.io/token-security/56/0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa" },
      { label: "DefiLlama · Bitway Earn", url: "https://defillama.com/protocol/bitway" },
      { label: "Tokenomist · Bitway", url: "https://tokenomist.ai/bitway" },
      { label: "Bithumb 上币（BitcoinWorld）", url: "https://bitcoinworld.co.in/bitway-btw-160-percent-bithumb-listing/" },
      { label: "BscScan · BTW", url: "https://bscscan.com/token/0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa" },
      { label: "Etherscan · BTW（以太坊 OFT）", url: "https://etherscan.io/token/0x3a63de3572c69a1307ff08394f3ee7702c16d25d" },
    ],
  },
};

export const WATCH_COINS: Record<string, WatchCoinConfig> = { BTW };

/** One coin: `symbol` when given and known, else WATCH_COIN, else the first watched coin. */
export function getWatchCoin(env: EnvLike = process.env, symbol?: string | null): WatchCoinConfig {
  const wanted = symbol?.trim().toUpperCase();
  if (wanted && WATCH_COINS[wanted]) return WATCH_COINS[wanted];
  const key = env.WATCH_COIN?.trim().toUpperCase() || getWatchCoins(env)[0]?.symbol || "BTW";
  return WATCH_COINS[key] ?? BTW;
}

/** The coins collected and shown: WATCH_COINS (comma separated), else WATCH_COIN, else BTW. Unknown symbols are skipped. */
export function getWatchCoins(env: EnvLike = process.env): WatchCoinConfig[] {
  const list = (env.WATCH_COINS ?? env.WATCH_COIN ?? "BTW").split(/[\s,]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  const coins = [...new Set(list)].map(s => WATCH_COINS[s]).filter((c): c is WatchCoinConfig => Boolean(c));
  return coins.length ? coins : [BTW];
}

/** Ethereum RPC for the lockups: WATCH_COIN_ETH_RPC (keys, env only) first, then the coin's free node. */
export function ethereumRpc(coin: WatchCoinConfig, env: EnvLike = process.env) {
  const extra = (env.WATCH_COIN_ETH_RPC ?? "").split(/[\s,]+/).map(url => url.trim()).filter(url => /^https:\/\//.test(url));
  return [...extra, ...(coin.ethereum?.rpc ?? [])];
}

/** Archive RPC endpoints with keys, from env only (never in the repo or in logs). */
export function archiveRpc(env: EnvLike = process.env) {
  return (env.WATCH_COIN_BSC_RPC ?? "").split(/[\s,]+/).map(url => url.trim()).filter(url => /^https:\/\//.test(url));
}

export function addressBook(coin: WatchCoinConfig) {
  return new Map(coin.addresses.map(entry => [entry.address.toLowerCase(), entry]));
}
