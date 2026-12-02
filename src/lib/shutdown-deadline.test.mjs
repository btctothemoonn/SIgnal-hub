import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SHUTDOWN_GRACE_MS, installShutdownDeadline, shutdownGraceMs } from "./shutdown-deadline.ts";

function fakeProcess() {
  const listeners = { SIGTERM: [], SIGINT: [] };
  const kills = [];
  const removed = [];
  return {
    kills, removed, listeners,
    pid: 4242,
    once(signal, listener) { listeners[signal].push(listener); },
    removeAllListeners(signal) { removed.push(signal); listeners[signal] = []; },
    kill(pid, signal) { kills.push([pid, signal]); },
    emit(signal) { for (const listener of [...listeners[signal]]) listener(); },
  };
}

test("SIGTERM re-raises itself with default handling after the grace period", () => {
  const target = fakeProcess();
  const scheduled = [];
  installShutdownDeadline({ graceMs: 1500, target, schedule: (callback, ms) => scheduled.push({ callback, ms }) });
  assert.equal(scheduled.length, 0, "nothing happens before a signal");

  target.emit("SIGTERM");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 1500);
  assert.deepEqual(target.kills, [], "ordinary requests get the grace period first");

  scheduled[0].callback();
  assert.deepEqual(target.removed.sort(), ["SIGINT", "SIGTERM"], "graceful handlers are dropped so the signal terminates");
  assert.deepEqual(target.kills, [[4242, "SIGTERM"]]);
});

test("a second signal does not schedule a second deadline", () => {
  const target = fakeProcess();
  const scheduled = [];
  installShutdownDeadline({ graceMs: 10, target, schedule: (callback, ms) => scheduled.push({ callback, ms }) });
  target.emit("SIGINT");
  target.emit("SIGTERM");
  assert.equal(scheduled.length, 1);
  scheduled[0].callback();
  assert.deepEqual(target.kills, [[4242, "SIGINT"]], "the first signal decides how the process ends");
});

test("grace period parsing", () => {
  assert.equal(shutdownGraceMs(undefined), DEFAULT_SHUTDOWN_GRACE_MS);
  assert.equal(shutdownGraceMs(""), DEFAULT_SHUTDOWN_GRACE_MS);
  assert.equal(shutdownGraceMs("abc"), DEFAULT_SHUTDOWN_GRACE_MS);
  assert.equal(shutdownGraceMs("-1"), DEFAULT_SHUTDOWN_GRACE_MS);
  assert.equal(shutdownGraceMs("0"), 0);
  assert.equal(shutdownGraceMs("2500"), 2500);
});
