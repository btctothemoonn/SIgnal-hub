import { readLimited } from "../../../../lib/onchain-scan-ingest.ts";
import {
  handleLeaseCommand,
  openRpcLeaseDb,
  precheckLeaseAuth,
  RPC_LEASE_MAX_BYTES,
  RPC_LEASE_SIGNATURE_HEADER,
  RPC_LEASE_TIMESTAMP_HEADER,
  verifyLeaseSignature,
} from "../../../../lib/rpc-lease-broker.ts";
import { readRpcLeaseSecret } from "../../../../lib/rpc-pool-config.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Cross-machine RPC quota lease broker endpoint (Plan A control plane).
 * Not behind the browser admin cookie (src/proxy.ts allows this exact path through); every request must carry a
 * dedicated HMAC-SHA256 signature created with RPC_LEASE_SECRET (or RPC_LEASE_SECRET_FILE). Disabled (503) when unset.
 */
export async function POST(request: Request) {
  const secret = readRpcLeaseSecret(process.env);
  const signature = request.headers.get(RPC_LEASE_SIGNATURE_HEADER);
  const timestamp = request.headers.get(RPC_LEASE_TIMESTAMP_HEADER);
  const nowMs = Date.now();

  const pre = precheckLeaseAuth({
    secret,
    signature,
    timestamp,
    contentLength: request.headers.get("content-length"),
    nowMs,
  });
  if (!pre.ok) {
    await request.body?.cancel().catch(() => undefined);
    return json(pre.status, { ok: false, error: pre.reason });
  }

  const body = await readLimited(request.body, RPC_LEASE_MAX_BYTES);
  if (body === null) {
    return json(413, { ok: false, error: "lease request too large" });
  }

  const verdict = verifyLeaseSignature({
    secret,
    signature: signature!,
    timestamp: timestamp!,
    body,
  });
  if (!verdict.ok) {
    return json(verdict.status, { ok: false, error: verdict.reason });
  }

  let db: ReturnType<typeof openRpcLeaseDb> | null = null;
  try {
    db = openRpcLeaseDb();
    const outcome = handleLeaseCommand({ db, body, nowMs: Date.now() });
    return json(outcome.status, outcome.body);
  } catch {
    return json(503, { ok: false, error: "lease ledger temporarily unavailable" });
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export function GET() {
  return json(405, { ok: false, error: "method not allowed" });
}
