import type { NextRequest } from "next/server";
import { ADMIN_SESSION_COOKIE, verifyAdminSessionToken } from "../../../lib/admin-auth.ts";
import { readRpcUsage } from "../../../lib/rpc-usage-reader.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

export function GET(request: NextRequest) {
  if (!verifyAdminSessionToken(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)) {
    return Response.json({ success: false, error: "Unauthorized" }, { status: 401, headers });
  }
  return Response.json(readRpcUsage(), { headers });
}
