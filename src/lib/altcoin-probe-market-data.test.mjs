import assert from "node:assert/strict";
import test from "node:test";
import { binanceCloses, lookupContracts } from "./altcoin-probe-chain.ts";
import { createProbeMarketData } from "./altcoin-probe-market-data.ts";

function mockClient(responses) {
  let time = Date.UTC(2026, 11, 9);
  const start = time;
  const calls = [];
  const client = createProbeMarketData(async url => {
    calls.push([new URL(url).pathname, time - start]);
    assert.ok(responses.length, "unexpected HTTP request");
    return responses.shift();
  }, () => time, async ms => { time += ms; });
  return { client, calls, advance: ms => { time += ms; } };
}
const limited = header => new Response(null, { status: 429, headers: header ? { "Retry-After": header } : {} });

for (const [name, header] of Object.entries({
  negative: "-5", fractional: "1.5", exponential: "1e30", infinity: "Infinity",
  overflow: "9".repeat(400), isoDate: "2026-12-09T00:00:10Z", invalidDay: "Tue, 31 Feb 2026 00:00:00 GMT",
})) {
  test(`malformed Retry-After (${name}) preserves exponential backoff`, async () => {
    const { client, calls } = mockClient([limited(), limited(header), Response.json({ok: true})]);
    await client.coinGecko("/coins/a");
    assert.deepEqual(calls.map(([, ms]) => ms), [0, 2000, 6000]);
  });
}

for (const header of ["9".repeat(307), "Fri, 01 Jan 2100 00:00:00 GMT"]) {
  test(`oversized Retry-After (${header.slice(0, 12)}) releases the queue after 15 minutes`, async () => {
    const { client, calls, advance } = mockClient([limited(header), Response.json({ok: true})]);
    await assert.rejects(client.coinGecko("/coins/a"), /cooldown/);
    advance(899999);
    await assert.rejects(client.coinGecko("/coins/b"), /cooldown/);
    advance(1);
    await client.coinGecko("/coins/b");
    assert.deepEqual(calls.map(([, ms]) => ms), [0, 900000]);
  });
}

test("obsolete HTTP-date forms are interpreted as UTC", async () => {
  for (const header of ["Wednesday, 09-Dec-26 00:00:08 GMT", "Wed Dec  9 00:00:08 2026"]) {
    const { client, calls } = mockClient([limited(header), Response.json({ok: true})]);
    await client.coinGecko("/coins/a");
    assert.deepEqual(calls.map(([, ms]) => ms), [0, 8000]);
  }
});

test("CoinGecko honors Retry-After seconds and HTTP dates and spaces queued coins", async () => {
  const ok = () => Response.json({ ok: true });
  const deadline = new Date(Date.UTC(2026, 11, 9, 0, 0, 8)).toUTCString();
  const { client, calls } = mockClient([limited("3"), limited(deadline), ok(), ok()]);
  await Promise.all([client.coinGecko("/coins/a"), client.coinGecko("/coins/b")]);
  assert.deepEqual(calls.map(([, ms]) => ms), [0, 3000, 8000, 10000]);
  assert.deepEqual(calls.map(([path]) => path.split("/").pop()), ["a", "a", "a", "b"]);
});

test("missing Retry-After uses bounded exponential waits and exhausted retries do not poison later cases", async () => {
  const { client, calls, advance } = mockClient([...Array.from({length: 6}, () => limited()), Response.json({ok: true})]);
  await assert.rejects(client.coinGecko("/coins/a"), /retry limit/);
  await assert.rejects(client.coinGecko("/coins/b"), /cooldown/);
  assert.equal(calls.length, 3);
  advance(8000);
  await assert.rejects(client.coinGecko("/coins/b"), /retry limit/);
  advance(30000);
  assert.deepEqual(await client.coinGecko("/coins/a"), {ok: true});
  assert.deepEqual(calls.map(([, ms]) => ms), [0, 2000, 6000, 14000, 30000, 60000, 90000]);
});

test("long server cooldown skips uncached cases without further HTTP requests or delaying cache hits", async () => {
  const { client, calls, advance } = mockClient([Response.json({rank: 1}), limited("120"), Response.json({rank: 2})]);
  await client.coinGecko("/coins/a");
  await assert.rejects(client.coinGecko("/coins/b"), /429/);
  await assert.rejects(client.coinGecko("/coins/c"), /429/);
  assert.deepEqual(await client.coinGecko("/coins/a"), {rank: 1});
  assert.equal(calls.length, 2);
  advance(120000);
  assert.deepEqual(await client.coinGecko("/coins/b"), {rank: 2});
});

test("coin lookup reuses cached market-cap ranks and contract details", async () => {
  let calls = 0;
  const address = "0x" + "1".repeat(40);
  const fetcher = async url => {
    calls++;
    if (url.includes("/search?")) return Response.json({coins: [
      {id: "other", symbol: "AAA", market_cap_rank: 80}, {id: "selected", symbol: "AAA", market_cap_rank: 2},
    ]});
    assert.match(url, /\/coins\/selected\?/);
    return Response.json({platforms: {ethereum: address}});
  };
  const expected = {coingeckoId: "selected", contracts: [{chain: "ethereum", address}]};
  assert.deepEqual(await lookupContracts("AAA", fetcher), expected);
  assert.deepEqual(await lookupContracts("AAA", fetcher), expected);
  assert.equal(calls, 2);
});

test("per-coin price cache coalesces requests and expires after eight minutes", async t => {
  t.mock.timers.enable({apis: ["Date"], now: Date.UTC(2026, 11, 9)});
  let calls = 0;
  const fetcher = async () => Response.json([[0, "", "", "", String(++calls)]]);
  const read = (perp = "AAAUSDT", hours = 48) => binanceCloses(perp, fetcher, hours);
  const [a, b] = await Promise.all([read(), read()]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  await read("BBBUSDT");
  await read("AAAUSDT", 24);
  t.mock.timers.tick(479999);
  assert.deepEqual(await read(), a);
  t.mock.timers.tick(1);
  assert.notDeepEqual(await read(), a);
  assert.equal(calls, 4);
});
