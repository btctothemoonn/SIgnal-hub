"use client";

import { useEffect, useState } from "react";

interface MonitorSnapshot {
  status: "waiting" | "live" | "error" | "stale";
  updatedAt: string | null;
  lastSuccessAt: string | null;
  error: string | null;
  positions: Array<{
    key: string; symbol: string; side: "LONG" | "SHORT"; openedAt: string;
    markPrice: number; fundingRate: number | null; oiChangePct: number | null; metricsAt: string | null;
    risk?: { liquidationPrice: number | null; liquidationRoomPct: number | null; liquidationProvided: boolean; issues: string[] } | null;
  }>;
  events: Array<{
    id: string; symbol: string | null; side: "LONG" | "SHORT" | null;
    kind: string; title: string; body: string; occurredAt: string; important: boolean;
  }>;
}

function time(value: string | null) {
  return value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "--";
}

function number(value: number | null, scale = 1) {
  return value !== null && Number.isFinite(value)
    ? (value * scale).toLocaleString("en-US", { maximumFractionDigits: 4 }) : "--";
}

export function HoldingMonitorPanel() {
  const [snapshot, setSnapshot] = useState<MonitorSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isVisible = () => document.visibilityState === "visible";
    async function refresh() {
      if (disposed || !isVisible() || controller) return;
      const request = new AbortController();
      controller = request;
      const timeout = setTimeout(() => request.abort(), 15_000);
      try {
        const response = await fetch("/api/holdings/monitor", { cache: "no-store", signal: request.signal });
        if (!response.ok) throw new Error(response.status === 401 ? "登录已失效，请重新登录" : "持仓监控读取失败");
        const data = await response.json();
        if (!data.success || !data.snapshot || !Array.isArray(data.snapshot.positions) || !Array.isArray(data.snapshot.events)) {
          throw new Error("持仓监控数据异常");
        }
        if (!disposed && !request.signal.aborted) {
          setSnapshot(data.snapshot);
          setError(null);
        }
      } catch (cause) {
        if (!disposed && controller === request && isVisible()) {
          setError(request.signal.aborted ? "持仓监控读取超时" : cause instanceof Error ? cause.message : "持仓监控读取失败");
        }
      } finally {
        clearTimeout(timeout);
        if (controller === request) {
          controller = null;
          if (!disposed && isVisible()) timer = setTimeout(refresh, 30_000);
        }
      }
    }
    function onVisibility() {
      clearTimeout(timer);
      if (isVisible()) void refresh();
      else {
        controller?.abort();
        controller = null;
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const status = error ? "error" : snapshot?.status ?? "waiting";
  const labels = { waiting: "等待监控数据", live: "监控中", error: "监控异常", stale: "数据已过期" };
  const events = [...(snapshot?.events ?? [])].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)).slice(0, 30);

  return (
    <section aria-label="持仓监控" className="min-w-0 border-y border-line/70 py-3 text-xs [overflow-wrap:anywhere]">
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">持仓监控</h3>
        <span role="status" className={status === "live" ? "text-success" : status === "error" ? "text-danger" : "text-warning"}>{labels[status]}</span>
      </header>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-muted">
        <span>更新 {time(snapshot?.updatedAt ?? null)}</span>
        <span>最近成功 {time(snapshot?.lastSuccessAt ?? null)}</span>
      </div>
      {error || snapshot?.error ? <p role="alert" className="mt-2 text-danger">{error ?? snapshot?.error}</p> : null}
      {status === "stale" ? <p className="mt-2 text-warning">后台数据未及时更新，以下为上次记录。</p> : null}
      {snapshot?.positions.length ? (
        <ul className="mt-3 divide-y divide-line/70">
          {snapshot.positions.map((position) => (
            <li key={position.key} className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 py-2 sm:grid-cols-4">
              <div className="min-w-0"><strong>{position.symbol}</strong> <span className={position.side === "LONG" ? "text-success" : "text-danger"}>{position.side === "LONG" ? "多" : "空"}</span><div className="mt-1 text-muted">开始监控 {time(position.openedAt)}</div></div>
              <div className="min-w-0"><span className="text-muted">标记价 </span><span className="font-mono">{number(position.markPrice)}</span></div>
              <div className="min-w-0"><span className="text-muted">资金费率 </span><span className="font-mono">{number(position.fundingRate, 100)}{position.fundingRate !== null ? "%" : ""}</span></div>
              <div className="min-w-0"><span className="text-muted">15m OI </span><span className="font-mono">{number(position.oiChangePct)}{position.oiChangePct !== null ? "%" : ""}</span><div className="mt-1 text-muted">指标 {time(position.metricsAt)}</div></div>
              {position.risk ? <div className="col-span-2 min-w-0 sm:col-span-4">
                {position.risk.liquidationPrice !== null && position.risk.liquidationRoomPct !== null
                  ? <span className={position.risk.liquidationRoomPct <= 5 ? "font-semibold text-danger" : "text-muted"}>{position.risk.liquidationRoomPct <= 0 ? "已触及参考强平价，成交待核实" : `距参考强平价 ${position.risk.liquidationRoomPct.toFixed(2)}%`}</span>
                  : position.risk.liquidationProvided ? null : <span className="text-warning">交易所未提供强平价</span>}
                {position.risk.issues.map((issue) => <span key={issue} className="ml-2 font-semibold text-danger">{issue}</span>)}
              </div> : null}
            </li>
          ))}
        </ul>
      ) : <p className="mt-3 text-muted">{status === "live" ? "暂无监控持仓" : "暂无持仓记录"}</p>}
      <h4 className="mt-3 border-t border-line/70 pt-3 font-semibold">最近记录 <span className="font-normal text-muted">{events.length}</span></h4>
      {events.length ? <ol className="mt-1 max-h-72 overflow-y-auto overscroll-contain divide-y divide-line/70">
        {events.map((event) => <li key={event.id} className="min-w-0 py-2">
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <strong className={event.important ? "min-w-0 text-warning" : "min-w-0 text-foreground"}>{event.important ? "重要 · " : ""}{event.title}</strong>
            <time dateTime={event.occurredAt} className="text-muted">{time(event.occurredAt)}</time>
          </div>
          {event.symbol ? <div className="mt-1 text-muted">{event.symbol} {event.side === "LONG" ? "多" : event.side === "SHORT" ? "空" : ""}</div> : null}
          <p className="mt-1 whitespace-pre-wrap leading-5 text-muted">{event.body}</p>
        </li>)}
      </ol> : <p className="mt-2 text-muted">暂无监控事件</p>}
    </section>
  );
}
