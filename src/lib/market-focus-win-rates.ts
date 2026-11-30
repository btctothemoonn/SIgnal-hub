import {
  ALERT_OUTCOME_HORIZONS, alertCategory, alertTriggerGroup, directionalPct,
  type AlertCategory, type AlertOutcomeHorizon, type AlertOutcomeRow,
} from "./market-alert-outcomes.ts";
import type { MarketBoardMarket } from "./market-signals.ts";

type FocusAlertFields = {
  type: string;
  side: string | null;
  level: number;
  trigger: string;
  volumeRatio: number | null;
  metrics?: { strengthPct?: unknown } | null;
};

// Used by both the live cards and their historical scorecard.
export function specialAlertCategory(event: FocusAlertFields): AlertCategory | null {
  const category = alertCategory(event);
  if (!category || event.level >= 2) return category;
  const strength = event.metrics?.strengthPct;
  if (category !== "squeeze" && event.level === 1 && event.trigger.includes("B加速") &&
      typeof strength === "number" && Number.isFinite(strength) && strength >= 5 &&
      event.volumeRatio !== null && event.volumeRatio >= 20) return category;
  return null;
}

export type FocusAlertCandidate = { id: string; symbol: string; occurredAt: string; kind: AlertCategory; triggerGroup?: string };
type HorizonStats = { wins: number; settled: number; medianPct?: number | null };
type FocusWinRateStats = {
  total: number;
  horizons: Record<AlertOutcomeHorizon, HorizonStats>;
};
export type FocusWinRateRow = {
  kind: AlertCategory | "startup" | "weakening";
  triggers?: (FocusWinRateStats & { label: string })[];
} & FocusWinRateStats;

export function focusAlertTrigger(type: string, stage: string, trigger: string) {
  return alertTriggerGroup({ type, stage, trigger });
}

export function emptyFocusWinRateRow(kind: FocusWinRateRow["kind"]): FocusWinRateRow {
  return {
    kind, total: 0,
    horizons: { "1h": { wins: 0, settled: 0 }, "4h": { wins: 0, settled: 0 }, "24h": { wins: 0, settled: 0 } },
  };
}

const returnKeys = { "1h": "ret1hPct", "4h": "ret4hPct", "24h": "ret24hPct" } as const;

export function summarizeFocusAlerts(
  candidates: readonly FocusAlertCandidate[],
  outcomes: readonly AlertOutcomeRow[],
  eligible: ReadonlySet<string>,
  market: MarketBoardMarket,
  nowMs: number,
) {
  const rows = { pump: emptyFocusWinRateRow("pump"), crash: emptyFocusWinRateRow("crash"), squeeze: emptyFocusWinRateRow("squeeze") };
  const byId = new Map(outcomes.map(row => [row.eventId, row]));
  const seen = new Set<string>();
  const triggers = new Map<AlertCategory, Map<string, FocusWinRateRow>>();
  const returns = new Map<HorizonStats, number[]>();
  for (const candidate of candidates) {
    if (!eligible.has(candidate.symbol) || seen.has(candidate.id) || (market === "equities" && candidate.kind === "squeeze")) continue;
    seen.add(candidate.id);
    const group = rows[candidate.kind];
    group.total++;
    const outcome = byId.get(candidate.id);
    const label = candidate.triggerGroup || outcome?.triggerGroup || "其他";
    const attribution = triggers.get(candidate.kind) ?? new Map<string, FocusWinRateRow>();
    triggers.set(candidate.kind, attribution);
    const trigger = attribution.get(label) ?? emptyFocusWinRateRow(candidate.kind);
    attribution.set(label, trigger);
    trigger.total++;
    if (!outcome) continue;
    const at = Date.parse(candidate.occurredAt);
    for (const { key, ms } of ALERT_OUTCOME_HORIZONS) {
      const value = outcome[returnKeys[key]];
      if (at + ms > nowMs || value === null || !Number.isFinite(value)) continue;
      const pct = directionalPct(candidate.kind, value);
      for (const row of [group, trigger]) {
        const horizon = row.horizons[key];
        horizon.settled++;
        if (pct > 0) horizon.wins++;
        const values = returns.get(horizon);
        if (values) values.push(pct);
        else returns.set(horizon, [pct]);
      }
    }
  }
  for (const [horizon, values] of returns) {
    values.sort((left, right) => left - right);
    const mid = Math.floor(values.length / 2);
    horizon.medianPct = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  }
  for (const [kind, attribution] of triggers) {
    rows[kind].triggers = [...attribution].map(([label, { total, horizons }]) => ({ label, total, horizons }))
      .sort((left, right) => right.total - left.total || left.label.localeCompare(right.label));
  }
  return market === "equities" ? [rows.pump, rows.crash] : [rows.pump, rows.crash, rows.squeeze];
}
