import { NextResponse } from "next/server";
import { getMarketRunnerBoardData } from "@/lib/market-runners-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json(getMarketRunnerBoardData(), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
