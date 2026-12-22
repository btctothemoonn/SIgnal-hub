import { NextResponse, type NextRequest } from "next/server.js";
import { ADMIN_SESSION_COOKIE, verifyAdminSessionToken } from "./lib/admin-auth.ts";

const PUBLIC_PATHS = new Set([
  "/apple-touch-icon.png",
  "/favicon.ico",
  "/icon-192x192.png",
  "/icon-512x512.png",
  "/manifest.json",
  "/manifest.webmanifest",
  "/robots.txt",
]);

// Machine-to-machine endpoints (链上扫描, 洛杉矶 X 读取器, RPC 预算租约中心). Exact paths only, never a prefix; each route
// verifies its own HMAC signature with its own secret (no cookie) and answers 503 while its switch is off.
export const SIGNED_INGEST_PATHS = new Set([
  "/api/onchain-scan/ingest",
  "/api/x-reader-la/ingest",
  "/api/x-reader-la/takeover",
  "/api/rpc-quota/lease",
]);

function isPublicPath(pathname: string): boolean {
  if (pathname === "/api/login") return true;
  if (SIGNED_INGEST_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/api/")) return false;

  return (
    pathname === "/login" ||
    pathname.startsWith("/_next/") ||
    PUBLIC_PATHS.has(pathname) ||
    /\.[^/]+$/.test(pathname)
  );
}

function nextPath(request: NextRequest): string {
  const path = `${request.nextUrl.pathname}${request.nextUrl.search}`;
  return path || "/";
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (/^\/api\/(douyin|wecom)(\/|$)/.test(pathname)) {
    return NextResponse.json(
      { success: false, error: "Integration retired" },
      { status: 410, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  const token = request.cookies.get(ADMIN_SESSION_COOKIE)?.value;
  if (verifyAdminSessionToken(token)) {
    return NextResponse.next();
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json(
      { error: "Unauthorized", success: false },
      { status: 401, headers: pathname.startsWith("/api/push/") || pathname === "/api/rpc-usage" ? { "Cache-Control": "private, no-store" } : undefined },
    );
  }

  const loginUrl = new URL("/login", request.url);
  loginUrl.searchParams.set("next", nextPath(request));
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
