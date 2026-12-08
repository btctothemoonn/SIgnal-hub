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

/**
 * Supply held off the market on Ethereum. "lockup": a vesting contract (BTW) with monthly accrual the project must
 * claim (claimed / claimable / parameters are read). "safe": a plain multisig (PIEVERSE) where nothing enforces the
 * schedule; only its balance is read, and any outflow is pushed.
 */
export type Lockup = { key: string; tranche: string | null; label: string; address: string; kind?: "lockup" | "safe" };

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
  vestingContract: string | null;
  /** How the page and pushes describe the locked supply (it differs per coin: a lockup contract, or project Safes). */
  wording: { locked: string; supplyNote: string; unlockNote: string };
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
    /** Push: a project Safe (lockup kind "safe") sending at least this much; only its signers can move it, so keep it low. */
    vaultOutTokens: number;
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

/** Exchange hot wallets on BSC (the same wallets serve every token). */
const EXCHANGES: KnownAddress[] = [
    { address: "0x0d0707963952f2fba59dd06f2b425ace40b492fe", label: "Gate", role: "exchange", basis: "BscScan 标签" },
    { address: "0x1ab4973a48dc892cd9971ece8e01dcc7688f8f23", label: "Bitget", role: "exchange", basis: "BscScan 标签（Bitget 6）；2026-12-07 核对：nonce 1,300 万" },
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
    { address: "0xf89d7b9c864f589bbf53a82105107622b35eaa40", label: "Bybit", role: "exchange", basis: "Etherscan 标签（Bybit Hot Wallet，BSC 同地址）；2026-12-08 核对：BSC nonce 2,100 万" },
];

/** DEX contracts shared by every BSC token: swaps through them count as DEX buys and sells. */
const SHARED_DEX: KnownAddress[] = [
  { address: "0x238a358808379702088667322f80ac48bad5e6c4", label: "PancakeSwap Infinity Vault", role: "dex", basis: "PancakeSwap 文档；2026-12-08 核对：PIEVERSE 每天约 9 万笔经过" },
];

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
  wording: {
    locked: "以太坊锁仓",
    supplyNote: "BSC 流通 = 总量 − 跨链合约 0x76d7…1e50 锁着的以太坊份额",
    unlockNote: "累积到以太坊锁仓，项目方领取后才流出",
  },
  addresses: [
    { address: "0x76d77531258b4dddfa4087e97a6c89bc0f0f1e50", label: "LayerZero 跨链合约", role: "vesting", basis: "链上已确认：OFT Adapter，对端是以太坊 0x3a63…d25d；锁着的就是以太坊上 4 份锁仓的币" },
    { address: "0x7d455713a6e14967fa145c7f5204122aebfd9256", label: "项目方 · 解锁接收", role: "project", basis: "链上已确认：部署地址转入 95 亿枚后分发；领取的解锁份额跨链回 BSC 都进这里" },
    { address: "0xcd3e5e5ca176af4958ee33e346cc5ee93eca73d7", label: "Safe 多签（约 12%）", role: "treasury", basis: "链上已确认：2026-04 和 07 由项目地址转入约 12.8 亿枚，份额与合作方 12% 吻合" },
    { address: "0x8dafd691ef82f90b23fddb10a67d782f04073bd3", label: "部署地址", role: "project", basis: "链上已确认：铸造时收到全部 100 亿枚" },
    ...EXCHANGES,
    ...SHARED_DEX,
    { address: "0xf7b5a9b7ef764606f900c9c1db39afc682049bc4", label: "Uniswap V3 池 0.3%", role: "dex", basis: "GoPlus" },
    { address: "0x94a177b18c83123e6b6202191dcdd092e5638fcb", label: "Uniswap V3 池 1%", role: "dex", basis: "GoPlus" },
    { address: "0xbf93f4589ad734b78dd9044c3cdb42c714111429", label: "PancakeSwap V3 池", role: "dex", basis: "GoPlus" },
    { address: "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df", label: "Uniswap V4", role: "dex", basis: "GoPlus" },
  ],
  thresholds: { largeUsd: 100_000, storeUsd: 20_000, holderDepositUsd: 500_000, bigDepositUsd: 1_000_000, unlockReminderMs: 24 * 3_600_000,
    bridgeInTokens: 1_000_000, vaultOutTokens: 1_000_000, reserveJumpTokens: 20_000_000, reserveJumpPct: 10 },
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

