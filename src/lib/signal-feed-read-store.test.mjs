import assert from "node:assert/strict";
import { parseReadMarks, serializeReadMarks } from "./signal-feed-read-store.ts";

const DAY = 24 * 60 * 60_000, now = Date.UTC(2026, 11, 3);
assert.equal(parseReadMarks(null, now).size, 0);
assert.equal(parseReadMarks("{broken", now).size, 0);
const marks = parseReadMarks(JSON.stringify({ ids: { a: now - DAY, old: now - 8 * DAY, bad: "x" } }), now);
assert.deepEqual([...marks.keys()], ["a"]);
const raw = serializeReadMarks(marks, new Set(["a", "b"]), now);
assert.deepEqual(JSON.parse(raw).ids, { b: now, a: now - DAY }, "a keeps its first read time");
const many = new Map(Array.from({ length: 5003 }, (_, i) => [`id${i}`, now - i]));
assert.equal(Object.keys(JSON.parse(serializeReadMarks(many, new Set(), now)).ids).length, 5000);
console.log("ok - signal feed read marks persist, prune and survive damage");
