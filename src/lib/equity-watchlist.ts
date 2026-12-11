// The US equities board watches an AI-chain list plus whatever is held, not every stock perpetual on Binance.
// Source: the 2026-12-08 review of the 212 EQUITY contracts (AI chain kept, non-AI removed), the owner's
// calls on the edge cases, the US top 20 by market cap, and Asian AI contracts shown as 24h markets.
// Pure and browser-safe. Symbols are tickers without the USDT suffix. See docs/market-equities.md.
import { LEVERAGED } from "./market-equities.ts";

export type WatchCategory =
  | "AI 芯片" | "代工设备" | "存储 HBM/DRAM" | "NAND/SSD" | "硬盘" | "网络光模块" | "服务器电力散热"
  | "云厂商" | "自建算力大客户" | "AI 软件" | "ETF" | "市值前 20 非 AI" | "加密股" | "航天" | "量子" | "其他";

/** Category order on the board. */
export const WATCH_CATEGORIES: readonly WatchCategory[] = [
  "AI 芯片", "代工设备", "存储 HBM/DRAM", "NAND/SSD", "硬盘", "网络光模块", "服务器电力散热",
  "云厂商", "自建算力大客户", "AI 软件", "ETF", "市值前 20 非 AI", "加密股", "航天", "量子", "其他",
];

type Entry = readonly [ticker: string, name: string];

