import assert from "node:assert/strict";
import { startPrewarm, scheduleMediaSweep } from "./background-phase.mjs";

for (const once of [true, false]) {
  for (const stopped of [true, false]) {
    const calls = [];
    await startPrewarm(once, () => stopped, reason => calls.push(reason), ms => calls.push(ms));
    assert.deepEqual(calls, [...(once ? [] : [37000]), ...(stopped ? [] : ["startup"])]);
  }
}
for (let boot = 0; boot < 2; boot++) {
  let startup, tick, finish, count = 0;
  scheduleMediaSweep(async () => {
    count++;
    if (count === 1) await new Promise(resolve => { finish = resolve; });
  }, 21600000, {
    setTimeout(fn, delay) { assert.equal(delay, 83000); startup = fn; },
    setInterval(fn, period) { assert.equal(period, 21600000); assert.equal(tick, undefined); tick = fn; },
  });
  assert.equal(count, 0);
  const first = startup();
  await Promise.resolve();
  const second = tick();
  await Promise.resolve();
  assert.equal(count, 1);
  finish();
  await Promise.all([first, second, tick(), tick()]);
  assert.equal(count, 4);
}
