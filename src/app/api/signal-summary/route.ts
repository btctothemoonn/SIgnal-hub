import { after, NextResponse } from "next/server";
import {
  getAlphaSummaryForDisplay,
  getOrCreateAlphaSummary,
  normalizeAlphaSummaryScope,
} from "@/lib/alpha-summary";
import { withSummaryTargetSymbols } from "@/lib/summary-target-links";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const scope = normalizeAlphaSummaryScope(
    new URL(request.url).searchParams.get("scope"),
  );
  const snapshot = await withSummaryTargetSymbols(
    await getAlphaSummaryForDisplay({ scope, audience: "signals", schedule: after }),
  );
  return NextResponse.json(snapshot);
}

export async function POST(request: Request) {
  let force = true;
  let scope = normalizeAlphaSummaryScope(null);
  try {
    const body = (await request.json()) as Record<string, unknown>;
    force = body.force !== false;
    scope = normalizeAlphaSummaryScope(body.scope);
  } catch {}

  const snapshot = await withSummaryTargetSymbols(
    await getOrCreateAlphaSummary({
      force,
      scope,
      audience: "signals",
    }),
  );
  return NextResponse.json(snapshot);
}
