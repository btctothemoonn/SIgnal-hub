import assert from "node:assert/strict";
import { readActiveStates } from "./system-health-systemd.ts";

const calls = [];
const answer = (batch) => async (args) => { calls.push(args); return args.length > 2 ? batch : `${args[1]}-alone`; };
assert.deepEqual(await readActiveStates(["a", "b"], answer("active\ninactive")), ["active", "inactive"]);
assert.equal(calls.length, 1, "one process answers for every unit");
for (const bad of ["", "active", "active\ninactive\nfailed"]) {
  assert.deepEqual(await readActiveStates(["a", "b"], answer(bad)), ["a-alone", "b-alone"], "a partial answer is never matched to the wrong unit");
}
assert.deepEqual(await readActiveStates(["a"], async () => ""), ["unknown"]);
assert.deepEqual(await readActiveStates([], async () => assert.fail("nothing to ask")), []);
console.log("ok - batched systemd states");
