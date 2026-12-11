// TEMPORARY: one-shot Binance trader key entry. Delete after setup.
import { handleKeySetup, SetupError } from '@/lib/trader-key-setup';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' };

export async function POST(request: Request) {
  try {
    return Response.json(await handleKeySetup(request), { headers });
  } catch (error) {
    const status = error instanceof SetupError ? error.status : 500;
    const message = error instanceof SetupError ? error.message : '保存失败';
    return Response.json({ ok: false, error: message }, { status, headers });
  }
}
