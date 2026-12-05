"use client";

// Hourly candles of the watched perp with unlock days marked, so price action around each release is visible.
import { useEffect, useRef } from "react";
import {
  CandlestickSeries, ColorType, HistogramSeries, createChart, createSeriesMarkers, type Time, type UTCTimestamp,
} from "lightweight-charts";

function theme() {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  return {
    surface: token("--workspace-surface", "#1d2026"), muted: token("--muted", "#8b929e"),
    up: token("--success", "#4ade80"), down: token("--danger", "#f87171"), warning: token("--warning", "#facc15"),
  };
}

const chartTime = (time: Time) => new Date(Number(time) * 1000).toLocaleString("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

export function WatchCoinChart({ klines, unlockTimes }: {
  klines: [number, number, number, number, number, number][];
  unlockTimes: number[];
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!container.current || !klines.length) return;
    const t = theme();
    const chart = createChart(container.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: t.surface }, textColor: t.muted, fontSize: 11 },
      grid: { vertLines: { color: "rgba(139,146,158,0.06)" }, horzLines: { color: "rgba(139,146,158,0.08)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.24 } },
      timeScale: { timeVisible: true, secondsVisible: false, borderVisible: false, rightOffset: 3 },
      localization: { locale: "zh-CN", timeFormatter: chartTime },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: t.up, downColor: t.down, borderVisible: false, wickUpColor: t.up, wickDownColor: t.down,
    });
    const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "", priceLineVisible: false, lastValueVisible: false });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    candles.setData(klines.map(([open, o, h, l, c]) => ({ time: (open / 1000) as UTCTimestamp, open: o, high: h, low: l, close: c })));
    volume.setData(klines.map(([open, o, , , c, v]) => ({
      time: (open / 1000) as UTCTimestamp, value: v, color: c >= o ? "rgba(74,222,128,0.25)" : "rgba(248,113,113,0.25)",
    })));
    const first = klines[0][0];
    const last = klines.at(-1)![0];
    // Each unlock lands on the candle of its hour.
    createSeriesMarkers(candles, unlockTimes
      .filter(at => at >= first && at <= last + 3_600_000)
      .map(at => ({ time: (Math.floor(at / 3_600_000) * 3600) as UTCTimestamp, position: "aboveBar" as const, color: t.warning, shape: "arrowDown" as const, text: "解锁" })));
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [klines, unlockTimes]);
  return <div ref={container} className="h-[300px] w-full" data-watch-chart />;
}
