import { NextResponse } from "next/server";
import { getScorecardData } from "@/lib/signal-scorecard-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json(getScorecardData(), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
