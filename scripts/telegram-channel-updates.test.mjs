import assert from "node:assert/strict";
import { createChannelUpdatePoller } from "./telegram-channel-updates.mjs";

let clock = 0;
const makeChannel = (index, left = false) => ({
  channel: { ref: String(index), channelId: String(index), lastMessageAt: new Date(index * 1000).toISOString() },
  entity: { className: "Channel", left },
});
const calls = [];
const handled = [];
const poll = createChannelUpdatePoller({
  now: () => clock,
  getPts: async () => 10,
  getDifference: async (target, pts) => {
    calls.push([target.channel.ref, pts]);
    return { pts: pts + 1, final: true, timeout: 30, newMessages: [{ id: pts }] };
  },
  onMessages: (target, messages) => handled.push([target.channel.ref, messages[0].id]),
  onError: () => assert.fail("unexpected error"),
});
const channels = [makeChannel(0, true), ...Array.from({ length: 12 }, (_, i) => makeChannel(i + 1))];
await poll(channels);
assert.equal(calls.length, 10, "Telegram short polling is limited to ten channels");
assert.deepEqual(calls[0], ["0", 10], "unjoined channels take priority");
assert.deepEqual(handled[0], ["0", 10]);
clock = 29_999;
await poll(channels);
assert.equal(calls.length, 10, "respect server timeout");
clock = 30_000;
await poll(channels);
assert.deepEqual(calls[10], ["0", 11], "resume from applied pts");

const floodCalls = [];
const flood = createChannelUpdatePoller({
  now: () => clock,
  getPts: async () => 10,
  getDifference: async (target) => {
    floodCalls.push(target.channel.ref);
    throw Object.assign(new Error("FLOOD_WAIT"), { seconds: 120 });
  },
  onMessages: () => assert.fail(),
  onError: () => {},
});
await flood(channels);
clock += 119_999;
await flood(channels);
assert.deepEqual(floodCalls, ["0"], "a flood wait pauses all short polling");
clock += 1;
await flood(channels);
assert.deepEqual(floodCalls, ["0", "0"]);

console.log("ok - Telegram channel update selection, checkpoints, server delay and flood wait");
