import { getXPipelineDb } from "../../../../lib/x-pipeline-store.ts";
import { handleLaTakeover } from "../../../../lib/x-reader-la-takeover.ts";
import type { PushEvent } from "../../../../lib/important-push-types.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 顶班通知写进香港现有的运维推送队列（Web Push 照常投递；按事件 ID 去重）。失败只影响通知，不影响回答。 */
async function notify(event: PushEvent) {
  const { openOpsPushOutbox } = await import("../../../../lib/ops-watchdog-push.ts");
  const outbox = openOpsPushOutbox();
  try { outbox.appendEvent(event); } finally { outbox.close(); }
}

/**
 * PM #98：洛杉矶每轮开始前问香港要不要顶班（默认关闭：需要洛杉矶收件已开且 X_MUTUAL_BACKUP_ENABLED=true，否则 503）。
 * 不经网页登录（src/proxy.ts 只放行这一条精确路径），请求和回答都带 HMAC 签名，防伪造、防重放。逻辑见 src/lib/x-reader-la-takeover.ts。
 */
export async function POST(request: Request) {
  const outcome = await handleLaTakeover(request, { openDb: getXPipelineDb, notify });
  return new Response(outcome.body, { status: outcome.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...outcome.headers } });
}

export function GET() {
  return Response.json({ ok: false, error: "method not allowed" }, { status: 405, headers: { "Cache-Control": "no-store" } });
}
