import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { utimesSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openEqnNewsStore } from "../src/lib/eqn-news-store.ts";
import { collectSignalSummaryInput } from "../src/lib/signal-summary-input.ts";

// Runs the real Telegram collector (daemon and `--once`) against a fake GramJS, to prove that
// [blocker 3] every ApeWire alias is recognised by the resolved channel and never enters the signal store, and
// [blocker 2] a broken news database or a failing ApeWire channel does not stop the signal channels.
const worker = fileURLToPath(new URL("./telegram-pipeline-worker.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "tg-apewire-"));
const SIGNAL_ID = "1111111111";
const APEWIRE_ID = "2123456789";
const nowSec = Math.floor(Date.now() / 1000);

writeFileSync(join(root, "fake-telegram.mjs"), `
const scenario = JSON.parse(process.env.FAKE_TG || "{}");
const entities = {
  signalone: { className: "Channel", id: { toString: () => "${SIGNAL_ID}" }, username: "signalone", title: "Signal One", left: false },
  apewirenewscn: { className: "Channel", id: { toString: () => "${APEWIRE_ID}" }, username: "apewirenewsCN", title: "ApeWire 中文", left: false },
  // A former username still resolving to the same channel: only the channel ID can tell.
  apewire_legacy: { className: "Channel", id: { toString: () => "${APEWIRE_ID}" }, username: "", title: "ApeWire 中文", left: false },
};
entities["-100${SIGNAL_ID}"] = entities.signalold = entities.signalone;
if (scenario.renamed) {
  entities["-100${APEWIRE_ID}"] = { ...entities.apewirenewscn, username: "renamed_wire" };
  delete entities.apewirenewscn;
}
if (scenario.daemon) {
  // Exercise the actual delayed media sweep, then end this fixture process.
  const later = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => ms === 83_000
    ? later(async () => { await fn(); process.exit(0); }, 50)
    : later(fn, ms, ...args);
}
const usernameOf = (ref) => String(typeof ref === "string" ? ref : ref?.username || "")
  .trim().replace(/^https?:\\/\\//i, "").replace(/^(www\\.)?(t\\.me|telegram\\.me|telegram\\.dog)\\//i, "").replace(/^s\\//i, "").replace(/^@+/, "").split(/[/?#]/)[0].toLowerCase();
const isApe = (entity) => String(entity?.id) === "${APEWIRE_ID}";
const message = (channelId, id, text) => ({ className: "Message", id, message: text, date: ${nowSec} - 60, peerId: { channelId: { toString: () => channelId } } });
const klass = (name) => class { constructor(args = {}) { Object.assign(this, args); this.className = name; } };
const group = (prefix) => new Proxy({}, { get: (_, name) => klass(prefix + name) });
export const Api = new Proxy({ channels: group("channels."), updates: group("updates."), messages: group("messages.") }, { get: (target, name) => target[name] ?? klass(String(name)) });
export const utils = { getInputChannel: (entity) => entity };
export class TelegramClient {
  connected = false;
  async connect() { this.connected = true; }
  async checkAuthorization() { return true; }
  async getMe() { return { id: 1 }; }
  async getEntity(ref) {
    const entity = entities[usernameOf(ref)];
    if (!entity || (scenario.signalBroken && !isApe(entity))) throw new Error("USERNAME_NOT_OCCUPIED");
    if (isApe(entity) && scenario.apewireBroken) throw Object.assign(new Error("CHANNEL_PRIVATE"), { errorMessage: "CHANNEL_PRIVATE" });
    return entity;
  }
  async getMessages(entity) {
    if (isApe(entity)) return [message("${APEWIRE_ID}", 7, "*ApeWire 快讯 $BTC")];
    return [message("${SIGNAL_ID}", 5, "signal one says hello")];
  }
  async invoke(request) {
    if (request.className === "channels.GetFullChannel") return { fullChat: { pts: 100 } };
    if (request.className === "updates.GetChannelDifference") return { className: "updates.ChannelDifferenceEmpty", pts: request.pts, final: true, timeout: 1 };
    return {};
  }
  addEventHandler() {}
  async downloadProfilePhoto() { return null; }
  async downloadMedia() { return null; }
  async disconnect() { this.connected = false; }
}
export class NewMessage { constructor(args) { this.args = args; } }
export class ConnectionTCPObfuscated {}
export class StringSession { constructor(value) { this.value = value; } }
`);
writeFileSync(join(root, "hooks.mjs"), `
const fake = ${JSON.stringify(pathToFileURL(join(root, "fake-telegram.mjs")).href)};
export async function resolve(specifier, context, next) {
  if (specifier === "telegram" || specifier.startsWith("telegram/")) return { url: fake, shortCircuit: true };
  return next(specifier, context);
}
`);
writeFileSync(join(root, "register.mjs"), `import { register } from "node:module"; register(${JSON.stringify(pathToFileURL(join(root, "hooks.mjs")).href)});`);

function run(name, { channels, env = {}, scenario = {} }) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  // A regular file where the news database's directory should be: the news store cannot open at all.
  writeFileSync(join(dir, "not-a-dir"), "x");
  const pipelineDb = join(dir, "telegram-pipeline.sqlite");
  const preview = join(dir, "media", SIGNAL_ID, "old.jpg");
  if (scenario.daemon) {
    mkdirSync(join(dir, "media", SIGNAL_ID), { recursive: true });
    writeFileSync(preview, "stale");
    utimesSync(preview, 1, 1);
  }
  const result = spawnSync(process.execPath, [
    "--experimental-strip-types", "--experimental-transform-types", "--no-warnings",
    "--import", pathToFileURL(join(root, "register.mjs")).href, worker, ...(scenario.daemon ? [] : ["--once"]),
  ], {
    cwd: dir, encoding: "utf8", timeout: 15_000,
    env: {
      PATH: process.env.PATH, HOME: dir, SIGNAL_HUB_RUNTIME_DIR: dir, TELEGRAM_PIPELINE_DB: pipelineDb,
      TELEGRAM_PIPELINE_MEDIA_DIR: join(dir, "media"), WEB_PUSH_WAKE_DIR: join(dir, "wake"),
      TELEGRAM_API_ID: "1", TELEGRAM_API_HASH: "hash", TELEGRAM_SESSION: "session", TELEGRAM_CHANNELS: channels.join(","),
      TELEGRAM_TRANSLATE_ENABLED: "false", EQN_NEWS_DB: join(dir, "not-a-dir", "news.sqlite"), FAKE_TG: JSON.stringify(scenario), ...env,
    },
  });
  const logs = result.stdout.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { raw: line }; } });
  const db = new DatabaseSync(pipelineDb);
  try {
    return {
      summaryIds: collectSignalSummaryInput({
        scope: "7d",
        startAt: new Date((nowSec - 3600) * 1000).toISOString(),
        endAt: new Date(nowSec * 1000).toISOString(),
      }, { SIGNAL_HUB_RUNTIME_DIR: dir, TELEGRAM_PIPELINE_DB: pipelineDb }).items.map(item => item.id),
      pruned: !existsSync(preview), status: result.status, stderr: result.stderr, logs,
      channels: db.prepare("SELECT channel_id, username, enabled FROM telegram_channels ORDER BY channel_id").all().map((row) => ({ ...row })),
      messages: db.prepare("SELECT channel_id, message_id FROM telegram_messages ORDER BY channel_id").all().map((row) => ({ ...row })),
    };
  } finally { db.close(); }
}

