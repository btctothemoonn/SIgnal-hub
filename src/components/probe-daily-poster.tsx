"use client";

import { ArrowLeft, Check, Download, Eye, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { SignalLogo } from "@/components/signal-logo";
import { ProbeExchangeBars, ProbeSankeyFlow } from "@/components/probe-flow-visuals";
import {
  CHAIN_LABELS,
  formatPctSigned,
  formatPriceUsd,
  formatShanghaiDateTime,
  formatShanghaiMonthDay,
  formatShanghaiYear,
  type ProbeMetricTile,
  type UnifiedProbeItem,
} from "@/lib/probe-board-model";

const TONE_HEX: Record<UnifiedProbeItem["tone"], string> = {
  sell: "#ff7376",
  buy: "#c1fa53",
  blue: "#69b7ff",
  neutral: "#9aaaa3",
};

function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 4,
): string[] {
  const chars = Array.from(text);
  const lines: string[] = [];
  let current = "";
  for (const ch of chars) {
    if (ch === "\n") {
      lines.push(current);
      current = "";
      continue;
    }
    const candidate = current + ch;
    if (ctx.measureText(candidate).width > maxWidth && current) {
      lines.push(current);
      current = ch;
      if (lines.length >= maxLines) break;
    } else {
      current = candidate;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  } else if (lines.length === maxLines && current) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, -1)}…`;
  }
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Pure browser-side Canvas 2D PNG generator (2x retina, 510px logical width).
 * Zero server load, no foreignObject taint issues.
 */
function exportDailyPosterPng({
  generatedAtMs,
  metrics,
  items,
  dayVerdict,
}: {
  generatedAtMs: number;
  metrics: readonly ProbeMetricTile[];
  items: readonly UnifiedProbeItem[];
  dayVerdict: string | null;
}): boolean {
  if (typeof document === "undefined") return false;
  const width = 510;
  const pad = 20;
  const innerW = width - pad * 2;
  const fontStack = 'Arial, "PingFang SC", "Noto Sans SC", system-ui, sans-serif';

  // Measure height in a pre-pass canvas.
  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d");
  if (!mctx) return false;

  const preparedItems = items.slice(0, 10).map((item) => {
    mctx.font = `700 15px ${fontStack}`;
    const headingLines = wrapCanvasLines(mctx, item.heading, innerW - 4, 3);
    mctx.font = `400 12.5px ${fontStack}`;
    const summaryText =
      item.structuredFacts.find((f) => f.label !== "来源依据")?.text ?? item.subtitle;
    const summaryLines = wrapCanvasLines(mctx, summaryText, innerW - 4, 3);
    const watchLines = wrapCanvasLines(mctx, `观察：${item.watchPoint}`, innerW - 4, 2);
    const caveat = item.sourceEvidenceNote ?? item.rigorNotes[0] ?? null;
    const caveatLines = caveat ? wrapCanvasLines(mctx, `边界：${caveat}`, innerW - 4, 2) : [];
    const blockHeight =
      36 +
      headingLines.length * 21 +
      6 +
      summaryLines.length * 18 +
      6 +
      watchLines.length * 18 +
      (caveatLines.length ? caveatLines.length * 17 + 4 : 0) +
      20;
    return { item, headingLines, summaryLines, watchLines, caveatLines, blockHeight };
  });

  const derivativesItems = items.filter((item) => Boolean(item.derivativesSummary)).slice(0, 8);
  let verdictLines: string[] = [];
  if (dayVerdict) {
    mctx.font = `400 12.5px ${fontStack}`;
    verdictLines = wrapCanvasLines(mctx, dayVerdict, innerW - 24, 4);
  }

  let totalHeight = 24; // top padding
  totalHeight += 32; // brand row
  totalHeight += 48; // title + MM/DD
  totalHeight += 28; // timestamp row
  totalHeight += 126; // 2x2 metrics box
  if (verdictLines.length) {
    totalHeight += 28 + verdictLines.length * 18 + 16;
  }
  totalHeight += preparedItems.reduce((sum, entry) => sum + entry.blockHeight, 0);
  if (!preparedItems.length) totalHeight += 70;
  if (derivativesItems.length) {
    totalHeight += 44 + derivativesItems.length * 28;
  }
  totalHeight += 86; // footer + bottom padding

  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = Math.ceil(totalHeight) * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.scale(scale, scale);

  // Background
  ctx.fillStyle = "#080e0c";
  ctx.fillRect(0, 0, width, totalHeight);
  const glow = ctx.createRadialGradient(width, 0, 10, width, 0, 260);
  glow.addColorStop(0, "rgba(193, 250, 83, 0.22)");
  glow.addColorStop(1, "rgba(8, 14, 12, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, 260);

  let y = 24;

  // Brand row
  drawRoundedRect(ctx, pad, y, 22, 22, 6);
  ctx.fillStyle = "#c1fa53";
  ctx.fill();
  ctx.fillStyle = "#080e0c";
  ctx.font = `800 13px ${fontStack}`;
  ctx.fillText("S", pad + 6.5, y + 15.5);

  ctx.fillStyle = "#f3f7f3";
  ctx.font = `700 17px ${fontStack}`;
  ctx.fillText("Signal Hub", pad + 30, y + 17);

  ctx.fillStyle = "#9aaaa3";
  ctx.font = `600 11px ${fontStack}`;
  const badgeText = "链上异动日报";
  const badgeW = ctx.measureText(badgeText).width + 14;
  drawRoundedRect(ctx, width - pad - badgeW, y + 1, badgeW, 20, 4);
  ctx.strokeStyle = "#38443f";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillText(badgeText, width - pad - badgeW + 7, y + 15);
  y += 38;

  // Big title + date
  ctx.fillStyle = "#f3f7f3";
  ctx.font = `800 30px ${fontStack}`;
  ctx.fillText("山寨异动", pad, y + 26);

  ctx.fillStyle = "#c1fa53";
  ctx.font = `800 28px ${fontStack}`;
  const mdText = formatShanghaiMonthDay(generatedAtMs);
  ctx.fillText(mdText, width - pad - ctx.measureText(mdText).width, y + 26);
  y += 42;

  // Timestamp row
  ctx.fillStyle = "#9aaaa3";
  ctx.font = `400 11.5px ${fontStack}`;
  ctx.fillText(
    `${formatShanghaiYear(generatedAtMs)} 年 · 截至 ${formatShanghaiDateTime(generatedAtMs)} UTC+8`,
    pad,
    y + 12,
  );
  const rightMeta = "涨跌幅按滚动 24h";
  ctx.fillText(rightMeta, width - pad - ctx.measureText(rightMeta).width, y + 12);
  y += 28;

  // 2x2 Metrics grid
  const boxH = 112;
  drawRoundedRect(ctx, pad, y, innerW, boxH, 12);
  ctx.fillStyle = "#101815";
  ctx.fill();
  ctx.strokeStyle = "#26332d";
  ctx.lineWidth = 1;
  ctx.stroke();

  const colW = innerW / 2;
  ctx.beginPath();
  ctx.moveTo(pad + colW, y + 14);
  ctx.lineTo(pad + colW, y + boxH - 14);
  ctx.moveTo(pad + 14, y + boxH / 2);
  ctx.lineTo(width - pad - 14, y + boxH / 2);
  ctx.strokeStyle = "#223129";
  ctx.stroke();

  metrics.slice(0, 4).forEach((tile, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const tx = pad + col * colW + 14;
    const ty = y + row * (boxH / 2) + 18;
    ctx.fillStyle = "#9aaaa3";
    ctx.font = `500 11px ${fontStack}`;
    ctx.fillText(tile.label, tx, ty);
    ctx.fillStyle =
      tile.tone === "danger"
        ? "#ff7376"
        : tile.tone === "success"
          ? "#c1fa53"
          : tile.tone === "blue"
            ? "#69b7ff"
            : "#f3f7f3";
    ctx.font = `700 18px ${fontStack}`;
    ctx.fillText(tile.value, tx, ty + 23);
  });
  y += boxH + 16;

  // Optional day verdict
  if (verdictLines.length) {
    const vh = 22 + verdictLines.length * 18 + 10;
    drawRoundedRect(ctx, pad, y, innerW, vh, 10);
    ctx.fillStyle = "#141d19";
    ctx.fill();
    ctx.fillStyle = "#fb923c";
    ctx.fillRect(pad, y + 2, 3.5, vh - 4);
    ctx.font = `700 11.5px ${fontStack}`;
    ctx.fillText("今日判断", pad + 12, y + 17);
    ctx.fillStyle = "#dae3de";
    ctx.font = `400 12.5px ${fontStack}`;
    verdictLines.forEach((line, idx) => {
      ctx.fillText(line, pad + 12, y + 36 + idx * 18);
    });
    y += vh + 14;
  }

  // Cases
  if (!preparedItems.length) {
    ctx.fillStyle = "#9aaaa3";
    ctx.font = `500 13px ${fontStack}`;
    ctx.fillText("当前暂无符合条件的链上异动事件。", pad, y + 28);
    y += 56;
  } else {
    for (const entry of preparedItems) {
      const { item, headingLines, summaryLines, watchLines, caveatLines } = entry;
      const toneHex = TONE_HEX[item.tone];

      // Accent bar + symbol + change + tag + amount
      ctx.fillStyle = toneHex;
      ctx.fillRect(pad, y + 4, 4, 18);

      ctx.fillStyle = "#f3f7f3";
      ctx.font = `800 20px ${fontStack}`;
      ctx.fillText(item.symbol, pad + 11, y + 20);
      let cursorX = pad + 11 + ctx.measureText(item.symbol).width + 8;

      if (item.change24hPct !== null) {
        const pct = formatPctSigned(item.change24hPct);
        ctx.fillStyle = item.change24hPct >= 0 ? "#c1fa53" : "#ff7376";
        ctx.font = `700 14px ${fontStack}`;
        ctx.fillText(pct, cursorX, y + 19);
        cursorX += ctx.measureText(pct).width + 8;
      }

      ctx.font = `600 11px ${fontStack}`;
      const tagW = ctx.measureText(item.tag).width + 12;
      drawRoundedRect(ctx, cursorX, y + 4, tagW, 18, 4);
      ctx.fillStyle = "rgba(255,255,255,0.08)";
      ctx.fill();
      ctx.fillStyle = toneHex;
      ctx.fillText(item.tag, cursorX + 6, y + 16.5);

      ctx.fillStyle = "#a7b6ae";
      ctx.font = `600 12px ${fontStack}`;
      const rightLabel = `${CHAIN_LABELS[item.chain]} · ${item.amountDisplay}`;
      ctx.fillText(rightLabel, width - pad - ctx.measureText(rightLabel).width, y + 18);
      y += 34;

      // Heading
      ctx.fillStyle = "#f3f7f3";
      ctx.font = `700 15px ${fontStack}`;
      for (const line of headingLines) {
        ctx.fillText(line, pad, y + 12);
        y += 21;
      }
      y += 4;

      // Summary
      ctx.fillStyle = "#bdc9c2";
      ctx.font = `400 12.5px ${fontStack}`;
      for (const line of summaryLines) {
        ctx.fillText(line, pad, y + 11);
        y += 18;
      }
      y += 4;

      // Watch
      ctx.fillStyle = "#c1fa53";
      ctx.font = `600 12px ${fontStack}`;
      for (const line of watchLines) {
        ctx.fillText(line, pad, y + 11);
        y += 18;
      }

      if (caveatLines.length) {
        y += 2;
        ctx.fillStyle = "#facc15";
        ctx.font = `400 11.5px ${fontStack}`;
        for (const line of caveatLines) {
          ctx.fillText(line, pad, y + 11);
          y += 17;
        }
      }

      y += 12;
      ctx.beginPath();
      ctx.moveTo(pad, y);
      ctx.lineTo(width - pad, y);
      ctx.strokeStyle = "#26332d";
      ctx.lineWidth = 1;
      ctx.stroke();
      y += 14;
    }
  }

  // Derivatives table
  if (derivativesItems.length) {
    ctx.fillStyle = "#f3f7f3";
    ctx.font = `700 15px ${fontStack}`;
    ctx.fillText("合约参考", pad, y + 14);
    y += 28;
    for (const item of derivativesItems) {
      ctx.fillStyle = "#f3f7f3";
      ctx.font = `700 12.5px ${fontStack}`;
      ctx.fillText(item.symbol, pad, y + 12);
      ctx.fillStyle = "#c7d6cd";
      ctx.font = `400 12px ${fontStack}`;
      const info = item.derivativesSummary ?? "—";
      ctx.fillText(info, width - pad - ctx.measureText(info).width, y + 12);
      y += 22;
      ctx.beginPath();
      ctx.moveTo(pad, y);
      ctx.lineTo(width - pad, y);
      ctx.strokeStyle = "#223129";
      ctx.stroke();
      y += 6;
    }
    y += 10;
  }

  // Footer
  ctx.fillStyle = "#9aaea2";
  ctx.font = `400 11px ${fontStack}`;
  ctx.fillText("Signal Hub 链上异动整理 · 纯浏览器本地导出", pad, y + 14);
  ctx.fillText("提币与充值仅反映资金流向，无法确认买卖；待核实与推断项已标注。", pad, y + 32);

  const dataUrl = canvas.toDataURL("image/png");
  const stamp = new Date(generatedAtMs).toISOString().slice(0, 10).replaceAll("-", "");
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = `signal-hub-probe-${stamp}.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  return true;
}

