import type { NextRequest } from "next/server";
import { ADMIN_SESSION_COOKIE, verifyAdminSessionToken } from "../../../../lib/admin-auth.ts";
import { openHoldingMonitorStore } from "../../../../lib/holding-monitor-store.ts";
import { HOLDING_RISK_RULES, clampTrailPct } from "../../../../lib/holding-risk.ts";
import { readHoldingSignalContext } from "../../../../lib/holding-risk-sources.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };
const unauthorized = () => Response.json({ success: false, error: "Unauthorized" }, { status: 401, headers });

// Holding risk inputs for the Binance tab (docs/holding-risk.md): per-position trail overrides, the
// worker's hourly beta/correlation stats and the board states of held coins. Positions themselves come
// from /api/holdings/binance; the page combines them with holding-risk.ts.
function view(store: ReturnType<typeof openHoldingMonitorStore>) {
  const stats = store.readRiskStats();
  const context = readHoldingSignalContext();
  return {
    rules: {
      trailPct: HOLDING_RISK_RULES.trailPct, minTrailPct: HOLDING_RISK_RULES.minTrailPct, maxTrailPct: HOLDING_RISK_RULES.maxTrailPct,
      approachPct: HOLDING_RISK_RULES.approachPct, clusterCorrelation: HOLDING_RISK_RULES.clusterCorrelation, scenarioPct: HOLDING_RISK_RULES.scenarioPct,
    },
    settings: store.readRiskSettings(),
    stats: stats?.stats ?? null,
    runner: context.runner.map(coin => ({
      symbol: coin.symbol, stage: coin.stage,
      strength: coin.stage === "exit" ? coin.strength : undefined,
      trail: coin.stage === "running" || coin.stage === "topping" ? coin.trail : undefined,
    })),
    equities: context.equities.filter(state => state.breakdown).map(state => ({ symbol: state.symbol, strong: Boolean(state.breakdown?.strong) })),
  };
}

export async function GET(request: NextRequest) {
  if (!verifyAdminSessionToken(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)) return unauthorized();
  try {
    const store = openHoldingMonitorStore();
    try {
      return Response.json({ success: true, risk: view(store) }, { headers });
    } finally {
      store.close();
    }
  } catch {
    return Response.json({ success: false, error: "持仓风控暂时不可用" }, { status: 503, headers });
  }
}

/** Set (trailPct) or clear (trailPct: null) one position's trail %. */
export async function POST(request: NextRequest) {
  if (!verifyAdminSessionToken(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)) return unauthorized();
  let body: { symbol?: unknown; side?: unknown; trailPct?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ success: false, error: "请求格式错误" }, { status: 400, headers });
  }
  const symbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
  const side = body.side === "LONG" || body.side === "SHORT" ? body.side : null;
  const trailPct = body.trailPct === null ? null : clampTrailPct(body.trailPct);
  if (!/^[A-Z0-9]{2,30}$/.test(symbol) || !side || (body.trailPct !== null && trailPct === null)) {
    return Response.json({ success: false, error: "参数无效" }, { status: 400, headers });
  }
  try {
    const store = openHoldingMonitorStore();
    try {
      store.setRiskTrail(`${symbol}:${side}`, trailPct);
      return Response.json({ success: true, risk: view(store) }, { headers });
    } finally {
      store.close();
    }
  } catch {
    return Response.json({ success: false, error: "保存失败" }, { status: 503, headers });
  }
}
