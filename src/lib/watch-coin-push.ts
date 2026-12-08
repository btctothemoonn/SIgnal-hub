// 重点币 pushes: one notification per event kind per cycle, only for events that just happened.
import type { PushEvent } from "./important-push-types.ts";
import type { WatchCoinConfig } from "./watch-coin-config.ts";

export const WATCH_PUSH_RULES = {
  /** Events older than this (first-run backfill, catch-up after an outage) are recorded but never pushed. */
  freshMs: 60 * 60_000,
  ttlMs: 6 * 60 * 60_000,
  ruleVersion: "watch-coin-push-v2",
} as const;

export type WatchEvent = { atMs: number; kind: string; key: string; detail: Record<string, unknown> };

/** Kinds that push, in display order, with priority 1 for the ones that can mean sell pressure now. */
export const PUSH_KINDS: Record<string, { priority: 0 | 1; label: string }> = {
  lockup_claim: { priority: 1, label: "以太坊锁仓被领取" },
  vault_out: { priority: 1, label: "项目 Safe 转出" },
  lockup_changed: { priority: 1, label: "锁仓合约参数被修改" },
  vesting_release: { priority: 1, label: "锁仓份额跨链转入 BSC" },
  project_deposit: { priority: 1, label: "项目方往交易所转币" },
  project_out: { priority: 1, label: "项目方地址转出" },
  holder_deposit: { priority: 1, label: "前十大户充值交易所" },
  reserve_jump: { priority: 1, label: "交易所储备快速增加" },
  listing: { priority: 1, label: "新交易所上线" },
  oi_squeeze: { priority: 1, label: "OI 急升价格不跌（逼空风险）" },
  big_deposit: { priority: 0, label: "大额充值交易所" },
  premium_spike: { priority: 0, label: "韩元溢价拉升" },
  funding_negative: { priority: 0, label: "资金费率转负（空头付费）" },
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
      return `跨链合约放出 ${compact(num(d.amount))} 枚 ${usd(d.usd)} 到 BSC，以太坊侧还剩 ${compact(num(d.balance))}`;
    case "lockup_claim":
      return `${String(d.label)}锁仓${d.viaClaim ? "被领取" : "被管理员提走（非正常领取）"} ${compact(num(d.amount))} 枚 ${usd(d.usd)}，剩余可领 ${compact(num(d.available))}`;
    case "vault_out":
      return `${String(d.label)}转出 ${compact(num(d.amount))} 枚 ${usd(d.usd)}，还剩 ${compact(num(d.balance))}`;
    case "lockup_changed":
      return `${String(d.label)}锁仓参数变化：开始时间 ${shanghai.format(num(d.startBefore))} → ${shanghai.format(num(d.startAfter))}，锁定 ${compact(num(d.lockedBefore))} → ${compact(num(d.lockedAfter))}`;
    case "reserve_jump": {
      const top = Array.isArray(d.top) ? (d.top as { label: string; amount: number }[]).map(t => `${t.label} +${compact(t.amount)}`).join("、") : "";
      return `24 小时增加 ${compact(num(d.amount))} 枚（+${num(d.pct).toFixed(1)}%）${usd(d.usd)}，现存 ${compact(num(d.total))}${top ? `；${top}` : ""}`;
    }
    case "listing":
      return `${String(d.venue)} 出现 ${String(d.market)}${d.status ? `（${String(d.status)}）` : ""}`;
    case "oi_squeeze":
      return `${num(d.hours)} 小时内合约持仓（张数）+${num(d.oiChange).toFixed(0)}%，价格 ${num(d.priceChange) >= 0 ? "+" : ""}${num(d.priceChange).toFixed(1)}%`;
    case "premium_spike":
      return `Bithumb 溢价 ${num(d.premium).toFixed(1)}%${typeof d.earlier === "number" ? `（1 小时前 ${d.earlier.toFixed(1)}%）` : ""}`;
    case "funding_negative":
      return `资金费率 ${(100 * num(d.funding)).toFixed(3)}%，空头每期付费`;
    case "unlock_reminder":
      return `${shanghai.format(num(d.unlockAt))}（北京时间）解锁 ${compact(num(d.amount))} 枚 ${usd(d.usd)}（${coin.wording.unlockNote}），占真实流通约 ${num(d.pctOfFloat).toFixed(1)}%`;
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
