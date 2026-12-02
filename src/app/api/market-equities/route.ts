import { NextResponse } from "next/server";
import { getMarketEquityBoardData } from "@/lib/market-equities-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json(getMarketEquityBoardData(), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
