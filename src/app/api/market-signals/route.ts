import { NextResponse } from "next/server";
import { getMarketSignalsBoardData } from "@/lib/market-signals-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// The US equities board. The crypto board reads /api/market-runners.
export async function GET(request: Request) {
  const market = new URL(request.url).searchParams.get("market") ?? "equities";
  if (market !== "equities") {
    return NextResponse.json({ error: market === "crypto" ? "Crypto moved to /api/market-runners" : "Unknown market" }, { status: 400 });
  }
  return NextResponse.json(getMarketSignalsBoardData(), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
