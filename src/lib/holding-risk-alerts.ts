// Holding risk alerts (docs/holding-risk.md, PM #108): the per-position state behind the liquidation-distance
// tiers, "cannot be computed" notices and position changes. Pure functions: holding-monitor-store.ts loads the
// rows, applies one scan and writes rows and outbox in the same transaction, so a restart or a locked database
// can neither lose nor repeat an alert. Nothing here places an order or guesses why a position changed.

import { HOLDING_RISK_RULES, formatRiskPrice as price, trailText } from "./holding-risk.ts";
import type { HoldingPushMeta, PushEvent } from "./important-push-types.ts";

type Side = "LONG" | "SHORT";
type EnvLike = Record<string, string | undefined>;

const MINUTE = 60_000;

export const HOLDING_RISK_ALERT_RULES = {
  /** Distance from the mark to the liquidation price, in % of the mark. */
  liquidationTiersPct: [5, 2, 0],
  /** Above this distance the tiers start over. */
  liquidationRearmPct: 6,
  /** Back on the safe side of the trail line by this much, a new crossing is a new event. */
  breachRearmPct: 1,
  /** Consecutive scans before a missing peak or a vanished liquidation price is reported. */
  issueRounds: 2,
  /** A vanished liquidation price is pushed only if the last known one is within this distance of the current mark, in %. */
  liquidationLostPushPct: 30,
  /** Farther away it is only noted on the site, at most once per position in this time. */
  liquidationLostNoteMs: 24 * 60 * MINUTE,
  /** Good scans that close a reported issue. */
  issueClearRounds: 2,
  /** A reduction of at least this share of the last confirmed size is reported. */
  reductionPct: 5,
  /** A position still being reduced is reported after this long even though the size keeps moving. */
  reductionSettleMs: 3 * MINUTE,
  /** The same event class for one position: at most `stormLimit` pushes per window; the rest wait, they are not dropped. */
  stormLimit: 3,
  stormWindowMs: 30 * MINUTE,
} as const;

/** Queue order for holding pushes, lowest first (web-push-store.ts). */
export const HOLDING_PUSH_URGENCY = { touched: 0, breach: 1, liquidation2: 2, gone: 3, health: 3, near: 4, issue: 4, risk: 4, reduced: 5, other: 7 } as const;

/** The master switch. On unless it is explicitly turned off; off restores the behaviour before PM #108. */
export function holdingRiskAlertsEnabled(env: EnvLike = process.env) {
  return !["false", "0", "off", "no"].includes((env.HOLDING_RISK_ALERTS_ENABLED ?? "").trim().toLowerCase());
}

/** What one scan knows about a position's risk. `failed`: the calculation threw. */
export type HoldingRiskReading = {
  failed?: boolean;
  liquidationPrice?: number | null;
  trailPct?: number | null;
  trailPrice?: number | null;
  favorablePrice?: number | null;
  /** False when the peak history could not be read and the line rests on the current price. */
  peakTrusted?: boolean;
};

export type IssueReason = "calc" | "peak" | "liq";
type Issue = { rounds: number; good: number; notified: boolean };
export type LiquidationTier = 0 | 1 | 2 | 3;

export type HoldingRiskRow = {
  key: string; symbol: string; side: Side; epoch: string;
  /** Last scan that saw the position. */
  at: number;
  mark: number;
  liq: number | null; liqRoom: number | null; liqHad: boolean;
  /** Worst tier reported since the tiers last started over. */
  tier: LiquidationTier; tierEpisode: string; tierPushes: number[];
  /** The liquidation price went missing after a tier was reported: judge the position again once it is back. */
  liqLost: boolean;
  /**
   * While the liquidation price is missing: the last one, and the scan that carried it on. Rows of 46326ac have none, and
   * that release passes ours along without updating it, so it counts only if `at` is the row's own last scan.
   */
  liqLast?: { price: number; at: number } | null;
  /** Last time a far-away loss was noted on the site. */
  liqNotedAt?: number | null;
  /** Last successful trail line; `room` is not rounded. */
  trail: { at: number; price: number; pct: number; room: number; peak: number; trusted: boolean } | null;
  /** The price has been back on the safe side since the last crossing. */
  armed: boolean;
  breach: { id: string; rearmed: boolean } | null; breachPushes: number[];
  crossed: { what: "breach" | "touched"; at: number } | null;
  issues: Partial<Record<IssueReason, Issue>>; issuePushes: Partial<Record<IssueReason, number[]>>;
  amount: number;
  /** Largest size since the last reported change. */
  baseline: number;
  reducing: { since: number; rounds: number; last: number } | null; reducePushes: number[];
  gone: { at: number; count: number; amount: number; mark: number; note: string; pending: boolean } | null; gonePushes: number[];
};

