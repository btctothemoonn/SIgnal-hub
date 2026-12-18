import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { normalizeEqnNews } from "./eqn-news-core.ts";
import { resolveEqnAsset } from "./eqn-news-market.ts";
import { openEqnNewsStore } from "./eqn-news-store.ts";

const time = Date.UTC(2026, 10, 30);
const make = (zh, fields = {}) => normalizeEqnNews({ time, zh, ...fields }, "mcp", time);

const armStory = "*Arm与Anthropic达成合作，共同推进物理AI的模型硬件标准 #ARM • #ANT";

test("show both watchlist tickers from Tradfin hashtags on WS and history records", () => {
  const ws = normalizeEqnNews({ timestamp: time, source_name: "Tradfin", news_title: armStory, coins_included: [] }, "ws");
  assert.deepEqual(ws.coins.map(c => c.symbol), ["ARM", "ANT"]);
  assert.deepEqual(make(armStory, { en: "#ARM • #ANT" }).coins.map(c => c.symbol), ["ARM", "ANT"]);
  assert.deepEqual(make("更新", { body: "消息＃AVGO · #SAMSUNG #AVGO" }).coins.map(c => c.symbol), ["AVGO", "SAMSUNG"]);
  assert.deepEqual(make("#AI #NEWS #123 #Arm #ARM_news #ANTx word#ARM https://example.org/#ANT").coins, []);
  assert.deepEqual(make(armStory, { coins: ["SOL"] }).coins.map(c => c.symbol), ["SOL"]);
  assert.deepEqual(make("BTCUSDT $ETH #ARM #ANT #MU #PLTR").coins.map(c => c.symbol), ["BTC", "ETH", "ARM", "ANT", "MU"]);
});

