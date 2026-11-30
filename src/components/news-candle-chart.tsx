"use client";

import { useEffect, useRef } from "react";
import {
  CandlestickSeries, ColorType, HistogramSeries, createChart, createSeriesMarkers,
  type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import { chartNewsMarkers, formatNewsPrice, newsExecutionSymbol, newsPriceMinMove } from "@/lib/news-terminal-client";
import type { NewsCandle, NewsItem, NewsMarket, TradeFill } from "@/lib/news-terminal-types";

// Canvas charts cannot read CSS variables, so resolve the active theme tokens.
function readChartTheme() {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;
  const manrope = styles.getPropertyValue("--font-manrope").trim();
  return {
    surface: token("--workspace-surface", "#1d2026"),
    muted: token("--muted", "#8b929e"),
    up: token("--success", "#4ade80"),
    down: token("--danger", "#f87171"),
    accent: token("--accent", "#c6f432"),
    fontFamily: `${manrope ? `${manrope}, ` : ""}Arial, sans-serif`,
  };
}

function withAlpha(color: string, alpha: number) {
  const hex = color.replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(hex)) return color;
  const channel = (offset: number) => parseInt(hex.slice(offset, offset + 2), 16);
  return `rgba(${channel(0)},${channel(2)},${channel(4)},${alpha})`;
}

function chartTime(time: Time) {
  return new Date(Number(time) * 1000).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function NewsCandleChart({ market, news, selected, fills = [] }: {
  market: NewsMarket;
  news: NewsItem[];
  selected: NewsItem | null;
  fills?: TradeFill[];
}) {
  const container = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markerRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const fitted = useRef(false);
  const displayedBars = useRef<NewsCandle[]>([]);

  useEffect(() => {
    if (!container.current) return;
    const theme = readChartTheme();
    const chart = createChart(container.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: theme.surface },
        textColor: theme.muted, fontFamily: theme.fontFamily, fontSize: 11,
      },
      grid: { vertLines: { color: "rgba(139,146,158,0.06)" }, horzLines: { color: "rgba(139,146,158,0.08)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: .12, bottom: .24 } },
      timeScale: {
        timeVisible: true, secondsVisible: false, borderVisible: false, rightOffset: 4,
        tickMarkFormatter: (time: Time) => chartTime(time).split(" ").at(-1) || "",
      },
      localization: { locale: "zh-CN", priceFormatter: formatNewsPrice, timeFormatter: chartTime },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: theme.up, downColor: theme.down, borderVisible: false, wickUpColor: theme.up, wickDownColor: theme.down,
    });
    const volume = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" }, priceScaleId: "", priceLineVisible: false, lastValueVisible: false,
    });
    volume.priceScale().applyOptions({ scaleMargins: { top: .84, bottom: 0 } });
    chartRef.current = chart;
    candleRef.current = candles;
    volumeRef.current = volume;
    markerRef.current = createSeriesMarkers(candles, []);
    fitted.current = false;
    const observer = new MutationObserver(() => {
      const next = readChartTheme();
      chart.applyOptions({ layout: {
        background: { type: ColorType.Solid, color: next.surface },
        textColor: next.muted,
      } });
      candles.applyOptions({ upColor: next.up, downColor: next.down, wickUpColor: next.up, wickDownColor: next.down });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect(); chart.remove(); chartRef.current = null;
      candleRef.current = null; volumeRef.current = null; markerRef.current = null;
      displayedBars.current = [];
    };
  }, []);

  useEffect(() => {
    if (!market.candles.length) return;
    const previous = displayedBars.current;
    const bars = market.candles;
    const last = bars.at(-1)!;
    const theme = readChartTheme();
    const volumePoint = (candle: NewsCandle) => ({ time: candle.time as UTCTimestamp, value: candle.volume,
      color: withAlpha(candle.close >= candle.open ? theme.up : theme.down, 0.24) });
    const tailOnly = previous.length > 0 && previous.length <= bars.length && bars.length <= previous.length + 1
      && previous.slice(0, -1).every((candle, index) => candle === bars[index])
      && previous.at(-1)!.time <= last.time;
    if (tailOnly) {
      // The last open candle may be finalized at the same time a new candle arrives.
      for (const candle of bars.slice(previous.length - 1)) {
        candleRef.current?.update({ ...candle, time: candle.time as UTCTimestamp });
        volumeRef.current?.update(volumePoint(candle));
      }
    } else {
      candleRef.current?.setData(bars.map(candle => ({ ...candle, time: candle.time as UTCTimestamp })));
      volumeRef.current?.setData(bars.map(volumePoint));
    }
    displayedBars.current = bars;
    if (!fitted.current) { chartRef.current?.timeScale().fitContent(); fitted.current = true; }
  }, [market.candles]);

  useEffect(() => {
    candleRef.current?.applyOptions({ priceFormat: { type: "custom", minMove: newsPriceMinMove(market.price), formatter: formatNewsPrice } });
  }, [market.price]);

  useEffect(() => {
    const bars = market.candles;
    const step = bars.length > 1 ? bars[bars.length - 1].time - bars[bars.length - 2].time : 60;
    const candleAt = (timestamp: number) => {
      const seconds = timestamp / 1000;
      if (!bars.length || seconds < bars[0].time || seconds >= bars[bars.length - 1].time + step) return null;
      const next = bars.findIndex(candle => candle.time > seconds);
      return bars[(next < 0 ? bars.length : next) - 1] || null;
    };
    const markers: SeriesMarker<UTCTimestamp>[] = chartNewsMarkers(news, market.symbol, bars).map(marker => ({ ...marker, time: marker.time as UTCTimestamp }));
    if (selected?.coins.some(coin => coin.symbol === market.symbol)) {
      const bar = candleAt(selected.publishedAt);
      if (bar) markers.push({ time: bar.time as UTCTimestamp, position: "aboveBar", shape: "circle", color: readChartTheme().accent, text: "选中新闻" });
    }
    const nativeSymbol = newsExecutionSymbol(market.pair || "", market.venue);
    for (const fill of fills) {
      if (fill.venue !== market.venue || fill.symbol !== nativeSymbol) continue;
      const bar = candleAt(fill.createdAt);
      if (bar) markers.push({ time: bar.time as UTCTimestamp, position: fill.side === "buy" ? "belowBar" : "aboveBar", shape: fill.side === "buy" ? "arrowUp" : "arrowDown", color: fill.side === "buy" ? readChartTheme().up : readChartTheme().down, text: `${fill.side === "buy" ? "B" : "S"} ${formatNewsPrice(fill.price)}` });
    }
    markerRef.current?.setMarkers(markers.sort((a, b) => Number(a.time) - Number(b.time)));
  }, [market, news, selected, fills]);

  return <div ref={container} data-news-chart style={{ width: "100%", height: "100%", minHeight: 260 }} aria-label={`${market.symbol} ${market.venue} K线`} />;
}