export type RiskAlert = {
  group: "liquidation" | "issue" | "change";
  row: HoldingRiskRow;
  urgency: number;
  ttlMs: number;
  meta: HoldingPushMeta;
  title: string;
  body: string;
};

/** How long the push provider may hold a price alert for an offline device. */
const TTL_MS = 10 * MINUTE;
/** Our own queue may hold it longer: it is compared with the latest scan before it leaves. */
export const HOLDING_QUEUE_TTL_MS = 30 * MINUTE;
// A vanished or reduced position stays true, unlike a price: keep it deliverable for an hour.
const CHANGE_TTL_MS = 60 * MINUTE;
const EPS = 1e-9;
const shortId = () => globalThis.crypto.randomUUID().slice(0, 8);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });
export const riskClock = (ms: number) => clock.format(ms);
const quantity = (value: number) => Number(value.toPrecision(8)).toString();
export const positionLabel = (row: { symbol: string; side: Side }) => `${row.symbol} · ${row.side === "LONG" ? "多仓" : "空仓"}`;
const shortLabel = (row: { symbol: string; side: Side }) => `${row.symbol} ${row.side === "LONG" ? "多" : "空"}`;
const crossVerb = (side: Side) => (side === "LONG" ? "跌破" : "升破");

export function roomToPricePct(side: Side, mark: number, target: number) {
  return (side === "LONG" ? 100 * (mark - target) : 100 * (target - mark)) / mark;
}

export function liquidationTier(roomPct: number): LiquidationTier {
  const [near, close, touched] = HOLDING_RISK_ALERT_RULES.liquidationTiersPct;
  return roomPct <= touched + EPS ? 3 : roomPct <= close + EPS ? 2 : roomPct <= near + EPS ? 1 : 0;
}

/** Out of every danger zone: the same distance at which the tiers start over. */
const liquidationCleared = (roomPct: number) => roomPct > HOLDING_RISK_ALERT_RULES.liquidationRearmPct + EPS;

const recent = (times: readonly number[], nowMs: number, windowMs: number) => times.filter(at => nowMs - at < windowMs);
export function stormOpen(times: readonly number[], nowMs: number) {
  return recent(times, nowMs, HOLDING_RISK_ALERT_RULES.stormWindowMs).length < HOLDING_RISK_ALERT_RULES.stormLimit;
}
/** Position changes: the first at once, the next 10 minutes later, then every 30 minutes; what happens in between is merged. */
function changeOpen(times: readonly number[], nowMs: number) {
  const window = recent(times, nowMs, 120 * MINUTE);
  return !window.length || nowMs - Math.max(...window) >= (window.length === 1 ? 10 : 30) * MINUTE;
}

export function newRiskRow(position: { key: string; symbol: string; side: Side; epoch: string; amount: number; markPrice: number }, nowMs: number, before?: HoldingRiskRow): HoldingRiskRow {
  const amount = Math.abs(position.amount);
  return {
    key: position.key, symbol: position.symbol, side: position.side, epoch: position.epoch, at: nowMs, mark: position.markPrice,
    liq: null, liqRoom: null, liqHad: false, tier: 0, tierEpisode: shortId(), tierPushes: [], liqLost: false,
    trail: null, armed: false, breach: null, breachPushes: [], crossed: null, issues: {}, issuePushes: {},
    amount, baseline: amount, reducing: null,
    // A position that is closed and reopened again and again shares one budget.
    reducePushes: before?.reducePushes ?? [], gone: before?.gone?.pending ? before.gone : null, gonePushes: before?.gonePushes ?? [],
  };
}

