import assert from "node:assert/strict";
import { overflowMobileNavItems, primaryMobileNavItems } from "./app-shell-navigation.ts";

const items = [
  { key: "signals", label: "信号" },
  { key: "alerts", label: "异动" },
  { key: "news", label: "新闻交易" },
  { key: "intel", label: "AI情报" },
  { key: "holding", label: "Holding" },
  { key: "watch", label: "重点币" },
  { key: "review", label: "复盘" },
  { key: "settings", label: "设置" },
];

assert.deepEqual(
  primaryMobileNavItems(items).map((item) => item.key),
  ["signals", "alerts", "news", "intel", "holding", "watch", "review", "settings"],
);
assert.deepEqual(
  overflowMobileNavItems(items).map((item) => item.key),
  [],
);
// Every destination stays reachable directly in the mobile bottom bar.
assert.deepEqual(
  [...primaryMobileNavItems(items), ...overflowMobileNavItems(items)].map((item) => item.key).sort(),
  items.map((item) => item.key).sort(),
);
assert.deepEqual(items.map((item) => item.key), [
  "signals", "alerts", "news", "intel", "holding", "watch", "review", "settings",
]);

console.log("ok - app shell mobile navigation shows all destinations directly in bottom bar");