export function ProbeDailyPoster({
  generatedAtMs,
  metrics,
  items,
  dayVerdict,
  onClose,
}: {
  generatedAtMs: number;
  metrics: readonly ProbeMetricTile[];
  items: readonly UnifiedProbeItem[];
  dayVerdict: string | null;
  onClose: () => void;
}) {
  const [includeNoise, setIncludeNoise] = useState(false);
  const [exportStatus, setExportStatus] = useState<"idle" | "done" | "error">("idle");

  const highSignalItems = items.filter((item) => !item.isNoise);
  const noiseCount = items.length - highSignalItems.length;
  const posterItems =
    includeNoise || highSignalItems.length === 0 ? items : highSignalItems;
  const featuredVisualId =
    posterItems.find((item) => item.sankey)?.id ??
    posterItems.find((item) => item.exchangeBars.length > 0)?.id ??
    null;
  const derivativeRows = posterItems.filter((item) => Boolean(item.derivativesSummary));

  const handleExport = () => {
    try {
      const ok = exportDailyPosterPng({
        generatedAtMs,
        metrics,
        items: posterItems,
        dayVerdict,
      });
      setExportStatus(ok ? "done" : "error");
    } catch {
      setExportStatus("error");
    }
  };

  return (
    <div data-probe-daily-poster className="grid min-w-0 gap-4 pb-16 sm:pb-6">
      {/* Top action bar */}
      <div className="mx-auto flex w-full max-w-[510px] flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onClose}
          data-poster-back
          className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-3.5 text-xs font-semibold text-foreground transition-colors hover:border-accent hover:text-accent"
        >
          <ArrowLeft aria-hidden className="size-3.5" />
          返回异动列表
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {noiseCount > 0 ? (
            <button
              type="button"
              onClick={() => setIncludeNoise((v) => !v)}
              className="inline-flex min-h-9 items-center rounded-full border border-line bg-workspace-surface px-3 text-[11.5px] font-medium text-muted hover:text-foreground"
            >
              {includeNoise ? "仅看高信号" : `包含 ${noiseCount} 条归集/待核`}
            </button>
          ) : null}
          <button
            type="button"
            onClick={handleExport}
            data-poster-export
            className="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-brand px-3.5 text-xs font-bold text-brand-contrast transition-opacity hover:opacity-90"
          >
            {exportStatus === "done" ? (
              <>
                <Check aria-hidden className="size-3.5" />
                已导出 PNG
              </>
            ) : (
              <>
                <Download aria-hidden className="size-3.5" />
                导出 PNG 长图
              </>
            )}
          </button>
        </div>
      </div>

      {exportStatus === "error" ? (
        <p className="mx-auto w-full max-w-[510px] text-center text-xs text-warning">
          当前浏览器不支持画布导出，可直接截屏保存下方长图。
        </p>
      ) : null}

      {/* 510px high-contrast dark poster card */}
      <article
        aria-label="今日链上异动日报长图"
        className="mx-auto w-full max-w-[510px] overflow-hidden rounded-2xl border border-[#26332d] bg-[#080e0c] text-[#f3f7f3] shadow-xl"
        style={{
          backgroundImage:
            "radial-gradient(ellipse 65% 210px at 100% 0, rgba(35, 53, 21, 0.95), transparent)",
        }}
      >
        <div className="p-4 sm:p-5">
          {/* Poster header */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <SignalLogo className="size-6" />
              <span className="text-base font-extrabold tracking-tight text-[#f3f7f3]">
                Signal<span className="text-[#c1fa53]">Hub</span>
              </span>
            </div>
            <span className="rounded border border-[#38443f] px-2 py-0.5 text-[11px] font-semibold text-[#b3bfb8]">
              链上异动日报
            </span>
          </div>

          <div className="mt-4 flex items-baseline justify-between gap-3">
            <h2 className="text-3xl font-extrabold tracking-tight text-[#f3f7f3]">山寨异动</h2>
            <strong className="font-mono text-2xl font-extrabold tracking-tight text-[#c1fa53]">
              {formatShanghaiMonthDay(generatedAtMs)}
            </strong>
          </div>

          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[#9aaaa3]">
            <span>
              {formatShanghaiYear(generatedAtMs)} 年 · 截至 {formatShanghaiDateTime(generatedAtMs)} UTC+8
            </span>
            <span>涨跌幅口径：滚动 24h</span>
          </div>

          {/* 2x2 metrics grid */}
          <div className="mt-4 grid grid-cols-2 gap-3 rounded-xl border border-[#26332d] bg-[#101815] p-3.5">
            {metrics.slice(0, 4).map((tile, index) => (
              <div
                key={tile.id}
                className={`min-w-0 ${index % 2 === 1 ? "border-l border-[#26332d] pl-3" : ""}`}
              >
                <div className="truncate text-[11px] text-[#9aaaa3]">{tile.label}</div>
                <div className="mt-0.5 flex flex-wrap items-baseline gap-1.5">
                  <span
                    className={`font-mono text-lg font-extrabold tabular-nums ${
                      tile.tone === "danger"
                        ? "text-[#ff7376]"
                        : tile.tone === "success"
                          ? "text-[#c1fa53]"
                          : tile.tone === "blue"
                            ? "text-[#69b7ff]"
                            : "text-[#f3f7f3]"
                    }`}
                  >
                    {tile.value}
                  </span>
                  {tile.badge ? (
                    <span className="text-[11px] font-semibold text-[#b3bfb8]">{tile.badge}</span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          {/* Optional day verdict */}
          {dayVerdict ? (
            <div className="mt-4 rounded-xl border border-[#26332d] border-l-4 border-l-orange-400 bg-[#101815] px-3.5 py-2.5">
              <div className="text-[11px] font-bold text-orange-400">今日判断</div>
              <p className="mt-1 text-xs leading-relaxed text-[#dae3de]">{dayVerdict}</p>
            </div>
          ) : null}

          {/* Poster cases */}
          <div className="mt-2 divide-y divide-[#26332d]">
            {posterItems.length > 0 ? (
              posterItems.map((item) => {
                const toneHex = TONE_HEX[item.tone];
                const showSankey = item.id === featuredVisualId && item.sankey;
                const showBars = item.id === featuredVisualId && item.exchangeBars.length > 0;
                const primaryNote =
                  item.structuredFacts.find((f) => f.label !== "来源依据")?.text ?? item.subtitle;
                const evidenceWarning =
                  item.sourceConfidence !== "confirmed_exchange"
                    ? item.sourceEvidenceNote
                    : item.rigorNotes.find((n) => n.includes("推断") || n.includes("待核实")) ?? null;

                return (
                  <section key={item.id} className="py-4" data-poster-item={item.id}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        aria-hidden
                        className="h-4 w-1 shrink-0 rounded-xs"
                        style={{ backgroundColor: toneHex }}
                      />
                      <b className="text-xl font-extrabold tracking-tight text-[#f3f7f3]">
                        {item.symbol}
                      </b>
                      {item.change24hPct !== null ? (
                        <strong
                          className={`font-mono text-sm font-bold ${
                            item.change24hPct >= 0 ? "text-[#c1fa53]" : "text-[#ff7376]"
                          }`}
                        >
                          {formatPctSigned(item.change24hPct)}
                        </strong>
                      ) : null}
                      <span
                        className="rounded px-1.5 py-0.5 text-[11px] font-semibold"
                        style={{
                          color: toneHex,
                          backgroundColor: `${toneHex}22`,
                        }}
                      >
                        {item.tag}
                      </span>
                      <span className="ml-auto font-mono text-xs text-[#a7b6ae]">
                        {item.priceUsd !== null ? formatPriceUsd(item.priceUsd) : `${CHAIN_LABELS[item.chain]} · ${item.amountDisplay}`}
                      </span>
                    </div>

                    <h3 className="mt-2 text-[15px] font-bold leading-snug text-[#f3f7f3]">
                      {item.heading}
                    </h3>

                    {showSankey && item.sankey ? (
                      <div className="mt-2.5">
                        <ProbeSankeyFlow data={item.sankey} posterMode forceNarrow />
                      </div>
                    ) : null}

                    {showBars ? (
                      <div className="mt-2.5">
                        <ProbeExchangeBars
                          symbol={item.symbol}
                          chain={item.chain}
                          slices={item.exchangeBars}
                          totalTokens={item.amountTokens}
                          inferredSigner={item.onchainEvent?.facts.signerSource !== "event_block"}
                          posterMode
                        />
                      </div>
                    ) : null}

                    <p className="mt-1.5 text-[13px] leading-relaxed text-[#bdc9c2]">{primaryNote}</p>

                    {evidenceWarning ? (
                      <p className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[#facc15]">
                        <ShieldAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                        <span>{evidenceWarning}</span>
                      </p>
                    ) : null}

                    <div className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed">
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-[#c1fa53]">
                        <Eye aria-hidden className="size-3.5" />
                        观察
                      </span>
                      <span className="text-[#dae3de]">{item.watchPoint}</span>
                    </div>
                  </section>
                );
              })
            ) : (
              <p className="py-10 text-center text-xs text-[#9aaaa3]">
                当前暂无可展示的链上异动事件
              </p>
            )}
          </div>

          {/* Bottom derivatives summary table */}
          {derivativeRows.length > 0 ? (
            <div className="mt-3 border-t border-[#26332d] pt-4">
              <h3 className="mb-2 text-sm font-bold text-[#f3f7f3]">合约参考</h3>
              <table className="w-full border-collapse text-left text-xs">
                <tbody className="divide-y divide-[#223129]">
                  {derivativeRows.map((item) => (
                    <tr key={item.id}>
                      <th className="py-1.5 pr-3 font-bold text-[#f3f7f3]">{item.symbol}</th>
                      <td className="py-1.5 text-right font-mono text-[11.5px] text-[#c7d6cd]">
                        {item.derivativesSummary}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <footer className="mt-5 border-t border-[#26332d] pt-3 text-[11px] leading-relaxed text-[#9aaea2]">
            <p>Signal Hub 链上异动整理 · 纯浏览器端渲染与导出 PNG（不增服务端负载）</p>
            <p>
              提币与充值仅反映资金流向，无法确认买卖或持仓成本；来源待核实、跨链推断与按当前状态推断的签名人均已标注；不含
              Sui 等非 EVM 链。
            </p>
          </footer>
        </div>
      </article>

      {/* Bottom return button */}
      <div className="mx-auto flex w-full max-w-[510px] justify-center">
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-line bg-workspace-surface px-4 text-xs font-semibold text-foreground hover:border-accent hover:text-accent"
        >
          <ArrowLeft aria-hidden className="size-3.5" />
          返回异动列表
        </button>
      </div>
    </div>
  );
}