/** Times ahead of the clock (it was set back) become now, so no window waits for the clock to catch up. */
export function settleRowClock(row: HoldingRiskRow, nowMs: number): HoldingRiskRow {
  const list = (times: number[]) => times.map(at => Math.min(at, nowMs));
  const stamp = <T extends { at: number }>(value: T | null) => value && { ...value, at: Math.min(value.at, nowMs) };
  return {
    ...row, at: Math.min(row.at, nowMs), tierPushes: list(row.tierPushes), breachPushes: list(row.breachPushes),
    reducePushes: list(row.reducePushes), gonePushes: list(row.gonePushes),
    issuePushes: Object.fromEntries(Object.entries(row.issuePushes).map(([reason, times]) => [reason, list(times ?? [])])),
    liqLast: stamp(row.liqLast ?? null), liqNotedAt: row.liqNotedAt ? Math.min(row.liqNotedAt, nowMs) : null,
    trail: stamp(row.trail), crossed: stamp(row.crossed), gone: stamp(row.gone),
    reducing: row.reducing && { ...row.reducing, since: Math.min(row.reducing.since, nowMs) },
  };
}

/** One successful scan of a held position. Mutates `row`; returns what to push, which reported issues ended and what to note on the site only. */
export function advanceRiskRow(row: HoldingRiskRow, input: { amount: number; markPrice: number; reading: HoldingRiskReading }, nowMs: number) {
  const { reading } = input;
  const alerts: RiskAlert[] = [];
  const recovered: IssueReason[] = [];
  const notes: { title: string; body: string }[] = [];
  const lastLiq = row.liq ?? (row.liqLast?.at === row.at ? row.liqLast.price : null);
  row.at = nowMs;
  row.mark = input.markPrice;

  const issue = (reason: IssueReason, bad: boolean, rounds: number, farPct: number | null = null) => {
    const current = row.issues[reason];
    if (!bad) {
      if (!current) return;
      current.good++;
      current.rounds = 0;
      if (current.notified && current.good < HOLDING_RISK_ALERT_RULES.issueClearRounds) return;
      if (current.notified) recovered.push(reason);
      delete row.issues[reason];
      return;
    }
    const next = row.issues[reason] = { rounds: (current?.rounds ?? 0) + 1, good: 0,
      // Reported, back, and now lost far away: should it get close during this gap, that is news again.
      notified: Boolean(current?.notified && !(farPct !== null && current.good > 0)) };
    if (farPct !== null) {
      if (next.notified || next.rounds < rounds || (row.liqNotedAt && nowMs - row.liqNotedAt < HOLDING_RISK_ALERT_RULES.liquidationLostNoteMs)) return;
      row.liqNotedAt = nowMs;
      notes.push({ title: ISSUE_TEXT[reason].title, body: `最后一次参考强平价 ${price(lastLiq!)}，距当前标记价 ${price(row.mark)} 还有 ${farPct.toFixed(2)}%，距离较远，只在站内记录` });
      return;
    }
    const pushes = row.issuePushes[reason] ?? [];
    if (next.notified || next.rounds < rounds || !stormOpen(pushes, nowMs)) return;
    next.notified = true;
    row.issuePushes[reason] = [...recent(pushes, nowMs, HOLDING_RISK_ALERT_RULES.stormWindowMs), nowMs];
    alerts.push(issueAlert(row, reason, nowMs));
  };

  // ---- liquidation distance: independent of the trail line and the peak
  const liquidation = positive(reading.liquidationPrice) ? reading.liquidationPrice : null;
  const lastRoom = liquidation === null && lastLiq !== null ? roomToPricePct(row.side, row.mark, lastLiq) : null;
  // Without a last price (the upgrade fell between the two rounds) the distance is unknown: that counts as close.
  issue("liq", liquidation === null && row.liqHad, HOLDING_RISK_ALERT_RULES.issueRounds,
    lastRoom !== null && lastRoom > HOLDING_RISK_ALERT_RULES.liquidationLostPushPct + EPS ? lastRoom : null);
  row.liqLast = liquidation === null && lastLiq !== null ? { price: lastLiq, at: nowMs } : null;
  row.liq = liquidation;
  row.liqRoom = liquidation === null ? null : roomToPricePct(row.side, row.mark, liquidation);
  if (row.liqRoom === null) row.liqLost = row.tier > 0;
  else {
    row.liqHad = true;
    const tier = liquidationTier(row.liqRoom);
    if (tier === 3 && row.crossed?.what !== "touched") row.crossed = { what: "touched", at: nowMs };
    if (liquidationCleared(row.liqRoom)) {
      if (row.tier > 0) row.tierEpisode = shortId();
      row.tier = 0;
      row.liqLost = false;
    } else {
      // Back after a gap: what was reported before it no longer counts. The same or a better tier is said again within
      // the storm limit; a worse one follows the normal rule below.
      if (row.liqLost) row.tier = Math.min(row.tier, tier) as LiquidationTier;
      const again = row.liqLost && tier > 0 && tier === row.tier;
      if (tier !== 0 && (tier > row.tier || again) && ((tier > 1 && !again) || stormOpen(row.tierPushes, nowMs))) {
        row.tier = tier;
        row.liqLost = false;
        if (tier === 1 || again) row.tierPushes = [...recent(row.tierPushes, nowMs, HOLDING_RISK_ALERT_RULES.stormWindowMs), nowMs];
        alerts.push(liquidationAlert(row, tier, nowMs));
      }
    }
  }

  // ---- trail line: only remembered here, the store turns the observations of holding-risk.ts into events
  issue("calc", Boolean(reading.failed), 1);
  if (!reading.failed) {
    const known = positive(reading.trailPrice) && positive(reading.favorablePrice);
    const trusted = reading.peakTrusted !== false;
    issue("peak", !known || !trusted, HOLDING_RISK_ALERT_RULES.issueRounds);
    if (known) {
      row.trail = { at: nowMs, price: reading.trailPrice!, pct: reading.trailPct ?? 0, room: roomToPricePct(row.side, row.mark, reading.trailPrice!), peak: reading.favorablePrice!, trusted };
      if (row.trail.room >= HOLDING_RISK_ALERT_RULES.breachRearmPct) row.armed = true;
      if (row.trail.room <= 0 && !row.crossed) row.crossed = { what: "breach", at: nowMs };
    }
  }
  if (row.crossed && (row.liqRoom === null || row.liqRoom > 0) && (!row.trail || row.trail.room > 0) && nowMs - row.crossed.at > HOLDING_RISK_ALERT_RULES.stormWindowMs) row.crossed = null;

  // ---- size
  const amount = Math.abs(input.amount);
  const drop = row.baseline > 0 ? 100 * (row.baseline - amount) / row.baseline : 0;
  row.amount = amount;
  if (drop <= 0) row.baseline = amount;
  if (drop < HOLDING_RISK_ALERT_RULES.reductionPct - EPS) row.reducing = null;
  else {
    const settled = row.reducing?.last === amount;
    row.reducing = { since: row.reducing?.since ?? nowMs, rounds: (row.reducing?.rounds ?? 0) + 1, last: amount };
    if (row.reducing.rounds >= 2 && (settled || nowMs - row.reducing.since >= HOLDING_RISK_ALERT_RULES.reductionSettleMs) && changeOpen(row.reducePushes, nowMs)) {
      alerts.push(reducedAlert(row, drop, nowMs));
      row.reducePushes = [...recent(row.reducePushes, nowMs, 120 * MINUTE), nowMs];
      row.baseline = amount;
      row.reducing = null;
    }
  }
  return { alerts, recovered, notes };
}

