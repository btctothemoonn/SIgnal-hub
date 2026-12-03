import assert from "node:assert/strict";
import { overflowMobileNavItems, primaryMobileNavItems } from "./app-shell-navigation.ts";

const items = [
  { key: "signals", label: "信号" },
  { key: "alerts", label: "异动" },
  { key: "news", label: "新闻交易" },
  { key: "intel", label: "AI情报" },
  { key: "holding", label: "Holding" },
  { key: "stocks", label: "STOCKS" },
  { key: "review", label: "复盘" },
  { key: "settings", label: "设置" },
];

assert.deepEqual(
  primaryMobileNavItems(items).map((item) => item.key),
  ["signals", "alerts", "news", "holding"],
);
assert.deepEqual(
  overflowMobileNavItems(items).map((item) => item.key),
  ["intel", "stocks", "review", "settings"],
);
// Every destination stays reachable: bar + sheet cover the full shell list exactly once.
assert.deepEqual(
  [...primaryMobileNavItems(items), ...overflowMobileNavItems(items)].map((item) => item.key).sort(),
  items.map((item) => item.key).sort(),
);
assert.deepEqual(items.map((item) => item.key), [
  "signals", "alerts", "news", "intel", "holding", "stocks", "review", "settings",
]);

console.log("ok - app shell mobile navigation splits primary bar and 更多 sheet");