test("reindex untagged stories after v5 once and preserve provider symbols", () => {
  const dir = mkdtempSync(join(tmpdir(), "eqn-tags-"));
  const path = join(dir, "history.sqlite");
  let store = openEqnNewsStore(path);
  try {
    store.upsert({ ...make(armStory, { no: 1 }), coins: [], score: 0, aiPairs: [
      { symbol: "ARM", venue: "binance", pair: "ARMUSDT" },
      { symbol: "BTC", venue: "binance", pair: "BTCUSDT" },
    ] });
    store.upsert(make(armStory, { no: 2, coins: ["SOL"] }));
    store.setState("migration:textCoins:v6", null);
    store.close();
    store = openEqnNewsStore(path);
    for (const coin of ["ARM", "ANT"]) assert.deepEqual(store.feed({ coin }).items.map(x => x.id), ["1"]);
    assert.equal(store.get("1").score, 10);
    assert.deepEqual(store.get("1").aiPairs.map(p => p.symbol), ["BTC"]);
    assert.deepEqual(store.get("2").coins.map(c => c.symbol), ["SOL"]);
    const revision = store.feedRevision();
    store.close();
    store = openEqnNewsStore(path);
    assert.equal(store.feedRevision(), revision);
  } finally {
    store.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("infer canonical TradFi tickers from unambiguous mentions", () => {
  for (const [symbol, examples] of Object.entries({
    TSLA: ["TSLA盘后上涨", "特斯拉交付量创新高", "Tesla raises guidance"],
    AAPL: ["AAPL reports", "苹果公司公布财报", "Apple shares rally"],
    COIN: ["COIN", "COIN盘前下跌", "NASDAQ: COIN", "Coinbase shares gain", "Coinbase 股价上涨"],
    MSTR: ["MSTR增持", "MicroStrategy acquires bitcoin", "微策略增持比特币"],
    AMD: ["AMD launches new chips", "超微半导体发布财报", "Advanced Micro Devices reports"],
    XAU: ["XAU/USD rallies", "现货黄金上涨", "spot gold hits a record"],
  })) {
    for (const title of examples) {
      const [coin] = make(title).coins;
      assert.equal(coin?.symbol, symbol, title);
      assert.equal(resolveEqnAsset(coin.symbol, "hyperliquid", [{ name: `xyz:${symbol}` }]).tradable, true, "xyz HIP-3 markets are tradable");
    }
  }
  for (const title of ["a coin trading strategy", "GOLD COIN giveaway", "Apple pie recipe", "苹果价格随水果丰收下跌",
    "strategy shifts at a gold mine", "黄金周出行", "现货金融工具", "coin", "Coinbase lists a new token", "超微电脑发布财报", "xTSLA AMD64 NotMicroStrategy"]) {
    assert.deepEqual(make(title).coins, [], title);
  }
  assert.deepEqual(make("BTCUSDT 与特斯拉", { en: "Tesla and TSLA" }).coins.map(x => x.symbol), ["BTC", "TSLA"]);
  assert.deepEqual(make("特斯拉", { coins: ["SOL"] }).coins.map(x => x.symbol), ["SOL"]);
});

test("upgrade a pre-FTS database and keep literal searches in sync through merge, edit and prune", () => {
  const dir = mkdtempSync(join(tmpdir(), "eqn-history-"));
  const path = join(dir, "history.sqlite");
  let db, store;
  try {
    const old = { ...make("特斯拉最新交付报告", { no: 1, en: 'News: 5%_off "today" OR tomorrow' }), coins: [] };
    db = new DatabaseSync(path);
    db.exec("CREATE TABLE eqn_news(id TEXT PRIMARY KEY, no INTEGER UNIQUE, published INTEGER NOT NULL, received INTEGER NOT NULL, identity TEXT NOT NULL, source TEXT NOT NULL, search TEXT NOT NULL, json TEXT NOT NULL)");
    db.prepare("INSERT INTO eqn_news VALUES(?,?,?,?,?,?,?,?)").run(old.id, old.no, time, time, old.identity, old.source, old.title + "\n" + old.original, JSON.stringify(old));
    db.exec("CREATE TABLE eqn_news_state(key TEXT PRIMARY KEY,json TEXT NOT NULL); INSERT INTO eqn_news_state VALUES('migration:textCoins:v3','true'),('migration:textCoins:v4','true')");
    db.close();
    db = undefined;
    store = openEqnNewsStore(path);
    db = new DatabaseSync(path);
    assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE name='eqn_news_fts'").get()?.sql ?? "", /using fts5/i);
    const ids = (q, extra) => store.feed({ q, ...extra }).items.map(x => x.id);
    for (const q of ["拉最新", "交付", "交", "ews:", "%_", "5%_OFF", '"today" OR', "or"]) assert.deepEqual(ids(q), ["1"], q);
    for (const q of ['" OR *', "%x", "NEAR(", "ews\0no", "' OR 1=1 --"]) assert.deepEqual(ids(q), [], q);
    assert.deepEqual(ids("最新", { coin: "TSLA" }), ["1"]);

    const ws = normalizeEqnNews({ timestamp: time, zh: "placeholder keyword", source: "wire", url: "https://example.org/item" }, "ws", time);
    store.upsert(ws);
    assert.deepEqual(ids("placeholder"), [ws.id]);
    store.upsert(make("canonical keyword", { no: 2, source: "wire", source_url: ws.sourceUrl }));
    assert.deepEqual(ids("placeholder"), []);
    assert.deepEqual(ids("canonical"), ["2"]);
    store.upsert(make("revised keyword", { no: 2, source: "wire" }));
    assert.deepEqual(ids("canonical"), []);
    assert.deepEqual(ids("revised"), ["2"]);
    store.setBlockedSources(["wire"]);
    assert.deepEqual(ids("revised"), []);
    store.setBlockedSources([]);
    store.close();
    store = openEqnNewsStore(path);
    assert.deepEqual(ids("revised"), ["2"]);
    db.exec("BEGIN");
    assert.equal(db.prepare("SELECT count(*) AS n FROM eqn_news").get().n, 2);
    store.prune(time + 31 * 86400000);
    assert.deepEqual(ids("keyword"), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM eqn_news").get().n, 2, "reader retains its snapshot");
    assert.ok(statSync(path + "-wal").size > 0);
    db.exec("COMMIT");
    store.prune(time + 31 * 86400000);
    assert.equal(statSync(path + "-wal").size, 0, "an idle prune retries the checkpoint");
    db.exec("INSERT INTO eqn_news_fts(eqn_news_fts,rank) VALUES('integrity-check',1)");
  } finally {
    db?.close();
    store?.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
