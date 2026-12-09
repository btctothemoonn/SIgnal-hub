"use client";
// Home BTC/ETH tile whose "today" change drops to — exactly at 00:00 SGT while the page stays open.
import { KpiTile, pctTone, signedPct } from "@/components/kpi-tile";
import { changeForSgtDay } from "@/lib/sgt-day";
import { useSgtDayStart } from "./use-sgt-day";

export function HomeTodayTile({ label, value, dayPct, dayStartMs, available }: {
  label: string; value: string; dayPct: number | null | undefined; dayStartMs: number | null | undefined; available: boolean;
}) {
  const sgtDayStart = useSgtDayStart();
  const pct = changeForSgtDay(dayPct, dayStartMs, sgtDayStart);
  return <KpiTile label={label} value={value} hint={available ? `今日 ${signedPct(pct)}` : "行情暂不可用"} hintTone={pctTone(pct)} />;
}
