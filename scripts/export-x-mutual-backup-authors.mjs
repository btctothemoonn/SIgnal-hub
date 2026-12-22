// PM #98：在香港只读导出洛杉矶 cycle.json 用的 `backup` 段（用户名 + 用户 ID），供主人复制到洛杉矶 root 配置。
// 只读：以只读方式打开 X 采集库，不写库、不请求 X、不读会话或密钥。名单 = 香港自有读者名单（X_OWNED_READER_USERNAMES
// 加 985 迁移名单），只保留已关注且启用、且库里有用户 ID 的作者；其余逐个列在 stderr。enabled 固定输出 false，
// 由主人在洛杉矶确认后再改。重点作者取默认 10 位（可用 --priority a,b,c 覆盖），不在名单里的会被丢弃并提示。
// 用法（香港，ubuntu，在当前发布目录）：
//   node --experimental-strip-types --experimental-transform-types scripts/export-x-mutual-backup-authors.mjs > /tmp/xmb-backup.json
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { getXOwnedReaderConfig, normalizeXOwnedUsername } from "../src/lib/x-owned-reader-config.ts";
import { getXPipelineConfig } from "../src/lib/x-pipeline-config.ts";

export const DEFAULT_PRIORITY = ["kawzinvests", "sss_crypto", "dmjk001", "traders18", "octopusycc", "0xsleepinrain", "kuigas", "bigbottle44", "corleonefnf", "huang2024"];

/** 纯函数：从库里取名单。返回 backup 段和被排除的作者（及原因）。 */
export function exportMutualBackupAuthors(db, allowlist, priority = DEFAULT_PRIORITY) {
  const has = name => !!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name);
  const names = new Set(allowlist.map(normalizeXOwnedUsername).filter(Boolean));
  if (has("x_985_promotions")) for (const row of db.prepare("select username_key from x_985_promotions").all()) names.add(String(row.username_key));
  const excluded = [];
  const authors = [];
  for (const username of [...names].sort()) {
    const account = has("x_accounts") ? db.prepare("select enabled from x_accounts where username_key=?").get(username) : undefined;
    if (!account || Number(account.enabled) !== 1) { excluded.push({ username, reason: "not_followed_or_disabled" }); continue; }
    const state = has("x_owned_reader_state") ? db.prepare("select user_id from x_owned_reader_state where username_key=?").get(username) : undefined;
    const userId = typeof state?.user_id === "string" && /^[1-9]\d{0,19}$/.test(state.user_id) ? state.user_id : null;
    if (!userId) { excluded.push({ username, reason: "user_id_unknown" }); continue; }
    authors.push({ username, userId });
  }
  const included = new Set(authors.map(a => a.username));
  const keptPriority = priority.map(normalizeXOwnedUsername).filter(name => included.has(name)).slice(0, 10);
  for (const name of priority) if (!included.has(normalizeXOwnedUsername(name))) excluded.push({ username: name, reason: "priority_not_in_list" });
  return { backup: { enabled: false, authors, priority: keptPriority }, excluded };
}

function loadEnvFile(path) {
  try {
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const value = line.trim(); if (!value || value.startsWith("#")) continue;
      const i = value.indexOf("="); if (i < 1) continue;
      const key = value.slice(0, i).trim();
      // 只取名单与库路径相关的两项，不碰其他配置（尤其是密钥）。
      if ((key === "X_OWNED_READER_USERNAMES" || key === "X_PIPELINE_DB" || key === "SIGNAL_HUB_RUNTIME_DIR") && !process.env[key]) process.env[key] = value.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    }
  } catch { /* 没有 .env.local 时只用环境变量 */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  loadEnvFile(resolve(process.cwd(), ".env.local"));
  const at = process.argv.indexOf("--priority");
  const priority = at > 0 ? String(process.argv[at + 1] ?? "").split(",").filter(Boolean) : DEFAULT_PRIORITY;
  const db = new DatabaseSync(getXPipelineConfig().dbPath, { readOnly: true });
  try {
    const { backup, excluded } = exportMutualBackupAuthors(db, getXOwnedReaderConfig().allowlist, priority);
    for (const item of excluded) console.error(`excluded ${item.username}: ${item.reason}`);
    console.error(`authors=${backup.authors.length} priority=${backup.priority.length}`);
    console.log(JSON.stringify(backup, null, 2));
  } finally { db.close(); }
}