/** The position is confirmed gone (two successful scans). Mutates `row`; push through `flushGone`. */
export function markGone(row: HoldingRiskRow, nowMs: number) {
  const note = [
    row.crossed && (nowMs - row.crossed.at <= HOLDING_RISK_ALERT_RULES.stormWindowMs || (row.trail?.room ?? 1) <= 0 || (row.liqRoom ?? 1) <= 0)
      ? `消失前 ${riskClock(row.crossed.at)} 曾${row.crossed.what === "touched" ? "触及参考强平价" : `${crossVerb(row.side)}离场线`}` : "",
    row.liqRoom !== null && row.liqRoom > 0 && row.liqRoom <= HOLDING_RISK_ALERT_RULES.liquidationTiersPct[0] ? `最后读到时距参考强平价 ${row.liqRoom.toFixed(2)}%` : "",
  ].filter(Boolean).join("，");
  row.gone = { at: nowMs, count: (row.gone?.pending ? row.gone.count : 0) + 1, amount: row.amount, mark: row.mark, note, pending: true };
  row.reducing = null;
}

/** Push a confirmed disappearance as soon as the budget allows. `held`: the open positions now, by key. */
export function flushGone(row: HoldingRiskRow, held: ReadonlyMap<string, { amount: number }>, nowMs: number): RiskAlert | null {
  const gone = row.gone;
  if (!gone?.pending || !changeOpen(row.gonePushes, nowMs)) return null;
  gone.pending = false;
  row.gonePushes = [...recent(row.gonePushes, nowMs, 120 * MINUTE), nowMs];
  const opposite = held.get(`${row.symbol}:${row.side === "LONG" ? "SHORT" : "LONG"}`);
  const body = [
    `${riskClock(gone.at)}（北京时间）连续两次读取确认已没有这个仓位，原因待核实`,
    gone.count > 1 ? `期间共消失 ${gone.count} 次` : "",
    `最后读到数量 ${quantity(gone.amount)}，标记价 ${price(gone.mark)}`,
    gone.note,
    held.has(row.key) ? "目前又有同向仓位" : "",
    opposite ? `目前有反向${row.side === "LONG" ? "空仓" : "多仓"} ${quantity(Math.abs(opposite.amount))}` : "",
  ].filter(Boolean).join("；") + "。";
  return { group: "change", row, urgency: HOLDING_PUSH_URGENCY.gone, ttlMs: CHANGE_TTL_MS, title: "仓位已消失", body,
    meta: { kind: "gone", at: nowMs, items: [{ key: row.key, epoch: row.epoch }] } };
}

