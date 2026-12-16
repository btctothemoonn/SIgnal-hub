import { redactedRpcException } from "./rpc-error.ts";
import type { EnvLike } from "./important-push-types.ts";
import type { ProbeChain } from "./altcoin-probe-types.ts";

export type SafeInfo = { threshold: number; owners: string[] };

const DEFAULT_RPC_URLS: Record<ProbeChain, string> = {
  ethereum: "https://ethereum-rpc.publicnode.com",
  bsc: "https://bsc-rpc.publicnode.com",
  base: "https://base-rpc.publicnode.com",
};

const GET_THRESHOLD = "0xe75235b8";
const GET_OWNERS = "0xa0e67e2b";
const ABI_WORD_SIZE = 64;

type SafeOptions = {
  env?: EnvLike;
  rpcUrls?: Partial<Record<ProbeChain, string>>;
  blockTag?: string;
  fetcher?: typeof fetch;
};

function decodeSafe(thresholdHex: string, ownersHex: string): SafeInfo | null {
  if (!/^0x[0-9a-f]{64}$/i.test(thresholdHex) || !/^0x(?:[0-9a-f]{64}){2,}$/i.test(ownersHex)) return null;
  const words = ownersHex.slice(2).match(/.{64}/g)!;
  const [offset, count, ...ownerWords] = words;
  if (BigInt(`0x${offset}`) !== BigInt(32) || BigInt(`0x${count}`) !== BigInt(ownerWords.length)) return null;

  const threshold = BigInt(thresholdHex);
  if (threshold < BigInt(1) || threshold > BigInt(ownerWords.length)) return null;

  const owners: string[] = [];
  for (const word of ownerWords) {
    if (!/^0{24}[0-9a-f]{40}$/i.test(word) || BigInt(`0x${word}`) <= BigInt(1)) return null;
    owners.push(`0x${word.slice(ABI_WORD_SIZE - 40).toLowerCase()}`);
  }
  if (new Set(owners).size !== owners.length) return null;
  return { threshold: Number(threshold), owners };
}

/** Detects the Safe owner interface. RPC transport and non-revert errors propagate for retry. */
export async function probeSafe(chain: ProbeChain, address: string, options: SafeOptions = {}): Promise<SafeInfo | null> {
  if (!/^0x[0-9a-f]{40}$/i.test(address)) return null;
  const url = options.rpcUrls?.[chain] ?? DEFAULT_RPC_URLS[chain];
  const fetcher = options.fetcher ?? fetch;
  const to = address.toLowerCase();
  const signal = AbortSignal.timeout(10_000);
  async function call(data: string, id: number) {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "eth_call", params: [{ to, data }, options.blockTag ?? "latest"] }),
      signal,
    });
    if (!response.ok) throw new Error(`Safe RPC HTTP ${response.status}`);
    const body = await response.json() as { result?: unknown; error?: { code?: number; message?: string } };
    if (body.error) {
      if (body.error.code === 3 || /execution reverted/i.test(body.error.message ?? "")) return "";
      throw new Error(`Safe RPC error: ${body.error.message ?? body.error.code}`);
    }
    return typeof body.result === "string" ? body.result : "";
  }

  try {
    const threshold = await call(GET_THRESHOLD, 1);
    if (!/^0x[0-9a-f]{64}$/i.test(threshold) || BigInt(threshold) === BigInt(0)) return null;
    return decodeSafe(threshold, await call(GET_OWNERS, 2));
  } catch (error) {
    throw redactedRpcException(error, options.env ?? process.env, [url]);
  }
}

export function sharedOwners(a: SafeInfo, b: SafeInfo): string[] {
  const other = new Set(b.owners.map(owner => owner.toLowerCase()));
  return [...new Set(a.owners.map(owner => owner.toLowerCase()).filter(owner => other.has(owner)))];
}
