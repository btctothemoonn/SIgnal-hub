import assert from "node:assert/strict";
import {
  createSnapshotEventStream,
  isSnapshotEventStreamShutdown,
  registerSnapshotEventStream,
} from "./snapshot-event-stream.ts";

// Behind Caddy, EventSource reconnects reuse kept-alive upstream connections
// after SIGTERM; streams opened during shutdown must end at once.
const open = () => createSnapshotEventStream({ event: "test", pollMs: 5, getRevision: () => null, getSnapshot: () => ({}) }).getReader();

const before = open();
assert.equal((await before.read()).done, false, "streams run normally before shutdown");
assert.equal(isSnapshotEventStreamShutdown(), false);

process.emit("SIGTERM");
assert.equal(isSnapshotEventStreamShutdown(), true);
assert.equal((await before.read()).done, true, "open streams are drained on SIGTERM");

const reconnect = open();
assert.equal((await reconnect.read()).done, true, "a reconnect during shutdown ends without sending a snapshot");

let closed = false;
let wiredBeforeClose = false;
const unregister = registerSnapshotEventStream(() => { closed = true; });
wiredBeforeClose = !closed;
await Promise.resolve();
assert.equal(wiredBeforeClose, true, "the caller can finish wiring before the stream is closed");
assert.equal(closed, true, "custom streams registered during shutdown are closed");
assert.equal(typeof unregister, "function");

console.log("ok - SSE streams opened during shutdown end immediately");
