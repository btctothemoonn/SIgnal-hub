import assert from "node:assert/strict";
import test from "node:test";
import { probeSafe, sharedOwners } from "./altcoin-probe-safe.ts";

const safeA = "0xac76d02b1d1ea4d37a7576504b800e113ff9a3bd";
const safeB = "0x107a0cdba237d6d8ea317f4f72e795bf912c6ebb";

// eth_call replies recorded from Ethereum PublicNode on 2026-12-09.
const recorded = {
  [safeA]: {
    "0xe75235b8": "0x0000000000000000000000000000000000000000000000000000000000000003",
    "0xa0e67e2b": "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000004000000000000000000000000818566e881e762beac64dc32f81ffc380680251a000000000000000000000000de2014ba9edaf7346262f22298525b4101152a03000000000000000000000000cfc865258fdef9d03c9d6b31ee8d1b95bd52c2ca0000000000000000000000005eb055295565c61ab8b59ec2c07b65fab75b854a",
  },
  [safeB]: {
    "0xe75235b8": "0x0000000000000000000000000000000000000000000000000000000000000003",
    "0xa0e67e2b": "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000004000000000000000000000000044324d8ee214b498391a4f82d88961d089d7c9f000000000000000000000000b2d13ddec0befc41c64f6abdbc1eeca534ea9128000000000000000000000000cfc865258fdef9d03c9d6b31ee8d1b95bd52c2ca0000000000000000000000005eb055295565c61ab8b59ec2c07b65fab75b854a",
  },
};

const fetchRecorded = async (url, options) => {
  assert.equal(url, "https://rpc.example.test");
  const { id, method, params: [{ to, data }, block] } = JSON.parse(options.body);
  assert.equal(method, "eth_call");
  assert.equal(block, "0x195af58");
  return Response.json({ jsonrpc: "2.0", id, result: recorded[to]?.[data] ?? "0x" });
};
const options = {
  rpcUrls: { ethereum: "https://rpc.example.test" }, fetcher: fetchRecorded, blockTag: "0x195af58",
};

test("decodes a recorded Safe and finds both shared owners", async () => {
  const a = await probeSafe("ethereum", safeA.toUpperCase(), options);
  const b = await probeSafe("ethereum", safeB, options);
  assert.deepEqual(a, {
    threshold: 3,
    owners: [
      "0x818566e881e762beac64dc32f81ffc380680251a",
      "0xde2014ba9edaf7346262f22298525b4101152a03",
      "0xcfc865258fdef9d03c9d6b31ee8d1b95bd52c2ca",
      "0x5eb055295565c61ab8b59ec2c07b65fab75b854a",
    ],
  });
  assert.equal(b.threshold, 3);
  assert.equal(b.owners.length, 4);
  assert.deepEqual(sharedOwners(a, { ...b, owners: b.owners.map(owner => owner.toUpperCase()) }), a.owners.slice(2));
});

test("returns null for an empty or malformed response, and for execution reverts", async () => {
  assert.equal(await probeSafe("ethereum", "0x0000000000000000000000000000000000000001", options), null);
  assert.equal(await probeSafe("ethereum", safeA, {
    ...options, fetcher: async () => Response.json({ result: "0x1234" }),
  }), null);
  assert.equal(await probeSafe("ethereum", safeA, {
    ...options, fetcher: async () => Response.json({ error: { code: 3, message: "execution reverted" } }),
  }), null);
});

test("propagates RPC failures so callers can retry", async () => {
  await assert.rejects(probeSafe("ethereum", safeA, {
    ...options, fetcher: async () => new Response(null, { status: 429 }),
  }), /429/);
});
