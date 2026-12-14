import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LabelLookup, ProbeChain, ProbeEntity } from "./altcoin-probe-types.ts";
import { getRuntimeDataPath } from "./runtime-storage.ts";
import curated from "./altcoin-probe-exchange-labels.json" with { type: "json" };

export type ProbeLabel = Omit<ProbeEntity, "source" | "safe" | "walletSimple"> & {
  source: "label_db" | "own_db";
};

// Ethereum addresses independently verified during the STRK and ZETA acceptance replays.
const VERIFIED_ETHEREUM_LABELS = new Map<string, ProbeEntity>([
  ["0xab782bc7d4a2b306825de5a7730034f8f63ee1bc", {
    chain: "ethereum", address: "0xab782bc7d4a2b306825de5a7730034f8f63ee1bc",
    label: "Bitvavo: Hot 3", role: "exchange_hot", exchange: "Bitvavo", source: "label_db",
  }],
  ["0x690c3eebf6ee237f00fc96f9766282f096c191cc", {
    chain: "ethereum", address: "0x690c3eebf6ee237f00fc96f9766282f096c191cc",
    label: "Binance 151", role: "exchange_hot", exchange: "Binance", source: "label_db",
  }],
  ["0x7e65bb7ae3e7bf4fc08fbf9ecf06816cb1882320", {
    chain: "ethereum", address: "0x7e65bb7ae3e7bf4fc08fbf9ecf06816cb1882320",
    label: "WalletSimple", role: "multisig", source: "label_db", walletSimple: { threshold: 2, owners: 3 },
  }],
]);

type CuratedFile = { sources: Record<string, string>; rows: [ProbeChain, string, string, string, "exchange_hot" | "exchange_deposit", string][] };
let curatedIndex: Map<string, ProbeEntity> | null = null;
/**
 * Exchange wallets prepared offline (scripts/offline-exchange-labels) from public sources: DefiLlama CEX adapters, the
 * MIT dawsbot/eth-labels data and explorer name tags. Every row keeps its source key; the full text is in `labelSource`.
 * The map holds ~1.6k rows and is built once per process, on first lookup.
 */
export function curatedExchangeLabel(chain: ProbeChain, address: string): ProbeEntity | null {
  if (!curatedIndex) {
    const file = curated as unknown as CuratedFile;
    // `:eoa` rows are listed for another chain and carried over by an EOA/nonce check: a cross-chain inference, not a
    // label verified on this chain, so they keep the "inferred" grade and say so in the label.
    curatedIndex = new Map(file.rows.map(([c, a, exchange, label, role, source]) => [`${c}:${a}`, {
      chain: c, address: a, label: source.endsWith(":eoa") ? `${label}（跨链推断）` : label, role, exchange,
      source: source.endsWith(":eoa") ? "inferred" as const : "label_db" as const, labelSource: file.sources[source] ?? source,
    }]));
  }
  return curatedIndex.get(`${chain}:${address.toLowerCase()}`) ?? null;
}

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const EXCHANGES = [
  ["Binance"], ["Binance.US"], ["Coinbase", "Coinbase Prime"], ["KuCoin"], ["OKX", "OKEx"],
  ["Bybit"], ["Kraken"], ["Bitfinex"], ["Gate.io", "Gate"], ["HTX", "Huobi"],
  ["Crypto.com"], ["MEXC", "MEXC.com"], ["Bitget"], ["Bitstamp"], ["Gemini"],
  ["Bithumb"], ["Upbit"], ["BitMart"], ["Bitvavo"], ["CoinEx"], ["Deribit"],
  ["BingX"], ["Phemex"], ["OKCoin"], ["Poloniex"], ["WhiteBIT"], ["Bitrue"],
  ["LBank"], ["CoinDCX"], ["CoinField"], ["MaskEX"], ["Azbit"], ["WazirX"],
  ["FixedFloat"], ["BitMEX"], ["AscendEX", "BitMax"], ["Coinone"], ["Korbit"],
  ["BloFin"], ["Delta Exchange"], ["eToro"], ["BTSE"], ["CoinList"], ["FTX"],
];
const MARKET_MAKERS = /^(?:wintermute|jump trading|jump crypto|dwf labs|flowdesk|gsr|amber group|cumberland|keyrock|b2c2|auros|woorton)\b/i;
const BRIDGES = /^(?:across(?: protocol)?|allbridge|arbitrum(?: one| nova)?|base|celer(?: cbridge)?|debridge|hop(?: protocol)?|layerzero|multichain|optimism|polygon|relay|stargate|synapse|wormhole|zksync)\b/i;
const DEXES = /^(?:0x|1inch|aerodrome|ambient finance|balancer|bebop|cowswap|curve|frax(?: finance|swap)?|gammaswap|gluex|hifiswap|kyberswap|maverick|metamask|odos|openocean|pancakeswap|paraswap|pendle|quickswap|sushiswap|trader joe|uniswap|velodrome|vvs finance)\b/i;
const EXCHANGE_WALLET_SUFFIX = /^(?:wallet\s*)?\d*$|^(?:(?:[a-z0-9]+ )?(?:hot|cold)(?: wallet| migration)?)\s*\d*$/;