/** US-session contracts (Binance underlying EQUITY), by category. */
export const US_WATCHLIST: Record<WatchCategory, readonly Entry[]> = {
  "AI 芯片": [["NVDA", "英伟达"], ["AMD", "AMD"], ["AVGO", "博通"], ["MRVL", "Marvell"], ["ARM", "Arm"], ["INTC", "英特尔"],
    ["INTW", "英特尔 杠杆"], ["QCOM", "高通"], ["CBRS", "Cerebras"], ["TXN", "德州仪器"], ["STM", "意法半导体"], ["SNPS", "新思科技 EDA"]],
  "代工设备": [["TSM", "台积电"], ["ASML", "ASML"], ["AMAT", "应用材料"], ["LRCX", "泛林"], ["KLAC", "科磊"], ["TER", "泰瑞达"], ["AXTI", "AXT 衬底"]],
  "存储 HBM/DRAM": [["MU", "美光"], ["SKHY", "SK海力士 ADR"], ["DRAM", "Roundhill 存储 ETF"], ["RAM", "DRAM 2x"], ["PENG", "Penguin Solutions"],
    ["MUU", "美光 2x"], ["SKUU", "海力士 2x"], ["SKDD", "海力士 反向 2x"]],
  "NAND/SSD": [["SNDK", "闪迪"], ["SNXX", "闪迪 2x"]],
  "硬盘": [["WDC", "西部数据"], ["STX", "希捷"], ["STXX", "希捷相关"]],
  "网络光模块": [["ANET", "Arista"], ["CRDO", "Credo"], ["COHR", "Coherent"], ["LITE", "Lumentum"], ["ALAB", "Astera Labs"],
    ["AAOI", "应用光电"], ["CIEN", "Ciena"], ["GLW", "康宁"], ["CSCO", "思科"], ["NOK", "诺基亚"]],
  "服务器电力散热": [["SMCI", "超微"], ["DELL", "戴尔"], ["HPE", "HPE"], ["VRT", "维谛"], ["FLEX", "伟创力"], ["GEV", "GE Vernova"],
    ["ETN", "伊顿"], ["CEG", "Constellation 核电"], ["VST", "Vistra"], ["OKLO", "Oklo"], ["SMR", "NuScale"], ["BE", "Bloom Energy"],
    ["CCJ", "Cameco 铀"], ["FLNC", "Fluence 储能"], ["URNM", "铀矿 ETF"], ["EQT", "EQT 天然气"]],
  "云厂商": [["MSFT", "微软"], ["GOOGL", "谷歌"], ["AMZN", "亚马逊"], ["ORCL", "甲骨文"], ["CRWV", "CoreWeave"], ["NBIS", "Nebius"],
    ["IREN", "IREN"], ["APLD", "Applied Digital"], ["IBM", "IBM"], ["BABA", "阿里巴巴"], ["HUT", "Hut 8"]],
  "自建算力大客户": [["META", "Meta"], ["TSLA", "特斯拉"], ["TSLL", "特斯拉 2x"], ["AAPL", "苹果"]],
  "AI 软件": [["ANT", "Anthropic"], ["PLTR", "Palantir"], ["APP", "AppLovin"], ["NOW", "ServiceNow"], ["CRM", "Salesforce"], ["SNOW", "Snowflake"],
    ["DDOG", "Datadog"], ["MDB", "MongoDB"], ["PATH", "UiPath"], ["TEM", "Tempus AI"], ["ADBE", "Adobe"], ["NET", "Cloudflare"],
    ["CRWD", "CrowdStrike"], ["PANW", "Palo Alto"], ["ZS", "Zscaler"], ["TEAM", "Atlassian"], ["GTLB", "GitLab"], ["AKAM", "Akamai"], ["ACN", "埃森哲"]],
  "ETF": [["SOXX", "半导体 ETF"], ["SMH", "半导体 ETF"], ["SOXL", "半导体 3x"], ["SOXS", "半导体 反向 3x"], ["NVDL", "英伟达 2x"],
    ["NVD", "英伟达 反向 2x"], ["AMDL", "AMD 2x"], ["DAMD", "AMD 反向"], ["MVLL", "Marvell 2x"], ["IGV", "软件 ETF"], ["ARTY", "AI ETF"],
    ["AGPU", "GPU 主题"], ["EWY", "韩国 ETF"], ["KORU", "韩国 3x"], ["EWT", "台湾 ETF"], ["QQQ", "纳指 100"], ["TQQQ", "纳指 3x"], ["SQQQ", "纳指 反向 3x"]],
  "市值前 20 非 AI": [["LLY", "礼来"], ["BRKB", "伯克希尔 B"], ["WMT", "沃尔玛"], ["JPM", "摩根大通"], ["V", "Visa"], ["XOM", "埃克森美孚"],
    ["JNJ", "强生"], ["ABBV", "艾伯维"]],
  "加密股": [["MSTR", "Strategy 比特币财库"], ["MSTU", "MSTR 2x"], ["COIN", "Coinbase"], ["MARA", "MARA 矿企"], ["BMNR", "ETH 财库"],
    ["CRCL", "Circle"], ["HOOD", "Robinhood"]],
  "航天": [["SPCX", "SpaceX 相关"], ["ASTS", "AST 卫星通信"], ["RKLB", "Rocket Lab"]],
  "量子": [["IONQ", "IonQ"], ["QNTX", "量子相关"]],
  "其他": [["SHAZ", "SHAZ"], ["KSTR", "KSTR"], ["BOT", "BOT"], ["CYPH", "CYPH"], ["LYTE", "LYTE"], ["ANDD", "ANDD"], ["ANUU", "ANUU"],
    ["CRML", "CRML"], ["FWDI", "FWDI"], ["SECZ", "SECZ"], ["BBX", "BBX"], ["BSP", "BSP"], ["BNC", "BNC"], ["ZCSH", "ZCSH"], ["USDEX", "USDEX"], ["WEN", "WEN"]],
};

/**
 * US top 20 by market cap at the close of 2026-12-04, from AnalystHero's daily ranking
 * (https://analysthero.com/history/2026-12-04, USA rows in rank order; SpaceX counts, as the source lists it).
 * All are kept when Binance lists an EQUITY contract; MA has none. The eight not otherwise on the AI list
 * (LLY, BRKB, WMT, JPM, V, XOM, JNJ, ABBV) sit in 「市值前 20 非 AI」. COST is 21st. Review once a quarter.
 */
export const US_TOP20_BY_MARKET_CAP = {
  asOf: "2026-12-04",
  source: "https://analysthero.com/history/2026-12-04",
  tickers: ["AAPL", "GOOGL", "NVDA", "MSFT", "AMZN", "SPCX", "TSLA", "META", "AVGO", "LLY",
    "BRKB", "WMT", "JPM", "MU", "V", "AMD", "XOM", "JNJ", "MA", "ABBV"],
  noContract: ["MA"],
} as const;