const signalOnly = (out, label) => {
  assert.equal(out.status, 0, `${label}: collector exits cleanly\n${out.stderr}\n${JSON.stringify(out.logs.slice(-8))}`);
  assert.deepEqual(out.channels, [{ channel_id: SIGNAL_ID, username: "signalone", enabled: 1 }], `${label}: only the signal channel is saved`);
  assert.deepEqual(out.messages, [{ channel_id: SIGNAL_ID, message_id: 5 }], `${label}: signal message stored, no ApeWire post`);
  assert.deepEqual(out.summaryIds, [`telegram:${SIGNAL_ID}:5`], `${label}: summary retains the ordinary channel only`);
  assert.ok(out.logs.some((row) => row.event === "telegram_channel_backfilled" && row.ref === "signalone"), `${label}: signal channel backfilled`);
};
const excluded = (out) => out.logs.filter((row) => row.event === "telegram_channel_apewire_excluded").map((row) => row.ref);

try {
  await test("cold start excludes a renamed ApeWire by the last known ID, including an alias without username", () => {
    const path = join(root, "renamed.sqlite");
    const news = openEqnNewsStore(path);
    news.setState("apewireStatus", { channel: "apewirenewsCN", channelId: APEWIRE_ID });
    news.close();
    const aliases = [`-100${APEWIRE_ID}`, "apewire_legacy"];
    for (const enabled of ["true", "false"]) {
      const out = run("renamed-" + enabled, {
        channels: [`-100${SIGNAL_ID}`, ...aliases],
        env: { EQN_NEWS_DB: path, APEWIRE_NEWS_ENABLED: enabled }, scenario: { renamed: true },
      });
      signalOnly(out, "renamed");
      assert.deepEqual(excluded(out).sort(), [...aliases].sort());
    }
  });
  await test("a previous ID from a different configured channel cannot suppress an ordinary channel", () => {
    const path = join(root, "unrelated.sqlite");
    const news = openEqnNewsStore(path);
    news.setState("apewireStatus", { channel: "previous_wire", channelId: SIGNAL_ID });
    news.close();
    const opts = { channels: [`-100${SIGNAL_ID}`], env: { EQN_NEWS_DB: path }, scenario: { renamed: true } };
    signalOnly(run("unrelated", opts), "changed config");
    signalOnly(run("unrelated-restart", opts), "changed config after restart");
  });
  await test("resident worker starts with and without ApeWire and runs media retention", () => {
    for (const enabled of ["true", "false"]) {
      const out = run("resident-" + enabled, { channels: ["signalone"], env: { APEWIRE_NEWS_ENABLED: enabled }, scenario: { daemon: true } });
      signalOnly(out, "daemon");
      assert.ok(out.logs.some(row => row.event === "telegram_pipeline_worker_started"));
      assert.ok(out.logs.some(row => row.event === "telegram_media_pruned" && row.removed === 1));
      assert.equal(out.pruned, true);
    }
  });
  await test("ordinary numeric IDs and aliases retain their resolved channel through a lookup failure", () => {
    for (const ref of [`-100${SIGNAL_ID}`, "signalold", "signalone"]) {
      const channels = [ref, "apewire_legacy"];
      signalOnly(run(ref, { channels }), ref);
      const retry = run(ref, { channels, scenario: { signalBroken: true } });
      assert.equal(retry.status, 0);
      assert.deepEqual(retry.channels, [{ channel_id: SIGNAL_ID, username: "signalone", enabled: 1 }]);
    }
  });
  const aliases = ["https://telegram.dog/apewirenewsCN", "t.me/s/APEWIRENEWSCN", "apewire_legacy"];
  await test("distinct public URLs cannot collapse into the same raw ref key", () => {
    signalOnly(run("same-host", { channels: [aliases[0], "https://telegram.dog/signalold"] }), "two telegram.dog aliases");
    signalOnly(run("same-path", { channels: [aliases[1], "t.me/s/signalold"] }), "two /s/ aliases");
  });
  // Aliases with the ApeWire reader on, while the news database cannot even be opened.
  const on = run("reader-on", { channels: ["signalone", ...aliases] });
  signalOnly(on, "reader on, news DB broken");
  assert.deepEqual(excluded(on).sort(), [...aliases].sort(), "every alias is excluded by the resolved channel");
  // Same aliases with the reader switched off: ApeWire still never becomes a signal channel.
  const off = run("reader-off", { channels: ["signalone", ...aliases], env: { APEWIRE_NEWS_ENABLED: "false" } });
  signalOnly(off, "reader off");
  assert.deepEqual(excluded(off).sort(), [...aliases].sort());
  // ApeWire itself failing (private channel) only affects ApeWire.
  const broken = run("apewire-broken", { channels: ["signalone"], scenario: { apewireBroken: true } });
  signalOnly(broken, "ApeWire channel unreadable");
  assert.ok(broken.logs.some((row) => /apewire/i.test(row.event ?? "") && /CHANNEL_PRIVATE/.test(JSON.stringify(row))), "ApeWire failure is logged on its own");
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("telegram pipeline keeps ApeWire out and runs on when ApeWire fails");