/** Nothing left to remember about a position that no longer exists. */
export const rowFinished = (row: HoldingRiskRow, nowMs: number) => !row.gone?.pending && !recent(row.gonePushes, nowMs, 120 * MINUTE).length;

function reducedAlert(row: HoldingRiskRow, drop: number, nowMs: number): RiskAlert {
  return { group: "change", row, urgency: HOLDING_PUSH_URGENCY.reduced, ttlMs: CHANGE_TTL_MS, title: `仓位已减少 ${drop.toFixed(drop < 10 ? 1 : 0)}%`,
    body: `数量 ${quantity(row.baseline)} → ${quantity(row.amount)}（${riskClock(row.reducing?.since ?? nowMs)} 起，北京时间），原因待核实。`,
    meta: { kind: "reduced", at: nowMs, items: [{ key: row.key, epoch: row.epoch }] } };
}

const ISSUE_TEXT: Record<IssueReason, { title: string; body: string }> = {
  calc: { title: "离场线暂不可用", body: "本轮风险计算失败，接近和越过离场线的提醒暂停；账户仍可读，强平距离照常监控" },
  peak: { title: "离场线暂不可用", body: "没有取到开仓后的完整历史峰值，离场线不可信，可能漏报；账户仍可读，强平距离照常监控" },
  liq: { title: "强平价暂不可用", body: "之前有强平价，连续两轮没有返回（可能是保证金充足，也可能是数据缺失），强平距离提醒暂停" },
};
export const issueLabel = (reason: IssueReason) => ISSUE_TEXT[reason].title;

/** Issues to show on the page: a calculation failure at once, the others from the second scan on. */
export function activeIssues(row: HoldingRiskRow): IssueReason[] {
  return (["calc", "peak", "liq"] as const).filter(reason => {
    const issue = row.issues[reason];
    return Boolean(issue && (issue.notified || issue.rounds >= (reason === "calc" ? 1 : HOLDING_RISK_ALERT_RULES.issueRounds)));
  });
}

/** One line for the monitor state: a lost trail line means the monitor is not healthy, even though it is running. */
export function riskErrorText(rows: Iterable<HoldingRiskRow>) {
  const lost = [...rows].filter(row => activeIssues(row).some(reason => reason !== "liq"));
  return lost.length ? `离场线暂不可用：${lost.slice(0, 3).map(shortLabel).join("、")}${lost.length > 3 ? ` 等 ${lost.length} 个仓位` : ""}` : null;
}

function issueAlert(row: HoldingRiskRow, reason: IssueReason, nowMs: number): RiskAlert {
  const last = reason !== "liq" && row.trail?.trusted && row.trail.at < nowMs ? `；最近一次有效计算在 ${riskClock(row.trail.at)}（北京时间）` : "";
  return { group: "issue", row, urgency: HOLDING_PUSH_URGENCY.issue, ttlMs: HOLDING_QUEUE_TTL_MS, title: ISSUE_TEXT[reason].title, body: `${ISSUE_TEXT[reason].body}${last}。`,
    meta: { kind: "issue", reason, at: nowMs, items: [{ key: row.key, epoch: row.epoch }] } };
}

