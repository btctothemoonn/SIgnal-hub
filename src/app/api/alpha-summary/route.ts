import { after, NextResponse } from "next/server";
import {
  getAlphaSummaryForDisplay,
  getOrCreateAlphaSummary,
  normalizeAlphaSummaryAudience,
  normalizeAlphaSummaryScope,
} from "@/lib/alpha-summary";
import { withSummaryTargetSymbols } from "@/lib/summary-target-links";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const scope = normalizeAlphaSummaryScope(params.get("scope"));
  const audience = normalizeAlphaSummaryAudience(params.get("audience"));
  const snapshot = await withSummaryTargetSymbols(
    await getAlphaSummaryForDisplay({ scope, audience, schedule: after }),
  );
  return NextResponse.json(snapshot);
}

export async function POST(request: Request) {
  let force = true;
  let scope = normalizeAlphaSummaryScope(null);
  let audience = normalizeAlphaSummaryAudience(null);
  try {
    const body = (await request.json()) as Record<string, unknown>;
    force = body.force !== false;
    scope = normalizeAlphaSummaryScope(body.scope);
    audience = normalizeAlphaSummaryAudience(body.audience);
  } catch {}

  const snapshot = await withSummaryTargetSymbols(
    await getOrCreateAlphaSummary({ force, scope, audience }),
  );
  return NextResponse.json(snapshot);
}
