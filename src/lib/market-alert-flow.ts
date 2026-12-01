// The raw minute alerts, folded into one row per price wave. An L1 -> L2 -> L3 escalation of the same move
// (minutes apart) is one wave; a move in the other direction starts a new one and marks the symbol as choppy.

export type FlowAlert = {
  id: string; symbol: string; type: string; side: string | null; level: number; stage: string; trigger: string;
  price: number; changePct: number | null; occurredAt: string; createdAt: string;
};

export type AlertWave = {
  id: string;
  symbol: string;
  direction: "up" | "down";
  level: number;
  count: number;
  squeeze: boolean;
  firstAt: number;
  lastAt: number;
  /** Change reported by the strongest alert in the wave. */
  changePct: number | null;
  /** The previous wave of this symbol went the other way and ended within two hours of this one starting. */
  choppy: boolean;
};

export const WAVE_GAP_MS = 60 * 60_000;
const CHOPPY_MS = 2 * 60 * 60_000;

function alertTime(alert: FlowAlert) {
  const created = Date.parse(alert.createdAt);
  return Number.isFinite(created) ? created : Date.parse(alert.occurredAt);
}

export function buildAlertFlow(alerts: readonly FlowAlert[]): AlertWave[] {
  const sorted = alerts.map(alert => ({ alert, at: alertTime(alert) })).filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => a.at - b.at || a.alert.id.localeCompare(b.alert.id));
  const waves: AlertWave[] = [];
  const open = new Map<string, AlertWave>();
  for (const { alert, at } of sorted) {
    const direction = alert.type === "short_squeeze" || alert.side !== "SHORT" ? "up" : "down";
    const previous = open.get(alert.symbol);
    if (previous && previous.direction === direction && at - previous.lastAt <= WAVE_GAP_MS) {
      previous.count++;
      previous.lastAt = at;
      previous.squeeze ||= alert.type === "short_squeeze";
      // Price alerts carry the move size; a squeeze alert only fills it when nothing else did.
      if (alert.level >= previous.level && alert.changePct !== null && (alert.type !== "short_squeeze" || previous.changePct === null)) {
        previous.changePct = alert.changePct;
      }
      previous.level = Math.max(previous.level, alert.level);
      continue;
    }
    const wave: AlertWave = {
      id: alert.id, symbol: alert.symbol, direction, level: alert.level, count: 1,
      squeeze: alert.type === "short_squeeze", firstAt: at, lastAt: at, changePct: alert.changePct,
      choppy: !!previous && previous.direction !== direction && at - previous.lastAt <= CHOPPY_MS,
    };
    open.set(alert.symbol, wave);
    waves.push(wave);
  }
  return waves.sort((a, b) => b.lastAt - a.lastAt || a.symbol.localeCompare(b.symbol));
}