// PIEVERSE: token on Ethereum and BSC at the same address, burn-and-mint bridge (the two supplies add up to exactly 1B).
// Trading and most holders are on BSC (Binance Alpha, PancakeSwap: ~110k transfers a day vs ~450 on Ethereum), so BSC is
// the monitored chain. The unreleased supply sits in 2-of-3 Safes on Ethereum (same three signers as the token owner);
// no contract enforces the schedule, so the Safes' balances are read every cycle and any outflow is pushed.
const PIEVERSE: WatchCoinConfig = {
  symbol: "PIEVERSE",
  name: "Pieverse",
  perp: "PIEVERSEUSDT",
  chain: { id: "bsc", name: "BNB Smart Chain", explorer: "https://bscscan.com", rpc: ["https://bsc-rpc.publicnode.com"], deployBlock: 66_196_536 },
  // ~110k BSC transfers a day: 30 days is already ~3.4M transfers for the hourly flows; key addresses go back to deployment.
  historyDays: 30,
  // PIEVERSE/USDT 1% (the deepest V3 pool; the 0.3% one holds only a few thousand dollars and drifts). token0 = PIEVERSE.
  pricePool: { address: "0xbd90dc39ca2cb77556c6e9f77c3d72c0b34ef748", baseIsToken0: true, baseDecimals: 18, quoteDecimals: 18 },
  contract: "0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9",
  decimals: 18,
  totalSupply: 1_000_000_000,
  tgeAt: "2025-11-14T08:00:00Z",
  bithumb: "PIEVERSE_KRW",
  defillama: null,
  allocations: [
    { label: "社区增长", pct: 27.6, vesting: "TGE 释放 14.5%，其余 36 个月线性（第三方数据）" },
    { label: "生态与市场", pct: 27.4, vesting: "未公布细节" },
    { label: "团队与顾问", pct: 20, vesting: "锁 12 个月，之后线性" },
    { label: "投资方", pct: 15, vesting: "锁 12 个月，之后线性" },
    { label: "基金会储备", pct: 10, vesting: "未公布细节" },
  ],
  // Only the next release is public (Tokenomist: 2026-12-14, 36.19M, all five buckets). Later months repeat that amount
  // until the 632.4M not yet unlocked (1B − 367.6M) is used up, which lands in 2028 as Tokenomist says. An estimate:
  // replace with the real per-month table when it is published.
  tranches: [
    {
      key: "all",
      label: "五类合计",
      firstMonth: "2026-12",
      count: 18,
      total: 632_400_000,
      amount: 36_190_000,
      day: 14,
      basis: "Tokenomist：下一次 2026-12-14 解锁 3,619 万枚（五类合计），已解锁 3.676 亿；之后按同额估算到 2028 年。项目没有公布逐月数量，Safe 里的币也不受合约约束",
    },
  ],
  vestingContract: null,
  wording: {
    locked: "以太坊项目 Safe",
    supplyNote: "流通 = 总量 − 以太坊上 8 个项目 Safe（2/3 多签，签名人与代币 owner 相同）的余额",
    unlockNote: "按时间表到期，但币在项目 Safe 里，转出才会流入市场",
  },
  addresses: [
    { address: "0x0000000000000000000000000000000000000000", label: "跨链桥（BSC 铸造/销毁）", role: "vesting", basis: "链上已确认：两条链供应合计正好 10 亿，跨链时一边销毁一边铸造；BSC 上从零地址铸造就是从以太坊转入" },
    { address: "0x7a37945bf6c4a3a9454c4c808080ba6063304590", label: "部署地址", role: "project", basis: "GoPlus：合约创建者；也是以太坊各项目 Safe 的签名人之一，Safe 里的币都由它转入" },
    { address: "0xd18d0d81b640ec77dada51ea2178659e835caaa5", label: "代币 owner（BSC Safe）", role: "treasury", basis: "链上已确认：BSC 代币 owner，2/3 Safe" },
    ...EXCHANGES,
    ...SHARED_DEX,
    { address: "0xbd90dc39ca2cb77556c6e9f77c3d72c0b34ef748", label: "Uniswap V3 池 1%", role: "dex", basis: "GoPlus" },
    { address: "0x5f983a39df8bfa0763cbf3fa4321edc4f7c4b18b", label: "Uniswap V3 池 0.3%", role: "dex", basis: "GoPlus" },
  ],
  thresholds: { largeUsd: 100_000, storeUsd: 20_000, holderDepositUsd: 500_000, bigDepositUsd: 1_000_000, unlockReminderMs: 24 * 3_600_000,
    bridgeInTokens: 1_000_000, vaultOutTokens: 50_000, reserveJumpTokens: 3_000_000, reserveJumpPct: 10 },
  ethereum: {
    rpc: ["https://ethereum-rpc.publicnode.com"],
    explorer: "https://etherscan.io",
    token: "0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9",
    lockups: [
      { key: "safe-a", tranche: null, label: "项目 Safe A（初始 1.66 亿）", address: "0x82a4db55e5e2c9820e925a63f539a5d7c8bdb441", kind: "safe" },
      { key: "safe-b", tranche: null, label: "项目 Safe B（初始 1.5 亿）", address: "0xdef63ceee6ce11b75576b460c012136d8fd89ef4", kind: "safe" },
      { key: "safe-c", tranche: null, label: "项目 Safe C（初始 1.5 亿）", address: "0xa8bcbb04fdc56929d88b63ee842fc0c9da8d84dd", kind: "safe" },
      { key: "safe-d", tranche: null, label: "项目 Safe D（初始 1 亿）", address: "0x0df019931e0c7a6e884a46c8e9852a56a864990e", kind: "safe" },
      { key: "safe-e", tranche: null, label: "项目 Safe E（初始 5,000 万）", address: "0x3d4f0c1a5416ad1271679e91bc67a0fe5fb3c1d4", kind: "safe" },
      { key: "safe-f", tranche: null, label: "项目 Safe F（初始 5,500 万）", address: "0xef1f67b2828b77f479e86f8e5e28873646f4dff0", kind: "safe" },
      { key: "safe-g", tranche: null, label: "项目 Safe G（初始 2,750 万）", address: "0x053e49efc31c693ecc2ba26bc1817dd9e3cafab8", kind: "safe" },
      { key: "safe-h", tranche: null, label: "项目 Safe H（初始 2,000 万）", address: "0xf9b15a93ef0de78f4a2670650d1990b5edf44f65", kind: "safe" },
    ],
  },
  listings: { upbit: null, binanceSpot: "PIEVERSEUSDT" },
  shortRisk: { fundingRate: -0.001, oiRisePct: 20, oiWindowMs: 4 * 3_600_000, priceFlatPct: -1, premiumPct: 5, premiumJumpPts: 3 },
  diligence: {
    asOf: "2026-12-08",
    overview: [
      "Pieverse 做 Web3 个人 AI 代理（Pip）和链上支付合规（x402b），代币在 BNB Chain 和以太坊同地址发行，2025-11-14 TGE，Binance Alpha 首发，Binance 永续同日上线。",
      "韩国两家都有：Upbit 韩元成交最大（约 4,000 万美元/天），Bithumb 也上了（充提走以太坊）。另有 Bybit、Gate、Kraken 等现货。",
    ],
    facts: [
      { label: "合约", value: "已开源 · 非代理 · 无买卖税；可增发（跨链桥铸造用）、有隐藏 owner 标记（GoPlus）" },
      { label: "总量", value: "10 亿枚：以太坊约 9.09 亿、BSC 约 0.91 亿（跨链销毁再铸造，两边合计正好 10 亿）" },
      { label: "未流通", value: "以太坊 8 个项目 Safe 合计约 6.9 亿枚，自 2025-10 转入后只有一个 Safe 动过（5 次各转出 500 万）" },
      { label: "主要交易地", value: "Binance 永续、Upbit/Bithumb 韩元、Bybit、Gate；BSC 链上 PancakeSwap 每天上千万美元" },
    ],
    findings: [
      { tone: "risk", title: "解锁不受合约约束", body: "未流通的币不在锁仓合约里，而是在以太坊上 8 个 2/3 多签 Safe 里，签名人就是部署地址和另外两个地址。时间表只是公告，项目方随时可以转出；反过来，到期了不转也不会流入市场。本页每 5 分钟读一次这些 Safe 的余额，转出 ≥5 万枚就推送。" },
      { tone: "risk", title: "11-14 内部份额已到期", body: "团队、顾问和投资方的 12 个月锁定期 2026-11-14 结束，之后按月线性释放；Tokenomist 显示下一次 12-14 解锁 3,619 万枚，约占已解锁量的 9.8%。到目前为止这几个大 Safe 一枚都没转出。" },
      { tone: "neutral", title: "数据口径不一", body: "Tokenomist 同一页给出流通 2.75 亿、已解锁 3.68 亿；链上 Safe 之外约 3.07 亿。逐月数量项目没有公布，本页按 3,619 万枚/月估算。" },
      { tone: "risk", title: "合约可增发", body: "代币带铸造权限（跨链桥用），owner 是 2/3 Safe。两边总供应合计应始终等于 10 亿，若超出就是增发。" },
    ],
    catalysts: [
      { date: "2025-11-14", text: "TGE，Binance Alpha 首发，Binance 永续上线" },
      { date: "2026-11-14", text: "团队、顾问、投资方 12 个月锁定期结束" },
      { date: "2026-12-14", text: "下一次解锁 3,619 万枚（Tokenomist）" },
    ],
    sources: [
      { label: "GoPlus 合约安全（BSC）", url: "https://gopluslabs.io/token-security/56/0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9" },
      { label: "Tokenomist · Pieverse", url: "https://tokenomist.ai/pieverse" },
      { label: "Coinranking：内部份额 11-14 解锁", url: "https://coinranking.com/news/pieverse-insider-token-lockup-ends-november-14-starting-linear" },
      { label: "Mobee：代币分配", url: "https://mobee.com/en/mobee-academy/blog/pieverse-token" },
      { label: "BscScan · PIEVERSE", url: "https://bscscan.com/token/0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9" },
      { label: "Etherscan · PIEVERSE", url: "https://etherscan.io/token/0x0e63b9c287e32a05e6b9ab8ee8df88a2760225a9" },
    ],
  },
};
export const WATCH_COINS: Record<string, WatchCoinConfig> = { BTW, PIEVERSE };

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
