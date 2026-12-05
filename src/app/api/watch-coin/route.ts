import { NextResponse } from "next/server";
import { getWatchCoinData } from "@/lib/watch-coin-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json(getWatchCoinData(), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