const TIER_TITLE = { 1: "接近参考强平价", 2: "逼近参考强平价", 3: "已触及参考强平价" } as const;
function liquidationBody(row: HoldingRiskRow) {
  const at = `标记价 ${price(row.mark)}，参考强平价 ${price(row.liq!)}`;
  return row.liqRoom! <= EPS ? `已触及参考强平价，成交待核实。${at}，已越过 ${Math.abs(row.liqRoom!).toFixed(2)}%。`
    : `距参考强平价 ${row.liqRoom!.toFixed(2)}%。${at}，请核对账户。`;
}
function liquidationAlert(row: HoldingRiskRow, tier: 1 | 2 | 3, nowMs: number): RiskAlert {
  return { group: "liquidation", row, urgency: tier === 3 ? HOLDING_PUSH_URGENCY.touched : tier === 2 ? HOLDING_PUSH_URGENCY.liquidation2 : HOLDING_PUSH_URGENCY.near,
    ttlMs: HOLDING_QUEUE_TTL_MS, title: TIER_TITLE[tier], body: liquidationBody(row),
    meta: { kind: "liquidation", at: nowMs, items: [{ key: row.key, epoch: row.epoch, tier, episode: row.tierEpisode, room: row.liqRoom!, line: liquidationLine(row) }] } };
}

const liquidationLine = (row: HoldingRiskRow) => `${shortLabel(row)} ${row.liqRoom! <= EPS ? "已触及，成交待核实" : `${row.liqRoom!.toFixed(2)}%`}（${price(row.mark)} / ${price(row.liq!)}）`;
function join(lines: string[], limit = 290) {
  let text = "";
  for (const [index, line] of lines.entries()) {
    if (text && text.length + line.length > limit) return `${text}；等 ${lines.length} 个（其余 ${lines.length - index} 个见持仓页）`;
    text += (text ? "；" : "") + line;
  }
  return text;
}

/**
 * Several positions in one scan. Notices of one reason and position changes are always merged; liquidation
 * alerts stay separate up to three positions, beyond that one message lists them worst first.
 */
export function mergeAlerts(alerts: readonly RiskAlert[]): RiskAlert[] {
  const groups = new Map<string, RiskAlert[]>();
  for (const alert of alerts) {
    const key = alert.group === "issue" ? `issue:${alert.meta.reason}` : alert.group;
    groups.set(key, [...(groups.get(key) ?? []), alert]);
  }
  return [...groups.values()].flatMap(group => {
    if (group.length <= (group[0].group === "liquidation" ? 3 : 1)) return group;
    const sorted = [...group].sort((a, b) => a.urgency - b.urgency || (a.row.liqRoom ?? 0) - (b.row.liqRoom ?? 0));
    const first = sorted[0];
    const meta = { ...first.meta, items: sorted.flatMap(alert => alert.meta.items) };
    if (first.group === "liquidation") return [{ ...first, meta, title: liquidationBatchTitle(sorted.map(alert => alert.row.liqRoom!)), body: `${join(sorted.map(alert => liquidationLine(alert.row)))}。` }];
    if (first.group === "issue") return [{ ...first, meta, title: `${sorted.length} 个仓位${first.title}`, body: `${join(sorted.map(alert => shortLabel(alert.row)), 150)}。${ISSUE_TEXT[first.meta.reason!].body}。` }];
    return [{ ...first, meta: { ...meta, kind: sorted.some(alert => alert.meta.kind === "gone") ? "gone" as const : "reduced" as const }, title: `${sorted.length} 个仓位有变化`,
      body: `${join(sorted.map(alert => `${shortLabel(alert.row)} ${alert.meta.kind === "gone" ? `已消失${alert.row.gone?.note ? `（${alert.row.gone.note}）` : ""}` : alert.title.replace("仓位", "")}`))}。原因待核实。` }];
  });
}
const liquidationBatchTitle = (rooms: readonly number[]) =>
  `${rooms.length} 个仓位${rooms.some(room => room <= EPS) ? "触及或" : ""}接近参考强平价`;

// ---------------------------------------------------------------------------------------------------------
// Right before sending: say what is true now

export type PushPreparation = { action: "send"; event: PushEvent } | { action: "retry" | "expire"; reason: string };

/** A failed read is retried this long before the alert goes out marked with the time of its data. */
const UNSETTLED_SEND_MS = 2 * MINUTE;

