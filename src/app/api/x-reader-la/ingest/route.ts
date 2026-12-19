import { getXPipelineDb } from "../../../../lib/x-pipeline-store.ts";
import { handleLaIngest } from "../../../../lib/x-reader-la-ingest.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * 洛杉矶 X 读取器的单向签名推送（默认关闭）。不经网页登录（src/proxy.ts 只放行这一条精确路径），每个请求都必须带
 * X_READER_LA_PUSH_SECRET 的 HMAC 签名、毫秒时间戳和一次性 nonce。开关或密钥缺失时回 503，且不读正文、不打开数据库。
 * 拒收（401/400/409/413）只影响这一请求，不改动现有采集。逻辑见 src/lib/x-reader-la-ingest.ts。
 */
export async function POST(request: Request) {
  const outcome = await handleLaIngest(request, { openDb: getXPipelineDb });
  return json(outcome.status, outcome.body);
}

export function GET() {
  return json(405, { ok: false, error: "method not allowed" });
}
