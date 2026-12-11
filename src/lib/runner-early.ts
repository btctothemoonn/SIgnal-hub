import type { EnvLike, PushEvent } from "./important-push-types.ts";
import { RUNNER_BACKTEST, RUNNER_RULES } from "./market-runners.ts";
import { LEDGER_RULE_VERSION, type LedgerEntry } from "./signal-ledger.ts";

const HOUR_MS = 3_600_000;
const rule = RUNNER_RULES.early;

export function runnerEarlyPushStatus(env: EnvLike, brakedAt: number | null) {
  if (brakedAt !== null) return "braked";
  return env.RUNNER_EARLY_PUSH_ENABLED?.trim().toLowerCase() === "true" ? "on" : "off";
}

export function runnerEarlyStats(rows: readonly LedgerEntry[]) {
  let closedTrades = 0, openTrades = 0, wins = 0, losses = 0;
  for (const row of rows) {
    const trade = row.outcome?.trade;
    if (!trade) {
      if (row.status === "open") openTrades++;
      continue;
    }
    closedTrades++;
    const net = trade.grossPct - trade.feePct;
    if (net > 0) wins += net;
    else losses -= net;
  }
  return { closedTrades, openTrades, profitFactor: losses > 0 ? wins / losses : null };
}

export function shouldBrakeRunnerEarly(stats: ReturnType<typeof runnerEarlyStats>) {
  return stats.closedTrades >= rule.brakeMinTrades && stats.profitFactor !== null && stats.profitFactor < rule.brakeProfitFactor;
}

function numberDetail(row: LedgerEntry, name: string) {
  const value = row.detail[name];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function metricFields(row: LedgerEntry) {
  return { change1hPct: numberDetail(row, "change1hPct"), volumeMultiple: numberDetail(row, "volumeMultiple"),
    f5: numberDetail(row, "f5"), f7: numberDetail(row, "f7") };
}

export function runnerEarlyPayload(rows: readonly LedgerEntry[], nowMs: number, brakedAt: number | null,
  env: EnvLike, markPrice: (symbol: string) => number | null) {
  return {
    signals: rows.filter(row => row.signalAt >= nowMs - rule.showHours * HOUR_MS && row.signalAt <= nowMs).map(row => {
      const mark = markPrice(row.symbol);
      return { symbol: row.symbol, signalAt: row.signalAt, entryPrice: row.entryPrice, ...metricFields(row),
        currentPct: mark === null ? null : 100 * (mark / row.entryPrice - 1),
        status: row.outcome?.trade ? "closed" as const : row.status === "settled" ? "incomplete" as const : "open" as const };
    }),
    stats: runnerEarlyStats(rows),
    pushStatus: runnerEarlyPushStatus(env, brakedAt),
    backtest: RUNNER_BACKTEST.early,
  };
}

export function runnerEarlyPush(row: LedgerEntry, nowMs: number): PushEvent | null {
  const expiresAt = row.signalAt + rule.pushFreshMs;
  if (nowMs < row.signalAt || nowMs >= expiresAt || row.seenAt >= expiresAt) return null;
  const { change1hPct, volumeMultiple, f5, f7 } = metricFields(row);
  if (change1hPct === null || f5 === null || f7 === null) return null;
  const volume = volumeMultiple === null ? "前 168 小时成交额中位数为 0" : `放量 ${volumeMultiple.toFixed(2)} 倍`;
  const at = new Date(row.signalAt).toISOString();
  return {
    id: row.id, episodeId: row.id, source: "signals", stage: "runner_early", priority: 0,
    title: `${row.symbol} 起涨点（试运行）`,
    body: `1h 涨幅 +${change1hPct.toFixed(2)}%，${volume}，主动买入占比 ${(100 * f5).toFixed(2)}%，距 30 天高点 ${(100 * f7).toFixed(2)}%。回测胜率约 4 成，靠少数大涨盈利，止损 -15%。`,
    target: "/alerts", occurredAt: at, sourcePublishedAt: at, expiresAt: new Date(expiresAt).toISOString(),
    ruleVersion: LEDGER_RULE_VERSION, evidence: [`symbol=${row.symbol}`, `f5=${f5}`, `f7=${f7}`],
  };
}

export function runnerEarlyBrakePush(stats: ReturnType<typeof runnerEarlyStats>, nowMs: number): PushEvent {
  const id = `runner:early:brake:${nowMs}`;
  const at = new Date(nowMs).toISOString();
  return {
    id, episodeId: id, source: "signals", stage: "runner_early_brake", priority: 0,
    title: "起涨点试运行已自动停推",
    body: `实盘 ${stats.closedTrades} 笔，盈亏比 ${stats.profitFactor?.toFixed(2) ?? "—"}`,
    target: "/alerts", occurredAt: at, sourcePublishedAt: at, expiresAt: new Date(nowMs + 24 * HOUR_MS).toISOString(),
    ruleVersion: LEDGER_RULE_VERSION, evidence: [`trades=${stats.closedTrades}`, `profitFactor=${stats.profitFactor}`],
  };
}
