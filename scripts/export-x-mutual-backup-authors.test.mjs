import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initXPipelineDb, upsertXPipelineAccount } from "../src/lib/x-pipeline-store.ts";
import { initXOwnedReaderStateDb } from "../src/lib/x-owned-reader-state.ts";
import { parseLaBackupConfig } from "../src/lib/x-reader-la-backup.ts";
import { DEFAULT_PRIORITY, exportMutualBackupAuthors } from "./export-x-mutual-backup-authors.mjs";

const db = new DatabaseSync(":memory:");
initXPipelineDb(db);
initXOwnedReaderStateDb(db);
db.exec("create table x_985_promotions (username_key text primary key)");
db.prepare("insert into x_985_promotions values ('kawzinvests')").run();
for (const [name, id] of [["kawzinvests", "11"], ["sss_crypto", "12"], ["quiet", null], ["off", "14"]]) {
  upsertXPipelineAccount({ username: name, name, tags: [] }, db);
  db.prepare("insert into x_owned_reader_state(username_key,username,user_id,updated_at) values(?,?,?,?)").run(name, name, id, "2026-12-22T00:00:00Z");
}
db.prepare("update x_accounts set enabled=0 where username_key='off'").run();
const { backup, excluded } = exportMutualBackupAuthors(db, ["sss_crypto", "quiet", "off"]);
assert.deepEqual(backup.authors, [{ username: "kawzinvests", userId: "11" }, { username: "sss_crypto", userId: "12" }], "迁移名单也算，只取已关注启用且有 ID 的");
assert.equal(backup.enabled, false, "导出总是关闭的");
assert.deepEqual(backup.priority, ["kawzinvests", "sss_crypto"]);
assert.deepEqual(excluded.filter(e => e.reason !== "priority_not_in_list"), [{ username: "off", reason: "not_followed_or_disabled" }, { username: "quiet", reason: "user_id_unknown" }]);
assert.equal(excluded.filter(e => e.reason === "priority_not_in_list").length, DEFAULT_PRIORITY.length - 2);
assert.ok(!backup.authors.some(a => a.username === "jason60704294" || a.username === "labubu_trader"));
// 导出的段落能被洛杉矶的严格解析直接接受。
assert.ok(parseLaBackupConfig(backup, [{ username: "la0", userId: "999" }]));
console.log("export mutual backup authors: read-only list, exclusions, LA parser accepts output");