export type HoldingReadState = {
  /** The last read succeeded and is recent. */
  readable: boolean;
  /** Open positions by key; `pending`: not in the latest scan, not yet confirmed gone. */
  positions: ReadonlyMap<string, { epoch: string; pending: boolean }>;
  rows: ReadonlyMap<string, HoldingRiskRow>;
  /** The event is in the outbox, waiting or sent. */
  queued: (id: string) => boolean;
};

export function prepareHoldingAlert(event: PushEvent, state: HoldingReadState, nowMs: number): PushPreparation {
  const meta: HoldingPushMeta = event.holding ?? { kind: "other", at: Date.parse(event.occurredAt), items: [{ key: event.evidence[0], epoch: event.evidence[1] }] };
  const send = (title = event.title, body = event.body, note = ""): PushPreparation => {
    const { holding, urgency, ...payload } = event;
    void holding; void urgency;
    // The provider keeps a price alert for at most ten minutes, however long it may wait in our own queue.
    const expiresAt = new Date(Math.min(Date.parse(event.expiresAt), nowMs + (meta.kind === "gone" || meta.kind === "reduced" ? CHANGE_TTL_MS : TTL_MS))).toISOString();
    return { action: "send", event: { ...payload, title: title.slice(0, 120), body: body.slice(0, 320 - note.length) + note, expiresAt } };
  };
  // Confirmed facts: a failed read does not change them.
  if (meta.kind === "gone") {
    const back = meta.items.length === 1 && state.positions.has(meta.items[0].key) && !event.body.includes("同向仓位");
    return send(event.title, back ? `${event.body}目前又有同向仓位。` : event.body);
  }
  const open = meta.items.filter(item => state.positions.get(item.key)?.epoch === item.epoch);
  // The disappearance has its own alert, which also names the crossing.
  if (!open.length) return { action: "expire", reason: "position_closed" };
  if (meta.kind === "reduced") return send();
  const settled = open.filter(item => !state.positions.get(item.key)!.pending);
  if (!state.readable || !settled.length) {
    const price = meta.kind === "liquidation" || meta.kind === "trail_breach" || meta.kind === "trail_near";
    const lastChance = Date.parse(event.expiresAt) - nowMs < 15_000;
    // Data from the future: the clock was set back, so there is no telling how long it has waited.
    if (!price || !(nowMs - meta.at >= UNSETTLED_SEND_MS || meta.at > nowMs + 1000 || lastChance)) return { action: "retry", reason: "holding_read_unsettled" };
    return send(event.title, event.body, `（最新状态暂时读不到，以上是北京时间 ${riskClock(meta.at)} 的数据）`);
  }
  const entries = open.map(item => {
    const row = state.rows.get(item.key);
    return { item, row: row?.epoch === item.epoch ? row : null, pending: state.positions.get(item.key)!.pending };
  });
  const rows = entries.flatMap(({ row }) => row ? [row] : []);
  // Written by a release without rows, or the switch was turned off since: nothing newer to compare with.
  if (!rows.length || meta.kind === "other") return send();
  if (meta.kind === "issue") {
    const still = rows.filter(row => row.issues[meta.reason!]);
    return still.length ? send() : { action: "expire", reason: "issue_recovered" };
  }
  if (meta.kind === "liquidation") return prepareLiquidation(entries, meta, send);
  return prepareTrail(rows[0], meta, event, send, state.queued);
}

type Send = (title?: string, body?: string, note?: string) => PushPreparation;

type LiquidationEntry = { item: HoldingPushMeta["items"][number]; row: HoldingRiskRow | null; pending: boolean };

