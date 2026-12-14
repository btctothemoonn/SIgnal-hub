import { applyOnchainIngest, openOnchainDb, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyPush } from "../../../../lib/onchain-scan-ingest.ts";
import { PUSH_LIMITS } from "../../../../lib/onchain-scan-types.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * One-way push from the Orca compute node (独立链上扫描). Not behind the login cookie (src/proxy.ts lets this one path
 * through); every request must carry an HMAC-SHA256 signature made with ONCHAIN_SCAN_PUSH_SECRET. Without the secret
 * configured the endpoint is off (503).
 */
export async function POST(request: Request) {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > PUSH_LIMITS.maxBytes) return json(413, { ok: false, error: "too large" });
  const body = await request.text();
  if (Buffer.byteLength(body) > PUSH_LIMITS.maxBytes) return json(413, { ok: false, error: "too large" });
  const verdict = verifyPush({
    secret: process.env.ONCHAIN_SCAN_PUSH_SECRET,
    signature: request.headers.get(SIGNATURE_HEADER),
    timestamp: request.headers.get(TIMESTAMP_HEADER),
    body,
    nowMs: Date.now(),
  });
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
