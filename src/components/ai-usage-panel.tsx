"use client";

import { useEffect, useState } from "react";
import type { AiUsageSummary } from "../lib/ai-usage";

const numbers = new Intl.NumberFormat("zh-CN");

function usageLine(row: AiUsageSummary["totals"]) {
  const format = (value: number | null) => value == null ? "未记录" : numbers.format(value);
  const latency = row.avgDurationMs == null ? "未记录" : `${format(row.avgDurationMs)} ms`;
  return `${row.calls} 成功 / ${row.errors} 失败 · Token ${format(row.totalTokens)}（输入 ${format(row.inputTokens)} / 输出 ${format(row.outputTokens)}）· 平均耗时 ${latency}`;
}

export function AiUsagePanel() {
  const [summary, setSummary] = useState<AiUsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof fetch !== "function") return;
    let cancelled = false;
    void fetch("/api/ai-usage", { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json() as AiUsageSummary;
      if (!cancelled) setSummary(body);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : "无法读取");
    });
    return () => { cancelled = true; };
  }, []);

  return (
    <section className="rounded-xl border border-workspace-line-strong bg-workspace-surface p-4 sm:p-5" aria-label="AI 调用">
      <h2 className="text-base font-semibold text-foreground">AI 调用（近 7 日）</h2>
      {error ? <p className="mt-3 text-sm text-warning">{error}</p> : null}
      {summary ? (
        <div className="mt-4 space-y-2 text-sm text-foreground">
          <p>{usageLine(summary.totals)}</p>
          <p className="text-xs text-muted">Token 仅计已上报用量，共 {summary.totals.tokenSamples} / {summary.totals.calls + summary.totals.errors} 次尝试有总量记录。</p>
          <ul className="space-y-1 text-xs text-muted">
            {summary.byProvider.length ? summary.byProvider.map((row) => (
              <li key={`${row.providerId}:${row.model}`}>{row.providerId} · {row.model} · {usageLine(row)}</li>
            )) : <li>这 7 天还没有记录。</li>}
          </ul>
          <ul className="space-y-1 text-xs text-muted">
            {summary.byDay.map((row) => <li key={row.day}>{row.day} · {usageLine(row)}</li>)}
          </ul>
        </div>
      ) : error ? null : <p className="mt-3 text-sm text-muted">读取中…</p>}
    </section>
  );
}
