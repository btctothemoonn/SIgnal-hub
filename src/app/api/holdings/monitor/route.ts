import type { NextRequest } from "next/server";
import { ADMIN_SESSION_COOKIE, verifyAdminSessionToken } from "../../../../lib/admin-auth.ts";
import { openHoldingMonitorStore } from "../../../../lib/holding-monitor-store.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: NextRequest) {
  if (!verifyAdminSessionToken(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)) {
    return Response.json({ success: false, error: "Unauthorized" }, { status: 401, headers });
  }
  try {
    const store = openHoldingMonitorStore();
    try {
      const snapshot = store.snapshot();
      return Response.json({ success: true, snapshot: {
        ...snapshot,
        events: [...snapshot.events].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)).slice(0, 30),
      } }, { headers });
    } finally {
      store.close();
    }
  } catch {
    return Response.json({ success: false, error: "持仓监控暂时不可用" }, { status: 503, headers });
  }
}
