import { applyOnchainIngest, openOnchainDb, precheckPush, readLimited, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from "../../../../lib/onchain-scan-ingest.ts";
import { PUSH_LIMITS } from "../../../../lib/onchain-scan-types.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * One-way push from the Orca compute node (独立链上扫描). Not behind the login cookie (src/proxy.ts lets this one path
 * through); every request must carry an HMAC-SHA256 signature made with ONCHAIN_SCAN_PUSH_SECRET. Without the secret
 * configured the endpoint is off (503). Secret, headers, timestamp and declared size are checked before any byte of
 * the body is read; the body is then read as a stream that stops at 2 MiB.
 */
export async function POST(request: Request) {
  const secret = process.env.ONCHAIN_SCAN_PUSH_SECRET;
  const signature = request.headers.get(SIGNATURE_HEADER);
  const timestamp = request.headers.get(TIMESTAMP_HEADER);
  const pre = precheckPush({ secret, signature, timestamp, contentLength: request.headers.get("content-length"), nowMs: Date.now() });
  if (!pre.ok) {
    await request.body?.cancel().catch(() => undefined);
    return json(pre.status, { ok: false, error: pre.reason });
  }
  const body = await readLimited(request.body, PUSH_LIMITS.maxBytes);
  if (body === null) return json(413, { ok: false, error: "too large" });
  const verdict = verifySignature({ secret, signature: signature!, timestamp: timestamp!, body });
  if (!verdict.ok) return json(verdict.status, { ok: false, error: verdict.reason });
  const db = openOnchainDb();
  try {
    const outcome = applyOnchainIngest(db, body, Date.now());
    return json(outcome.status, outcome.body);
  } finally {
    db.close();
  }
}

export function GET() {
  return json(405, { ok: false, error: "method not allowed" });
}