/** Asian AI contracts (KR/TW/HK/CN equities and pre-market names): 24h markets, no NYSE session rules. */
export const ASIA_AI_WATCHLIST: readonly (readonly [ticker: string, name: string, category: WatchCategory])[] = [
  ["SKHYNIX", "SK海力士", "存储 HBM/DRAM"], ["SAMSUNG", "三星电子", "存储 HBM/DRAM"], ["SAMSUNGEM", "三星电子", "存储 HBM/DRAM"],
  ["CXMT", "长鑫存储", "存储 HBM/DRAM"], ["GIGADEV", "兆易创新", "存储 HBM/DRAM"], ["HANMI", "韩美半导体", "代工设备"],
  ["ASE", "日月光", "代工设备"], ["MEDIATEK", "联发科", "AI 芯片"], ["FOXCONN", "鸿海", "服务器电力散热"],
  ["ZHONGJI", "中际旭创", "网络光模块"], ["ANTHROPIC", "Anthropic", "AI 软件"], ["OPENAI", "OpenAI", "AI 软件"],
  ["MOONSHOT", "月之暗面", "AI 软件"], ["ZHIPU", "智谱", "AI 软件"], ["MINIMAX", "MiniMax", "AI 软件"],
  ["CSOPSKHYNIX2L", "海力士 2x", "存储 HBM/DRAM"], ["CSOPSAMSUNG2L", "三星 2x", "存储 HBM/DRAM"],
];
/**
 * Leveraged and inverse products on the watchlist that are not folded into a name (no correlation study, or an
 * index/basket underlying). They still list for moves, but stay off the day-change ranking and category tiles.
 */
export const UNFOLDED_LEVERAGED: ReadonlySet<string> = new Set(["NVDUSDT", "DAMDUSDT", "RAMUSDT", "KORUUSDT"]);

/** Asian leveraged products folded into their stock on the 24h block. */
export const ASIA_LEVERAGED: Record<string, { base: string; multiple: number }> = {
  CSOPSKHYNIX2LUSDT: { base: "SKHYNIXUSDT", multiple: 2 },
  CSOPSAMSUNG2LUSDT: { base: "SAMSUNGUSDT", multiple: 2 },
};

const info = new Map<string, { name: string; category: WatchCategory }>();
for (const category of WATCH_CATEGORIES) for (const [ticker, name] of US_WATCHLIST[category]) info.set(`${ticker}USDT`, { name, category });
for (const [ticker, name, category] of ASIA_AI_WATCHLIST) info.set(`${ticker}USDT`, { name, category });

/** Contract symbols (…USDT) on the US list. */
export const US_WATCH_SYMBOLS: ReadonlySet<string> = new Set(WATCH_CATEGORIES.flatMap(c => US_WATCHLIST[c].map(([t]) => `${t}USDT`)));
/** Contract symbols (…USDT) on the Asian 24h list. */
export const ASIA_WATCH_SYMBOLS: ReadonlySet<string> = new Set(ASIA_AI_WATCHLIST.map(([t]) => `${t}USDT`));

/** Name and category of a contract; a leveraged product takes its stock's category. Unlisted holdings fall to 「其他」. */
export function watchInfo(symbol: string): { name: string; category: WatchCategory } {
  const own = info.get(symbol);
  const base = LEVERAGED[symbol]?.base ?? ASIA_LEVERAGED[symbol]?.base;
  const category = (base && info.get(base)?.category) || own?.category || "其他";
  return { name: own?.name ?? symbol.replace(/USDT$/, ""), category };
}

/** The US board's symbols: listed EQUITY contracts on the watchlist, plus any held ones. */
export function usWatchSymbols(boardSymbols: Iterable<string>, held: ReadonlySet<string>) {
  return [...boardSymbols].filter(symbol => US_WATCH_SYMBOLS.has(symbol) || held.has(symbol));
}

/** The Asian 24h block's symbols: listed non-US stock contracts on the list, plus any held ones. */
export function asiaWatchSymbols(asiaSymbols: Iterable<string>, held: ReadonlySet<string>) {
  return [...asiaSymbols].filter(symbol => ASIA_WATCH_SYMBOLS.has(symbol) || held.has(symbol));
}

/**
 * Whether the minute scan adds a stock contract for the board: a US (EQUITY) name on the list, an Asian AI
 * contract (any other stock type), or any held stock contract.
 */
export function equityBoardScanned(symbol: string, underlyingType: string | undefined, held: ReadonlySet<string>) {
  if (held.has(symbol)) return true;
  return underlyingType === "EQUITY" ? US_WATCH_SYMBOLS.has(symbol) : ASIA_WATCH_SYMBOLS.has(symbol);
}