export function openProbeLabelDb(path = process.env.PROBE_LABEL_DB?.trim() || getRuntimeDataPath(process.env, "market-alerts", "probe-labels.sqlite")) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;");
  return db;
}

export function mapSeedLabel(
  chain: ProbeChain, address: string, name: string | null, categories: readonly string[],
): ProbeLabel | null {
  const label = name?.trim();
  if (!label || !ADDRESS.test(address)) return null;
  const base = { chain, address: address.toLowerCase(), label, source: "label_db" as const };
  const tags = categories.map(category => category.toLowerCase());
  if (tags.includes("bridge") || (BRIDGES.test(label) && /\bbridge\b/i.test(label))) {
    return { ...base, role: "bridge" };
  }
  if (/\b(?:deposit|deployer|exploit|phishing)\b/i.test(label)) return null;
  if (MARKET_MAKERS.test(label)) return { ...base, role: "market_maker" };
  if (DEXES.test(label) && /router|\bexchange proxy$/i.test(label)) {
    return { ...base, role: "dex" };
  }
  const normalized = label.toLowerCase();
  for (const [exchange, ...aliases] of EXCHANGES) {
    for (const alias of [exchange, ...aliases]) {
      const prefix = alias.toLowerCase();
      if (!normalized.startsWith(prefix)) continue;
      const rest = normalized.slice(prefix.length);
      if (rest && !/^[\s:]/.test(rest)) continue;
      const suffix = rest.trim().replace(/^:\s*/, "");
      if (EXCHANGE_WALLET_SUFFIX.test(suffix)) {
        return { ...base, role: "exchange_hot", exchange };
      }
    }
  }
  return null;
}

function initProbeLabels(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS probe_labels (
      chain TEXT NOT NULL,
      address TEXT NOT NULL COLLATE NOCASE,
      label TEXT NOT NULL,
      role TEXT NOT NULL,
      exchange TEXT,
      source TEXT NOT NULL CHECK (source IN ('label_db', 'own_db')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain, address, source)
    );
  `);
}

export function createLabelLookup(db: DatabaseSync): LabelLookup {
  initProbeLabels(db);
  const find = db.prepare(`
    SELECT address, chain, label, role, exchange, source
    FROM probe_labels
    WHERE chain = ? AND address = ?
    ORDER BY source DESC
    LIMIT 1
  `);
  const read = (chain: ProbeChain, address: string) => {
    const row = find.get(chain, address.toLowerCase()) as (Omit<ProbeLabel, "exchange"> & { exchange: string | null }) | undefined;
    if (!row) return null;
    const { exchange, ...entity } = row;
    return exchange ? { ...entity, exchange } : entity;
  };
  return (chain, address) => {
    const own = read(chain, address);
    if (own?.source === "own_db") return own;
    const verified = chain === "ethereum" ? VERIFIED_ETHEREUM_LABELS.get(address.toLowerCase()) : undefined;
    if (verified) return verified;
    if (own) return own;
    // Curated exchange wallets fill the gaps of the bulk seed import (which keeps its more specific wallet names).
    const listed = curatedExchangeLabel(chain, address);
    if (listed) return listed;
    if (chain === "ethereum") return null;
    // Exchanges run the same EOA hot wallets on every EVM chain, and the seed data is mostly Ethereum. Borrow only
    // exchange labels (a contract at the same address on another chain can be something else entirely).
    const eth = read("ethereum", address);
    return eth && eth.role === "exchange_hot" ? { ...eth, chain, source: "inferred" } : null;
  };
}

export function importProbeLabels(db: DatabaseSync, labels: Iterable<ProbeLabel>, updatedAt = Date.now()) {
  initProbeLabels(db);
  const upsert = db.prepare(`
    INSERT INTO probe_labels (chain, address, label, role, exchange, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (chain, address, source) DO UPDATE SET
      label = excluded.label, role = excluded.role, exchange = excluded.exchange, updated_at = excluded.updated_at
  `);
  db.exec("SAVEPOINT import_probe_labels");
  try {
    let count = 0;
    for (const { chain, address, label, role, exchange, source } of labels) {
      if (!ADDRESS.test(address) || !label.trim()) throw new Error(`Invalid probe label for ${chain}:${address}`);
      upsert.run(chain, address.toLowerCase(), label.trim(), role, exchange ?? null, source, updatedAt);
      count++;
    }
    db.exec("RELEASE import_probe_labels");
    return count;
  } catch (error) {
    db.exec("ROLLBACK TO import_probe_labels");
    db.exec("RELEASE import_probe_labels");
    throw error;
  }
}
