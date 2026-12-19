import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { tradeAuth, PIN_COOKIE, CSRF_COOKIE } from "../../../lib/trade-auth.ts";
import { getPushRequestOrigin, revokePushForLogout } from "../../../lib/web-push-api.ts";
import {
  ADMIN_SESSION_COOKIE,
  buildAdminSessionCookieOptions,
} from "@/lib/admin-auth";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(
    { error: "Use POST to sign out.", success: false },
    { status: 405 },
  );
}

export async function POST(request: Request) {
  const rejected = await revokePushForLogout(request);
  if (rejected) return rejected;
  const cookieStore = await cookies();
  cookieStore.set(ADMIN_SESSION_COOKIE, "", {
    ...buildAdminSessionCookieOptions(),
    maxAge: 0,
  });

  cookieStore.set(PIN_COOKIE, "", tradeAuth.cookieOptions(true));
  cookieStore.set(CSRF_COOKIE, "", tradeAuth.cookieOptions(true));
  const headers = { "Cache-Control": "private, no-store" };
  try {
    tradeAuth.logout(request);
  } catch {
    // Clear the browser cookies even when server-side revocation fails.
    return NextResponse.json({ error: "Trade unlock revocation failed", success: false }, { status: 503, headers });
  }
  return NextResponse.redirect(new URL("/login", getPushRequestOrigin(request) || request.url), { status: 303, headers });
}
