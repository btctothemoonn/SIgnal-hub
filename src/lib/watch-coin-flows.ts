// Classifies token transfers of the watched coin by who is on each side (exchange, DEX pool, vesting, project).
import { addressBook, type AddressRole, type KnownAddress, type WatchCoinConfig } from "./watch-coin-config.ts";

export type Transfer = {
  block: number;
  txHash: string;
  logIndex: number;
  from: string;
  to: string;
  amount: number;
  atMs: number;
};

export type TransferKind =
  | "unlock"           // out of the bridge adapter: lockup tokens claimed on Ethereum and brought to BSC
  | "project_deposit"  // project / treasury wallet into an exchange: the clearest sell-pressure signal
  | "project_out"      // project / treasury wallet to anyone else
  | "deposit"          // into an exchange wallet
  | "deposit_via"      // into a deposit address that later swept to an exchange (set after the sweep is seen)
  | "withdraw"         // out of an exchange wallet
  | "exchange_internal"
  | "dex_buy"          // out of a DEX pool (someone bought)
  | "dex_sell"         // into a DEX pool (someone sold)
  | "transfer";

export const KIND_LABEL: Record<TransferKind, string> = {
  unlock: "跨链转入（以太坊→BSC）",
  project_deposit: "项目方充值交易所",
  project_out: "项目方转出",
  deposit: "充值交易所",
  deposit_via: "疑似充值（经充值地址）",
  withdraw: "交易所提币",
  exchange_internal: "交易所内部",
  dex_buy: "DEX 买入",
  dex_sell: "DEX 卖出",
  transfer: "钱包互转",
};

/** Kinds that add sell pressure on exchanges; the page tints them red. */
export const BEARISH_KINDS: ReadonlySet<TransferKind> = new Set(["project_deposit", "deposit", "deposit_via", "dex_sell", "unlock", "project_out"]);

export type Entity = Pick<KnownAddress, "label" | "role" | "basis">;
export type Resolver = (address: string) => Entity | null;

const isRole = (entity: Entity | null, ...roles: AddressRole[]) => entity !== null && roles.includes(entity.role);

export function classifyTransfer(transfer: Pick<Transfer, "from" | "to">, resolve: Resolver): TransferKind {
  const from = resolve(transfer.from);
  const to = resolve(transfer.to);
  if (isRole(from, "vesting")) return "unlock";
  if (isRole(from, "project", "treasury")) return isRole(to, "exchange") ? "project_deposit" : "project_out";
  if (isRole(from, "exchange") && isRole(to, "exchange")) return "exchange_internal";
  if (isRole(to, "exchange")) return "deposit";
  if (isRole(from, "exchange")) return "withdraw";
  if (isRole(from, "dex")) return "dex_buy";
  if (isRole(to, "dex")) return "dex_sell";
  return "transfer";
}

export type HourFlow = { hourMs: number; exIn: number; exOut: number; dexBuy: number; dexSell: number; transfers: number };

/** Hourly totals over every transfer (not only the large ones), so the net exchange flow is complete. */
export function hourlyFlows(transfers: readonly Transfer[], resolve: Resolver): HourFlow[] {
  const hours = new Map<number, HourFlow>();
  for (const transfer of transfers) {
    const hourMs = Math.floor(transfer.atMs / 3_600_000) * 3_600_000;
    const row = hours.get(hourMs) ?? { hourMs, exIn: 0, exOut: 0, dexBuy: 0, dexSell: 0, transfers: 0 };
    row.transfers += 1;
    const kind = classifyTransfer(transfer, resolve);
    if (kind === "deposit" || kind === "project_deposit") row.exIn += transfer.amount;
    else if (kind === "withdraw") row.exOut += transfer.amount;
    else if (kind === "dex_buy") row.dexBuy += transfer.amount;
    else if (kind === "dex_sell") row.dexSell += transfer.amount;
    hours.set(hourMs, row);
  }
  return [...hours.values()].sort((a, b) => a.hourMs - b.hourMs);
}

/** Exchange hot wallets we have no label for: EOAs with a huge nonce. Routers and pools are contracts, so excluded. */
export const HOT_WALLET_MIN_NONCE = 1_000_000;

export function autoEntity(probe: { nonce: number; isContract: boolean }): Entity | null {
  if (!probe.isContract && probe.nonce >= HOT_WALLET_MIN_NONCE) {
    return { label: "未命名交易所热钱包", role: "exchange", basis: `链上推算：普通地址，已发出 ${probe.nonce.toLocaleString("en-US")} 笔交易` };
  }
  return null;
}

/** Configured labels first, then hot wallets recognised from their probe. */
export function makeResolver(coin: WatchCoinConfig, probes: readonly { address: string; nonce: number; isContract: boolean }[]): Resolver {
  const book = addressBook(coin);
  const auto = new Map<string, Entity>();
  for (const probe of probes) {
    const entity = autoEntity(probe);
    if (entity) auto.set(probe.address, entity);
  }
  return address => book.get(address) ?? auto.get(address) ?? null;
}
