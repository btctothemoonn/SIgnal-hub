// 重点币 pushes: one notification per event kind per cycle, only for events that just happened.
import type { PushEvent } from "./important-push-types.ts";
import type { WatchCoinConfig } from "./watch-coin-config.ts";

export const WATCH_PUSH_RULES = {
  /** Events older than this (first-run backfill, catch-up after an outage) are recorded but never pushed. */
  freshMs: 60 * 60_000,
  ttlMs: 6 * 60 * 60_000,
  ruleVersion: "watch-coin-push-v1",
} as const;

export type WatchEvent = { atMs: number; kind: string; key: string; detail: Record<string, unknown> };

/** Kinds that push, in display order, with priority 1 for the ones that can mean sell pressure now. */
export const PUSH_KINDS: Record<string, { priority: 0 | 1; label: string }> = {
  project_deposit: { priority: 1, label: "项目方往交易所转币" },
  project_out: { priority: 1, label: "项目方地址转出" },
  holder_deposit: { priority: 1, label: "前十大户充值交易所" },
  big_deposit: { priority: 0, label: "大额充值交易所" },
  vesting_release: { priority: 0, label: "解锁已释放" },
  unlock_reminder: { priority: 0, label: "解锁临近" },
};

const compact = (value: number) => {
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (abs >= 1e4) return `${(value / 1e4).toFixed(abs >= 1e6 ? 0 : 1)} 万`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
};
const usd = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? `$${compact(value)}` : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const shanghai = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });

function line(coin: WatchCoinConfig, event: WatchEvent) {
  const d = event.detail;
  switch (event.kind) {
    case "project_deposit":
    case "project_out":
    case "holder_deposit":
    case "big_deposit":
      return `${String(d.fromLabel ?? "")} → ${String(d.toLabel ?? "")}：${compact(num(d.amount))} 枚 ${usd(d.usd)}`.trim();
    case "vesting_release":
      return `解锁合约转出 ${compact(num(d.amount))} 枚 ${usd(d.usd)}，剩余锁定 ${compact(num(d.balance))}`;
    case "unlock_reminder":
      return `${shanghai.format(num(d.unlockAt))}（北京时间）解锁 ${compact(num(d.amount))} 枚 ${usd(d.usd)}，占真实流通约 ${num(d.pctOfFloat).toFixed(1)}%`;
    default:
      return `${coin.symbol} ${event.kind}`;
  }
}

export function buildWatchPushes(coin: WatchCoinConfig, events: readonly WatchEvent[], nowMs: number): PushEvent[] {
  const fresh = events.filter(e => PUSH_KINDS[e.kind] && nowMs - e.atMs <= WATCH_PUSH_RULES.freshMs);
  const out: PushEvent[] = [];
  for (const kind of Object.keys(PUSH_KINDS)) {
    const group = fresh.filter(e => e.kind === kind).sort((a, b) => a.atMs - b.atMs);
    if (!group.length) continue;
    const spec = PUSH_KINDS[kind];
    const totalUsd = group.reduce((sum, e) => sum + num(e.detail.usd), 0);
    const lines = group.slice(0, 3).map(e => line(coin, e));
    if (group.length > 3) lines.push(`另有 ${group.length - 3} 笔`);
    const at = new Date(nowMs).toISOString();
    const key = group.map(e => e.key).join(",");
    out.push({
      id: `watch:${coin.symbol}:${kind}:${key}`.slice(0, 200),
      source: "signals",
      // Unique per push: Web Push drops a second delivery of the same episode on a device.
      episodeId: `watch:${coin.symbol}:${kind}:${group[0].key}`.slice(0, 200),
      stage: "watch_coin",
      priority: spec.priority,
      title: `${coin.symbol}：${spec.label}${group.length > 1 ? ` ×${group.length}` : ""}${totalUsd > 0 && group.length > 1 ? `（合计 ${usd(totalUsd)}）` : ""}`,
      body: lines.join("\n"),
      target: "/watch",
      occurredAt: new Date(group.at(-1)!.atMs).toISOString(),
      expiresAt: new Date(nowMs + WATCH_PUSH_RULES.ttlMs).toISOString(),
      sourcePublishedAt: at,
      ruleVersion: WATCH_PUSH_RULES.ruleVersion,
      evidence: group.slice(0, 5).map(e => `${e.kind}:${e.key}`),
    });
  }
  return out;
}