function prepareLiquidation(entries: LiquidationEntry[], meta: HoldingPushMeta, send: Send): PushPreparation {
  // A worse tier of the same episode has its own, more urgent alert.
  const current = entries.filter(({ item, row }) => !(row && row.tierEpisode === item.episode && row.tier > (item.tier ?? 0)));
  if (!current.length) return { action: "expire", reason: "superseded" };
  const then = `${riskClock(meta.at)}（北京时间）`;
  const live = ({ row, pending }: LiquidationEntry) => !pending && row !== null && row.liqRoom !== null;
  if (current.length === 1 && live(current[0])) {
    const { item } = current[0], row = current[0].row!, room = row.liqRoom!;
    if (!liquidationCleared(room)) {
      return send(`${positionLabel(row)} · ${TIER_TITLE[Math.max(1, liquidationTier(room)) as 1 | 2 | 3]}`,
        liquidationBody(row) + (item.tier === 3 && room > EPS ? `${then}曾触及，成交待核实。` : ""));
    }
    const before = item.tier === 3 ? "曾触及参考强平价" : `曾距参考强平价 ${(item.room ?? 0).toFixed(2)}%`;
    return send(`${positionLabel(row)} · ${item.tier === 3 ? "曾触及" : "曾接近"}参考强平价，现已收回`,
      `北京时间 ${riskClock(meta.at)} ${before}，${riskClock(row.at)} 已收回到 ${room.toFixed(2)}%。标记价 ${price(row.mark)}，参考强平价 ${price(row.liq!)}${item.tier === 3 ? "，成交待核实" : ""}。`);
  }
  if (meta.items.length === 1) return send(undefined, undefined, `（强平价最新读数缺失，以上是北京时间 ${riskClock(meta.at)} 的数据）`);
  // Several positions. One that is missing from the latest scan, or has no liquidation price now, stays in with its last data.
  const roomOf = ({ item, row }: LiquidationEntry) => row?.liqRoom ?? item.room ?? 0;
  const recovered = current.filter(entry => live(entry) && liquidationCleared(roomOf(entry)));
  const danger = current.filter(entry => !recovered.includes(entry)).sort((a, b) => roomOf(a) - roomOf(b));
  const lines = danger.map(entry => live(entry) ? liquidationLine(entry.row!)
    : entry.row?.liqRoom != null ? `${liquidationLine(entry.row)}，${riskClock(entry.row.at)} 的数据` : `${entry.item.line ?? entry.item.key}，${riskClock(meta.at)} 的数据`);
  const changes = [
    ...danger.filter(entry => entry.item.tier === 3 && roomOf(entry) > EPS).map(({ row }) => `${shortLabel(row!)} 曾触及，成交待核实`),
    ...recovered.map(({ item, row }) => `${shortLabel(row!)} ${item.tier === 3 ? "曾触及，成交待核实，" : ""}已收回到 ${row!.liqRoom!.toFixed(2)}%`),
  ];
  return send(danger.length ? liquidationBatchTitle(danger.map(roomOf))
    : `${recovered.length} 个仓位曾${recovered.some(({ item }) => item.tier === 3) ? "触及或" : ""}接近参考强平价，现已收回`,
  [lines.length ? `${join(lines, changes.length ? 180 : 290)}。` : "", changes.length ? `${then}提醒后：${join(changes, lines.length ? 70 : 240)}。` : ""].join(""));
}

function prepareTrail(row: HoldingRiskRow, meta: HoldingPushMeta, event: PushEvent, send: Send, queued: (id: string) => boolean): PushPreparation {
  const trail = row.trail;
  if (!trail) return send();
  if (trail.at < row.at) return send(event.title, event.body, `（最新离场线算不出来，以上是北京时间 ${riskClock(meta.at)} 的数据）`);
  if (row.mark === meta.mark && trail.price === meta.line) return send();
  const breached = trail.room <= 0;
  // The crossing has its own alert, unless the storm limit is holding that one back.
  const crossedInstead = meta.kind === "trail_near" && breached;
  if (crossedInstead && row.breach && queued(row.breach.id)) return { action: "expire", reason: "superseded" };
  if (meta.kind === "trail_breach" ? breached : trail.room <= HOLDING_RISK_RULES.approachPct) {
    return send(crossedInstead ? `${positionLabel(row)} · ${crossVerb(row.side)}离场线` : event.title, trailText({ side: row.side, breached, markPrice: row.mark, trailPrice: trail.price, trailPct: trail.pct, favorablePrice: trail.peak,
      liquidationFirstPrice: row.liqRoom !== null && row.liqRoom < trail.room ? row.liq : null, peakTrusted: trail.trusted }));
  }
  const what = meta.kind === "trail_breach" ? `${crossVerb(row.side)}离场线` : "接近离场线";
  const close = trail.room <= HOLDING_RISK_RULES.approachPct;
  return send(`${positionLabel(row)} · 曾${what}，${close ? "仍在附近" : "现已收回"}`,
    `北京时间 ${riskClock(meta.at)} 曾${what}${meta.line ? ` ${price(meta.line)}` : ""}，${riskClock(row.at)} ${close ? "回到安全侧但仍很近" : "已收回"}。现价 ${price(row.mark)}，离场线 ${price(trail.price)}，还有 ${trail.room.toFixed(1)}%。`);
}
