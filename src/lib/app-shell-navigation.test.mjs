import assert from "node:assert/strict";
import {
  primaryMobileNavItems,
  secondaryMobileNavItems,
} from "./app-shell-navigation.ts";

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
  ["signals", "alerts", "news", "holding"],
);
assert.deepEqual(
  secondaryMobileNavItems(items).map((item) => item.key),
  ["intel", "watch", "review", "settings"],
);
assert.deepEqual(items.map((item) => item.key), [
  "signals", "alerts", "news", "intel", "holding", "watch", "review", "settings",
]);

console.log("ok - app shell mobile navigation splits 8 destinations into 4 primary + 4 more");
