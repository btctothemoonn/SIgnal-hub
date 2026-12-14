// Multicall3 batch balances: one eth_call reads the native balance (gas) and the token balance of up to 50 addresses.
// Multicall3 is deployed at the same address on Ethereum, BSC and Base (github.com/mds1/multicall3 deployments.json);
// item 58 decoded 500 Base addresses this way on PublicNode. A plain JSON-RPC batch would be billed per item instead.
import type { ChainReader } from "./altcoin-probe-chain.ts";

export const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const AGGREGATE3 = "82ad56cb";
const GET_ETH_BALANCE = "4d2301cc";
const BALANCE_OF = "70a08231";

const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, "0");
const addressWord = (address: string) => address.toLowerCase().replace(/^0x/, "").padStart(64, "0");

type Call3 = { target: string; callData: string };

/** ABI-encode aggregate3((address,bool,bytes)[]) with allowFailure = true for every call. */
export function encodeAggregate3(calls: readonly Call3[]) {
  const tuples = calls.map((c) => {
    const data = c.callData.replace(/^0x/, "");
    const padded = data.padEnd(Math.ceil(data.length / 64) * 64, "0");
    return addressWord(c.target) + word(1) + word(0x60) + word(data.length / 2) + padded;
  });
  const offsets: string[] = [];
  let offset = calls.length * 32;
  for (const t of tuples) { offsets.push(word(offset)); offset += t.length / 2; }
  return `0x${AGGREGATE3}${word(0x20)}${word(calls.length)}${offsets.join("")}${tuples.join("")}`;
}

/** Decode aggregate3's (bool success, bytes returnData)[]; a failed or short sub-call becomes null. */
export function decodeAggregate3(hex: string): (bigint | null)[] {
  const data = hex.replace(/^0x/, "");
  const at = (byte: number) => BigInt(`0x${data.slice(byte * 2, byte * 2 + 64) || "0"}`);
  const base = Number(at(0));
  const count = Number(at(base));
  if (!Number.isSafeInteger(count) || count < 0 || count > 10_000) throw new Error("multicall: bad result length");
  const out: (bigint | null)[] = [];
  for (let i = 0; i < count; i++) {
    const tuple = base + 32 + Number(at(base + 32 + i * 32));
    const success = at(tuple) === BigInt(1);
    const bytesAt = tuple + Number(at(tuple + 32));
    const length = Number(at(bytesAt));
    if (!success || length < 32 || (bytesAt + 32 + length) * 2 > data.length) { out.push(null); continue; }
    out.push(at(bytesAt + 32));
  }
  return out;
}

export type BalanceRow = { address: string; nativeWei: bigint | null; tokenRaw: bigint | null };

/**
 * Native + token balances, `batch` addresses per eth_call (2 sub-calls each). Returns rows in input order and the
 * number of eth_calls spent. `token` null reads native balances only.
 */
export async function batchBalances(reader: ChainReader, addresses: readonly string[], token: string | null, batch = 50, blockTag = "latest") {
  const rows: BalanceRow[] = [];
  let calls = 0;
  for (let i = 0; i < addresses.length; i += batch) {
    const chunk = addresses.slice(i, i + batch);
    const sub: Call3[] = chunk.flatMap((a) => [
      { target: MULTICALL3, callData: `0x${GET_ETH_BALANCE}${addressWord(a)}` },
      ...(token ? [{ target: token, callData: `0x${BALANCE_OF}${addressWord(a)}` }] : []),
    ]);
    calls++;
    const result = decodeAggregate3(await reader.rpc<string>("eth_call", [{ to: MULTICALL3, data: encodeAggregate3(sub) }, blockTag]));
    if (result.length !== sub.length) throw new Error("multicall: result count mismatch");
    const per = token ? 2 : 1;
    chunk.forEach((address, j) => rows.push({ address, nativeWei: result[j * per], tokenRaw: token ? result[j * per + 1] : null }));
  }
  return { rows, calls };
}

/** Token balances only (address profiles), `batch` addresses per eth_call. */
export async function batchTokenBalances(reader: ChainReader, addresses: readonly string[], token: string, batch = 100, blockTag = "latest") {
  const rows: { address: string; tokenRaw: bigint | null }[] = [];
  let calls = 0;
  for (let i = 0; i < addresses.length; i += batch) {
    const chunk = addresses.slice(i, i + batch);
    calls++;
    const result = decodeAggregate3(await reader.rpc<string>("eth_call", [{
      to: MULTICALL3, data: encodeAggregate3(chunk.map((a) => ({ target: token, callData: `0x${BALANCE_OF}${addressWord(a)}` }))),
    }, blockTag]));
    if (result.length !== chunk.length) throw new Error("multicall: result count mismatch");
    chunk.forEach((address, j) => rows.push({ address, tokenRaw: result[j] }));
  }
  return { rows, calls };
}

/** Decode aggregate3 calldata back into its calls (used by test nodes; mirrors encodeAggregate3). */
export function decodeAggregate3Request(data: string): Call3[] {
  const hex = data.replace(/^0x/, "");
  if (hex.slice(0, 8) !== AGGREGATE3) throw new Error("not aggregate3");
  const body = hex.slice(8);
  const at = (byte: number) => Number(BigInt(`0x${body.slice(byte * 2, byte * 2 + 64)}`));
  const base = at(0);
  const count = at(base);
  const out: Call3[] = [];
  for (let i = 0; i < count; i++) {
    const tuple = base + 32 + at(base + 32 + i * 32);
    const target = `0x${body.slice(tuple * 2 + 24, tuple * 2 + 64)}`;
    const bytesAt = tuple + at(tuple + 64);
    const length = at(bytesAt);
    out.push({ target, callData: `0x${body.slice((bytesAt + 32) * 2, (bytesAt + 32 + length) * 2)}` });
  }
  return out;
}

/** Encode aggregate3's return value (test nodes). `null` marks a failed sub-call. */
export function encodeAggregate3Result(values: readonly (bigint | null)[]) {
  const tuples = values.map((v) => (v === null ? word(0) + word(0x40) + word(0) : word(1) + word(0x40) + word(32) + word(v)));
  const offsets: string[] = [];
  let offset = values.length * 32;
  for (const t of tuples) { offsets.push(word(offset)); offset += t.length / 2; }
  return `0x${word(0x20)}${word(values.length)}${offsets.join("")}${tuples.join("")}`;
}
