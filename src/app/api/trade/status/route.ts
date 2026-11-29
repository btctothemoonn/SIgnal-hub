import { handleTrade } from '../../../../lib/trade-proxy.ts';
import { getCachedBinanceHoldingSnapshot } from '../../../../lib/binance-holdings-cache.ts';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  return handleTrade(request, 'status', { loadBinanceHoldings: getCachedBinanceHoldingSnapshot });
}
