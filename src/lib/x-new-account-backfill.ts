import { get6551NewAccountUpdates, has6551TwitterToken, NewAccountRateLimit } from "./6551-twitter.ts";
import { loadRuntimeConfig } from "./runtime-config.ts";
import { getXPipelineConfiguredAccounts } from "./x-pipeline-accounts.ts";
import { upsertXPipelineAccount, upsertXPipelineRealtimeUpdate } from "./x-pipeline-store.ts";

let queue = Promise.resolve();
let nextRequestAt = 0;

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

export function backfillNewTwitterAccounts(usernames: string[]): Promise<void> {
  for (const username of usernames) {
    queue = queue.then(() => backfill(username)).catch((error: unknown) => {
      if (error instanceof NewAccountRateLimit) nextRequestAt = error.retryAt;
      console.warn("x_new_account_backfill_failed", username, error instanceof Error ? error.message : "unknown");
    });
  }
  return queue;
}
