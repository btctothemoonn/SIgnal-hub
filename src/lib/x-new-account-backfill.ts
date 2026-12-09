import { get6551NewAccountUpdates, has6551TwitterToken, NewAccountRateLimit } from "./6551-twitter.ts";
import { isNewAccountBackfillEnabled } from "./x-pipeline-config.ts";
import { loadRuntimeConfig } from "./runtime-config.ts";
import { getXPipelineConfiguredAccounts } from "./x-pipeline-accounts.ts";
import { upsertXPipelineAccount, upsertXPipelineRealtimeUpdate } from "./x-pipeline-store.ts";

let queue = Promise.resolve();
let nextRequestAt = 0;
let pending = 0;
const MAX_PER_SAVE = 10;
const MAX_PENDING = 20;

async function configuredAccount(username: string) {
  const config = await loadRuntimeConfig();
  return getXPipelineConfiguredAccounts(config).find(account =>
    account.username.toLowerCase() === username.toLowerCase());
}

async function backfill(username: string) {
  if (!/^[a-z0-9_]{1,15}$/i.test(username) || !has6551TwitterToken()) return;
  // Other newly saved authors keep their place during a Retry-After window.
  while (nextRequestAt > Date.now()) {
    const delay = Math.min(nextRequestAt - Date.now(), 2_147_483_647);
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  if (!await configuredAccount(username)) return;
  nextRequestAt = Date.now() + 1000;
  const updates = await get6551NewAccountUpdates(username);
  const account = await configuredAccount(username);
  if (!account || !updates.length) return;
  upsertXPipelineAccount(account);
  for (const update of updates) upsertXPipelineRealtimeUpdate(update);
}

// Reserve queue slots while forming the response, including work registered
// with Next after() whose response has not finished yet.
export function scheduleNewTwitterAccounts(
  usernames: string[],
  after: (callback: () => Promise<void>) => void,
): string | null {
  if (!isNewAccountBackfillEnabled() || !usernames.length) return null;
  if (!has6551TwitterToken()) return "账号已保存；缺少 6551 token，未安排历史回补。";
  const accepted = usernames.slice(0, Math.min(MAX_PER_SAVE, MAX_PENDING - pending));
  if (accepted.length) {
    pending += accepted.length;
    try {
      after(() => {
        for (const username of accepted) {
          queue = queue.then(() => backfill(username)).catch((error: unknown) => {
            if (error instanceof NewAccountRateLimit) nextRequestAt = error.retryAt;
            console.warn("x_new_account_backfill_failed", username, error instanceof Error ? error.message : "unknown");
          }).finally(() => { pending--; });
        }
        return queue;
      });
    } catch {
      pending -= accepted.length;
      return "账号已保存；未能安排 6551 历史回补。";
    }
  }
  const skipped = usernames.length - accepted.length;
  return skipped ? `账号均已保存；${skipped} 个超出回补上限（每次 ${MAX_PER_SAVE} 个，待处理最多 ${MAX_PENDING} 个），未安排历史回补。` : null;
}
