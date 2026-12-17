import { ADMIN_SESSION_COOKIE, verifyAdminSessionToken } from "../../../../lib/admin-auth.ts";
import { APEWIRE_STATUS_KEY, type ApeWireStatus } from "../../../../lib/apewire-news.ts";
import { APEWIRE_PUSH_SETTING_KEY, apewirePushEnvEnabled, apewirePushSettingEnabled } from "../../../../lib/apewire-news-push.ts";
import { getEqnNewsStore } from "../../../../lib/eqn-news-store.ts";
import { getPushRequestOrigin } from "../../../../lib/web-push-api.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store" };
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });
function signedIn(request: Request) {
  const token = request.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${ADMIN_SESSION_COOKIE}=`))?.slice(ADMIN_SESSION_COOKIE.length + 1);
  return verifyAdminSessionToken(token);
}
function snapshot() {
  const store = getEqnNewsStore();
  const enabled = apewirePushSettingEnabled(store);
  const envEnabled = apewirePushEnvEnabled();
  return { enabled, envEnabled, effective: enabled && envEnabled, reader: store.getState<ApeWireStatus>(APEWIRE_STATUS_KEY) };
}

/** ApeWire push switch on the settings page. Stored with the news store so the TG and Web Push workers both see it. */
export async function GET(request: Request) {
  if (!signedIn(request)) return reply({ error: "Unauthorized" }, 401);
  try { return reply(snapshot()); }
  catch { return reply({ error: "News storage unavailable" }, 503); }
}

export async function PUT(request: Request) {
  if (!signedIn(request)) return reply({ error: "Unauthorized" }, 401);
  const fetchSite = request.headers.get("sec-fetch-site");
  if (request.headers.get("origin") !== getPushRequestOrigin(request) || (fetchSite && fetchSite !== "same-origin")) return reply({ error: "Same-origin request required" }, 403);
  let enabled: unknown;
  try {
    const text = await request.text();
    if (text.length > 1024) return reply({ error: "Request too large" }, 413);
    enabled = (JSON.parse(text) as { enabled?: unknown }).enabled;
  } catch { return reply({ error: "Invalid JSON" }, 400); }
  if (typeof enabled !== "boolean") return reply({ error: "enabled must be a boolean" }, 400);
  try { getEqnNewsStore().setState(APEWIRE_PUSH_SETTING_KEY, enabled); return reply(snapshot()); }
  catch { return reply({ error: "News storage unavailable" }, 503); }
}
