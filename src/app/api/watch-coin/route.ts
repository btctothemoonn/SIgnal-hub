import { NextResponse } from "next/server";
import { getWatchCoinData } from "@/lib/watch-coin-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const coin = new URL(request.url).searchParams.get("coin");
  return NextResponse.json(getWatchCoinData(process.env, Date.now(), coin), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
