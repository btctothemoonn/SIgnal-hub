// 山寨尽调 data contract. The worker (Claude) fills ProbeSnapshot; the label library (Codex) answers
// LabelLookup; the page (Antigravity) only renders ProbeSnapshot. Keep this file the single source of shape.

export type ProbeChain = "ethereum" | "bsc" | "base";

/** Who an address is. `source` says how we know, shown as small print on the page. */
export type EntityRole =
  | "exchange_hot"   // known exchange hot/cold wallet
  | "exchange_deposit" // inferred personal deposit address (forwards most outflow to one exchange)
  | "market_maker"
  | "project"        // project / foundation / team (incl. its multisig)
  | "multisig"       // multisig with unknown owner
  | "whale"          // top holder, not otherwise known
  | "kol"            // named person (e.g. Arthur Hayes)
  | "dex"
  | "bridge"
  | "new_wallet"     // first activity < 7 days ago
  | "unknown";

export type ProbeEntity = {
  address: string;
  chain: ProbeChain;
  label: string;          // e.g. "KuCoin 20", "多签 0xac76", "Arthur Hayes"
  role: EntityRole;
  exchange?: string;      // for exchange_hot / exchange_deposit: "KuCoin"
  safe?: { threshold: number; owners: number; sharedOwnersWith?: string[] };
  walletSimple?: { threshold: number; owners: number };
  source: "label_db" | "own_db" | "arkham" | "inferred" | "safe_probe" | "nonce";
  /** Where a label came from (source + verification), kept as evidence on internal sweeps. */
  labelSource?: string;
};

export type LabelLookup = (chain: ProbeChain, address: string) => ProbeEntity | null;

export const PROBE_ATTRIBUTION_VERSION = "altcoin-probe-v2";

/** Evidence for one mined Transfer log. Raw units preserve ERC-20 precision. */
export type ProbeTransferEvidence = {
  chain?: ProbeChain; // Older stored evidence inherits the card's chain.
  tx: string;
  blockNumber: number;
  blockHash: string;
  transactionIndex: number;
  logIndex: number;
  /** Block time. NaN (stored as null) together with `timeUnknown` when the log's block time was not read. */
  atMs: number;
  timeUnknown?: boolean;
  from: string;
  to: string;
  rawAmount: string;
  decimals: number;
  amount: number;
  creditedAmount: number;
};

/** One hop of the money path table. */
export type ProbePathRow = {
  fromMs: number;
  toMs: number;           // same as fromMs for a single transfer; a window for grouped hops
  from: string;           // display text, e.g. "多签 0xac76"
  to: string;             // e.g. "中转 0x8679" or "6 个充值地址"
  amount: number;         // tokens
  amountText: string;     // "1620 万" or "724 — 907 万 / 笔"
  transfers?: ProbeTransferEvidence[];
  highlight: boolean;     // the hop that lands on an exchange / the key move
};

export type ProbeTag =
  | "项目方充值" | "大户充值" | "名人买入" | "提币新地址" | "做市商" | "量化空军" | "囤币" | "大额转入"
  | "交易所内部归集" | "集中提币后批量分发" | "批量分发" | "多签集中提币";

/** One deposit→hot-wallet sweep inside an exchange, with the label evidence for both ends. */
export type ProbeInternalSweep = {
  exchange: string;
  from: { address: string; label: string; status: "已标注" | "行为推断"; source: string };
  to: { address: string; label: string; source: string };
  amount: number;
  attributed: number;
  transfer: ProbeTransferEvidence;
};

export type ProbeCase = {
  attributionVersion?: typeof PROBE_ATTRIBUTION_VERSION;
  id: string;             // `${symbol}-${openedAtMs}`
  symbol: string;         // "EDEN"
  chain: ProbeChain;
  contract: string;
  openedAtMs: number;
  updatedAtMs: number;
  trigger: "running" | "exit" | "gain24h";
  change24hPct: number;
  price: number;
  tag: ProbeTag;
  headline: string;       // "两个 3/4 多签 2 小时内打进 KuCoin 4720 万枚，拆成 6 笔归集"
  detail: string;         // one grey line under the headline
  amountTokens: number;
  amountUsd: number;
  amountTone: "sell" | "buy" | "neutral"; // orange/red = 进交易所, green = 买入/提出, blue = 新地址
  stats: { label: string; value: string; sub: string; tone: "up" | "down" | "warn" | "info" }[]; // 4 cards
  path: ProbePathRow[];
  derivatives: { oiChange24hPct: number | null; retailLongShort: number | null; topLongShort: number | null; hlPosition: string | null };
  why: string[];          // 「为什么说…」 3 lines, may contain **bold**
  next: string[];         // 「接下来看」 3 lines
  verdict: string;        // one-sentence judgement (MiniMax, or rule template)
  verdictSource: "minimax" | "rule";
  priceSeries: [number, number][];       // 1h closes [ms, price] over the case window
  markers: { atMs: number; amount: number; text: string }[]; // bubbles on the price line
  sources: string[];
  /** Exchange-internal sweeps seen in this scan; never counted as external inflow. */
  internalSweeps?: ProbeInternalSweep[];
  /** Batch distribution summary for the 集中提币后批量分发 card (full event lives in the case ledger). */
  dispersal?: {
    id: string; source: string; exchange: string | null; firstAmount: number | null;
    /** Other coins the sender received after the origin, and outflow neither of them covers (inventory never seen). */
    otherIn: number; unattributed: number;
    distributed: number; remaining: number | null; recipients: number;
    /** Recipients with no earlier receipt of this token in the scanned logs (wallet age not checked). */
    freshRecipients: number;
    /** Gas top-ups are not collected yet, so only token follow-ups are counted. */
    followUps: { exchange: number; secondary: number; swap: number; truncated: boolean };
    scans: number; truncated: boolean;
  };
  /** Same-signer Safe cluster summary for the 多签集中提币 card. */
  multisig?: {
    ownerKey: string; owners: number;
    safes: { address: string; threshold: number; withdrawn: number; balance: number | null; balanceAtMs?: number | null }[];
    byExchange: { exchange: string; amount: number; transfers: number }[]; total: number; firstMs: number; lastMs: number;
    /** False when some signer set could only be read at the current block (「仅当前签名人相同」). */
    ownersVerified: boolean;
  };
  /** The source was not identified (single hop from an unlabelled address straight into a hot wallet): never pushed. */
  unverifiedSource?: boolean;
  /** Why coverage is partial: missing circulating supply, rate-limited node, unsupported chain. */
  coverage?: string[];
};

export type ProbeSnapshot = {
  generatedAtMs: number;
  dayVerdict: string | null; // 「今日判断」 across cases
  cases: ProbeCase[];
  calendar: { atMs: number; text: string }[]; // 「接下来看」 FOMC/CPI/unlocks
  errors: string[];
  /** Coins whose chains are not covered (e.g. Sui), shown next to errors. */
  coverage?: string[];
};
