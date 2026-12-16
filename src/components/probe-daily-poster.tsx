"use client";

import { ArrowLeft, Check, Download, Eye, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { SignalLogo } from "@/components/signal-logo";
import {
  computeBranchThicknesses,
  ProbeExchangeBars,
  ProbeSankeyFlow,
} from "@/components/probe-flow-visuals";
import {
  CHAIN_LABELS,
  computeSankeyBranches,
  formatPctSigned,
  formatPriceUsd,
  formatShanghaiDateTime,
  formatShanghaiMonthDay,
  formatShanghaiYear,
  formatTokensZh,
  shortHex,
  type ProbeMetricTile,
  type ProbeSankeyBranch,
  type UnifiedProbeItem,
} from "@/lib/probe-board-model";

const TONE_HEX: Record<UnifiedProbeItem["tone"], string> = {
  sell: "#ff7376",
  buy: "#c1fa53",
  blue: "#69b7ff",
  neutral: "#9aaaa3",
};

const BRANCH_HEX: Record<ProbeSankeyBranch["tone"], string> = {
  blue: "#66baff",
  danger: "#ff7376",
  warning: "#facc15",
  accent: "#c1fa53",
};

/** Safe per-page logical height so 2x retina Canvas stays well under Chromium's 16,384px limit. */
export const MAX_POSTER_LOGICAL_HEIGHT = 4800;

export type DailyPosterExportResult = {
  ok: boolean;
  exportedPages: number;
  totalPages: number;
  exportedItems: number;
  totalItems: number;
  exportedDerivatives: number;
  totalDerivatives: number;
  hasMainChart: boolean;
  failedPages: number[];
  message: string;
};

type CanvasLike = {
  width: number;
  height: number;
  getContext: (type: "2d") => CanvasRenderingContext2D | null;
  toDataURL: (type?: string) => string;
};

export type DailyPosterExportOptions = {
  maxPageHeight?: number;
  createCanvas?: () => CanvasLike;
  onDownload?: (filename: string, dataUrl: string) => boolean;
};

type PreparedPosterItem = {
  item: UnifiedProbeItem;
  headingLines: string[];
  summaryLines: string[];
  watchLines: string[];
  caveatLines: string[];
  chartKind: "sankey" | "sankey-breakdown" | "bars" | null;
  chartHeight: number;
  blockHeight: number;
};

type PosterPagePlan = {
  pageIndex: number;
  isFirst: boolean;
  isLast: boolean;
  items: PreparedPosterItem[];
  derivatives: UnifiedProbeItem[];
  height: number;
};

function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 8,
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
    const width = ctx.measureText(candidate).width;
    if (width > maxWidth && current) {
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

function resolveFeaturedVisualId(items: readonly UnifiedProbeItem[]): string | null {
  return (
    items.find((item) => item.sankey)?.id ??
    items.find((item) => item.exchangeBars.length > 0)?.id ??
    null
  );
}

function estimateMainChart(item: UnifiedProbeItem): {
  chartKind: PreparedPosterItem["chartKind"];
  chartHeight: number;
} {
  if (item.sankey) {
    const layout = computeSankeyBranches(item.sankey);
    if (layout.canRenderSankey) {
      const svgH = layout.branches.length >= 3 ? 210 : 178;
      return { chartKind: "sankey", chartHeight: 38 + svgH + 42 };
    }
    const cardRows = Math.ceil((2 + (item.sankey.toExchange > 0 ? 1 : 0) + (item.sankey.otherOut > 0 ? 1 : 0)) / 2);
    return { chartKind: "sankey-breakdown", chartHeight: 42 + cardRows * 72 + 40 };
  }
  if (item.exchangeBars.length > 0) {
    return { chartKind: "bars", chartHeight: 44 + item.exchangeBars.length * 28 + 44 };
  }
  return { chartKind: null, chartHeight: 0 };
}

function drawCanvasMainChart(
  ctx: CanvasRenderingContext2D,
  item: UnifiedProbeItem,
  chartKind: NonNullable<PreparedPosterItem["chartKind"]>,
  x: number,
  y: number,
  w: number,
  h: number,
  fontStack: string,
) {
  drawRoundedRect(ctx, x, y, w, h, 10);
  ctx.fillStyle = "#0a120f";
  ctx.fill();
  ctx.strokeStyle = "#23362c";
  ctx.lineWidth = 1;
  ctx.stroke();

  const innerX = x + 14;
  const innerW = w - 28;
  let cy = y + 20;

  if (chartKind === "sankey" && item.sankey) {
    const data = item.sankey;
    const layout = computeSankeyBranches(data);
    ctx.fillStyle = "#f3f7f3";
    ctx.font = `700 12px ${fontStack}`;
    ctx.fillText("资金分流", innerX, cy);
    const meta = `${CHAIN_LABELS[data.chain]} · ${data.symbol}`;
    ctx.fillStyle = "#9aaaa3";
    ctx.font = `400 11px ${fontStack}`;
    ctx.fillText(meta, x + w - 14 - ctx.measureText(meta).width, cy);
    cy += 14;

    const svgH = layout.branches.length >= 3 ? 196 : 168;
    const xStart = innerX + 6;
    const xMid = innerX + Math.round(innerW * 0.42);
    const xEnd = innerX + innerW - 6;
    const yCenter = cy + Math.round(svgH * 0.5);
    const trunk = 36;
    const thicknesses = computeBranchThicknesses(layout.branches, trunk);
    const ys =
      layout.branches.length === 1
        ? [yCenter]
        : layout.branches.length === 2
          ? [cy + 50, cy + svgH - 52]
          : layout.branches.length === 3
            ? [cy + 42, cy + Math.round(svgH / 2), cy + svgH - 42]
            : [cy + 34, cy + 78, cy + 122, cy + svgH - 34];

    // Stage 1 trunk curve
    ctx.save();
    ctx.strokeStyle = "rgba(128, 228, 192, 0.35)";
    ctx.lineWidth = trunk;
    ctx.beginPath();
    ctx.moveTo(xStart, yCenter);
    ctx.lineTo(xMid, yCenter);
    ctx.stroke();
    ctx.strokeStyle = "#80e4c0";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(xStart, yCenter - trunk / 2 - 4);
    ctx.lineTo(xStart, yCenter + trunk / 2 + 4);
    ctx.stroke();
    ctx.strokeStyle = "#defef1";
    ctx.beginPath();
    ctx.moveTo(xMid, yCenter - trunk / 2 - 4);
    ctx.lineTo(xMid, yCenter + trunk / 2 + 4);
    ctx.stroke();

    // Stage 2 true positive branches
    let cursorY = yCenter - trunk / 2;
    layout.branches.forEach((branch, idx) => {
      const thick = thicknesses[idx];
      const yMid = cursorY + thick / 2;
      cursorY += thick;
      const yTarget = ys[idx] ?? yCenter;
      const midX = (xMid + xEnd) / 2;
      const color = BRANCH_HEX[branch.tone];

      ctx.strokeStyle = `${color}44`;
      ctx.lineWidth = thick;
      ctx.beginPath();
      ctx.moveTo(xMid, yMid);
      ctx.bezierCurveTo(midX, yMid, midX, yTarget, xEnd, yTarget);
      ctx.stroke();

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(xMid, yMid);
      ctx.bezierCurveTo(midX, yMid, midX, yTarget, xEnd, yTarget);
      ctx.stroke();

      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(xEnd, yTarget - thick / 2 - 3);
      ctx.lineTo(xEnd, yTarget + thick / 2 + 3);
      ctx.stroke();

      const labelY = idx === 0 && layout.branches.length >= 2
        ? Math.max(cy + 14, yTarget - thick / 2 - 18)
        : idx === layout.branches.length - 1 && layout.branches.length >= 2
          ? Math.min(cy + svgH - 18, yTarget + thick / 2 + 18)
          : yTarget - 2;
      ctx.fillStyle = color;
      ctx.font = `700 11.5px ${fontStack}`;
      ctx.fillText(branch.label, xEnd - ctx.measureText(branch.label).width, labelY);
      ctx.fillStyle = "#b2c0b9";
      ctx.font = `400 10px ${fontStack}`;
      ctx.fillText(branch.sub, xEnd - ctx.measureText(branch.sub).width, labelY + 13);
    });
    ctx.restore();

    const sourceShort = data.sourceAddress ? shortHex(data.sourceAddress) : "源地址";
    const leftTitle =
      data.sourceConfidence === "confirmed_exchange" && data.exchange
        ? data.exchange
        : data.sourceConfidence === "cross_chain_inferred" && data.exchange
          ? `疑似 ${data.exchange}`
          : data.exchange
            ? `${data.exchange}（待核）`
            : sourceShort;
    const leftSub = formatTokensZh(data.originAmount ?? data.distributed);

    ctx.fillStyle = "#f3f7f3";
    ctx.font = `700 12px ${fontStack}`;
    ctx.fillText(leftTitle, xStart - 2, yCenter - trunk / 2 - 12);
    ctx.font = `700 11px ${fontStack}`;
    ctx.fillText(leftSub, xStart - 2, yCenter + trunk / 2 + 18);

    ctx.fillStyle = "#f3f7f3";
    ctx.font = `700 11.5px ${fontStack}`;
    ctx.fillText(sourceShort, xMid - ctx.measureText(sourceShort).width / 2, yCenter - trunk / 2 - 12);
    ctx.fillStyle = "#b2c0b9";
    ctx.font = `400 10px ${fontStack}`;
    const midSub = data.sourceConfidence === "confirmed_exchange" ? "提币源地址" : "分发源地址";
    ctx.fillText(midSub, xMid - ctx.measureText(midSub).width / 2, yCenter + trunk / 2 + 18);

    // Note
    ctx.fillStyle = "#9aaaa3";
    ctx.font = `400 10.5px ${fontStack}`;
    const noteLines = wrapCanvasLines(ctx, data.note, innerW, 2);
    noteLines.forEach((line, idx) => {
      ctx.fillText(line, innerX, cy + svgH + 14 + idx * 14);
    });
    return;
  }

  if (chartKind === "sankey-breakdown" && item.sankey) {
    const data = item.sankey;
    ctx.fillStyle = "#f3f7f3";
    ctx.font = `700 12px ${fontStack}`;
    ctx.fillText("资金分流（金额明细）", innerX, cy);
    cy += 14;
    const cells = [
      { label: "已向子钱包分发", value: formatTokensZh(data.distributed), sub: `${data.recipients} 个地址`, color: "#66baff" },
      ...(data.toExchange > 0 ? [{ label: "源地址另转交易所", value: formatTokensZh(data.toExchange), sub: "非分发支出", color: "#ff7376" }] : []),
      ...(data.otherOut > 0 ? [{ label: "源地址其他转出", value: formatTokensZh(data.otherOut), sub: "非分发支出", color: "#facc15" }] : []),
      {
        label: "源地址剩余",
        value: data.remaining !== null ? formatTokensZh(data.remaining) : "未知",
        sub: data.sourceConfidence === "unknown" ? "来源待核实" : "按已知流水推算",
        color: "#c1fa53",
      },
    ];
    const cellW = (innerW - 10) / 2;
    cells.forEach((cell, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const cx = innerX + col * (cellW + 10);
      const ry = cy + row * 68;
      drawRoundedRect(ctx, cx, ry, cellW, 60, 6);
      ctx.fillStyle = "#101c18";
      ctx.fill();
      ctx.fillStyle = cell.color;
      ctx.fillRect(cx, ry, cellW, 2);
      ctx.fillStyle = "#9aaaa3";
      ctx.font = `400 10.5px ${fontStack}`;
      ctx.fillText(cell.label, cx + 8, ry + 17);
      ctx.fillStyle = cell.color;
      ctx.font = `700 14px ${fontStack}`;
      ctx.fillText(cell.value, cx + 8, ry + 37);
      ctx.fillStyle = "#9aaaa3";
      ctx.font = `400 10px ${fontStack}`;
      ctx.fillText(cell.sub, cx + 8, ry + 52);
    });
    const noteY = cy + Math.ceil(cells.length / 2) * 68 + 12;
    ctx.fillStyle = "#9aaaa3";
    ctx.font = `400 10.5px ${fontStack}`;
    wrapCanvasLines(ctx, data.note, innerW, 2).forEach((line, idx) => {
      ctx.fillText(line, innerX, noteY + idx * 14);
    });
    return;
  }

  if (chartKind === "bars") {
    const title =
      item.sourceConfidence === "confirmed_exchange"
        ? "各所提币分布"
        : item.sourceConfidence === "cross_chain_inferred"
          ? "各来源分布（含跨链推断）"
          : "各标记来源分布（待核实）";
    ctx.fillStyle = "#f3f7f3";
    ctx.font = `700 12px ${fontStack}`;
    ctx.fillText(title, innerX, cy);
    const meta = `${CHAIN_LABELS[item.chain]} · ${item.symbol}`;
    ctx.fillStyle = "#9aaaa3";
    ctx.font = `400 11px ${fontStack}`;
    ctx.fillText(meta, x + w - 14 - ctx.measureText(meta).width, cy);
    cy += 18;

    const maxAmount = Math.max(1, ...item.exchangeBars.map((s) => s.amountTokens));
    const labelW = 108;
    const valueW = 92;
    const barW = Math.max(60, innerW - labelW - valueW - 12);

    for (const slice of item.exchangeBars) {
      ctx.fillStyle = "#f3f7f3";
      ctx.font = `600 11.5px ${fontStack}`;
      ctx.fillText(slice.exchange, innerX, cy + 10);

      const bx = innerX + labelW;
      drawRoundedRect(ctx, bx, cy + 2, barW, 9, 4);
      ctx.fillStyle = "#21372b";
      ctx.fill();

      const fillW = Math.max(6, (slice.amountTokens / maxAmount) * barW);
      drawRoundedRect(ctx, bx, cy + 2, fillW, 9, 4);
      ctx.fillStyle = "#c1fa53";
      ctx.fill();

      const valText = `${slice.amountText}${slice.transfers !== null ? ` · ${slice.transfers}笔` : ""}`;
      ctx.fillStyle = "#f3f7f3";
      ctx.font = `700 11px ${fontStack}`;
      ctx.fillText(valText, x + w - 14 - ctx.measureText(valText).width, cy + 10);
      cy += 26;
    }

    ctx.fillStyle = "#9aaaa3";
    ctx.font = `400 10.5px ${fontStack}`;
    const barNote =
      item.sourceConfidence === "confirmed_exchange"
        ? "各所提币合计仅反映资金流出，无法确认买入成本。"
        : "来源未附带本链核验等级或含跨链推断，入账量无法确认买卖成本。";
    wrapCanvasLines(ctx, barNote, innerW, 2).forEach((line, idx) => {
      ctx.fillText(line, innerX, cy + 10 + idx * 14);
    });
  }
}

/**
 * Pure browser-side Canvas 2D PNG generator (2x retina, 510px logical width).
 * Covers 100% of preview items, 100% of derivatives rows, the featured main chart
 * (Sankey or exchange bars), and every evidence caveat; automatically splits into
 * numbered multi-page PNGs when content exceeds safe Canvas height.
 */
export function exportDailyPosterPng(
  input: {
    generatedAtMs: number;
    metrics: readonly ProbeMetricTile[];
    items: readonly UnifiedProbeItem[];
    dayVerdict: string | null;
  },
  options: DailyPosterExportOptions = {},
): DailyPosterExportResult {
  const { generatedAtMs, metrics, items, dayVerdict } = input;
  const maxPageHeight = options.maxPageHeight ?? MAX_POSTER_LOGICAL_HEIGHT;
  const createCanvas: () => CanvasLike | null =
    options.createCanvas ??
    (() => (typeof document === "undefined" ? null : document.createElement("canvas")));

  const width = 510;
  const pad = 20;
  const innerW = width - pad * 2;
  const fontStack = 'Arial, "PingFang SC", "Noto Sans SC", system-ui, sans-serif';

  const measureCanvas = createCanvas();
  const mctx = measureCanvas?.getContext("2d") ?? null;
  const derivativesItems = items.filter((item) => Boolean(item.derivativesSummary));
  const featuredVisualId = resolveFeaturedVisualId(items);

  if (!mctx) {
    return {
      ok: false,
      exportedPages: 0,
      totalPages: 0,
      exportedItems: 0,
      totalItems: items.length,
      exportedDerivatives: 0,
      totalDerivatives: derivativesItems.length,
      hasMainChart: false,
      failedPages: [1],
      message: "当前环境不支持画布导出，请直接截屏保存。",
    };
  }

  const preparedItems: PreparedPosterItem[] = items.map((item) => {
    mctx.font = `700 15px ${fontStack}`;
    const headingLines = wrapCanvasLines(mctx, item.heading, innerW - 4, 4);
    mctx.font = `400 12.5px ${fontStack}`;
    const summaryText =
      item.structuredFacts.find((f) => f.label !== "来源依据")?.text ?? item.subtitle;
    const summaryLines = wrapCanvasLines(mctx, summaryText, innerW - 4, 4);
    const watchLines = wrapCanvasLines(mctx, `观察：${item.watchPoint}`, innerW - 4, 3);
    const caveat =
      item.sourceConfidence !== "confirmed_exchange"
        ? item.sourceEvidenceNote
        : item.rigorNotes.find((n) => n.includes("推断") || n.includes("待核实")) ?? null;
    const caveatLines = caveat ? wrapCanvasLines(mctx, `边界：${caveat}`, innerW - 4, 3) : [];
    const { chartKind, chartHeight } =
      item.id === featuredVisualId ? estimateMainChart(item) : { chartKind: null, chartHeight: 0 };

    const blockHeight =
      36 +
      headingLines.length * 21 +
      (chartHeight > 0 ? chartHeight + 12 : 0) +
      6 +
      summaryLines.length * 18 +
      6 +
      watchLines.length * 18 +
      (caveatLines.length ? caveatLines.length * 17 + 6 : 0) +
      24;

    return {
      item,
      headingLines,
      summaryLines,
      watchLines,
      caveatLines,
      chartKind,
      chartHeight,
      blockHeight,
    };
  });

  let verdictLines: string[] = [];
  if (dayVerdict) {
    mctx.font = `400 12.5px ${fontStack}`;
    verdictLines = wrapCanvasLines(mctx, dayVerdict, innerW - 24, 5);
  }

  const firstHeaderHeight =
    24 + 38 + 42 + 28 + 128 + (verdictLines.length ? 32 + verdictLines.length * 18 + 16 : 0);
  const continuationHeaderHeight = 24 + 38 + 34;
  const footerHeight = 86;
  const derivativesBlockHeight = derivativesItems.length
    ? 40 + derivativesItems.length * 28 + 12
    : 0;

  // Partition ALL items across height-budgeted pages (zero silent truncation!).
  const pages: PosterPagePlan[] = [];
  let currentItems: PreparedPosterItem[] = [];
  let currentHeight = firstHeaderHeight;

  const pushPage = (isLast: boolean, pageDerivatives: UnifiedProbeItem[]) => {
    const extraH =
      (!currentItems.length && pages.length === 0 ? 56 : 0) +
      (pageDerivatives.length ? 40 + pageDerivatives.length * 28 + 12 : 0) +
      footerHeight;
    pages.push({
      pageIndex: pages.length,
      isFirst: pages.length === 0,
      isLast,
      items: currentItems,
      derivatives: pageDerivatives,
      height: currentHeight + extraH,
    });
    currentItems = [];
    currentHeight = continuationHeaderHeight;
  };

  for (const entry of preparedItems) {
    const wouldOverflow =
      currentItems.length > 0 && currentHeight + entry.blockHeight + footerHeight > maxPageHeight;
    if (wouldOverflow) {
      pushPage(false, []);
    }
    currentItems.push(entry);
    currentHeight += entry.blockHeight;
  }

  // Fit derivatives table on the last page if room permits, else create a dedicated final page.
  if (
    derivativesItems.length > 0 &&
    currentItems.length > 0 &&
    currentHeight + derivativesBlockHeight + footerHeight > maxPageHeight
  ) {
    pushPage(false, []);
    pushPage(true, derivativesItems);
  } else {
    pushPage(true, derivativesItems);
  }

  const totalPages = pages.length;
  const scale = 2;
  const stamp = new Date(generatedAtMs).toISOString().slice(0, 10).replaceAll("-", "");
  const defaultDownload = (filename: string, dataUrl: string): boolean => {
    if (typeof document === "undefined") return false;
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return true;
  };
  const triggerDownload = options.onDownload ?? defaultDownload;

  let exportedPages = 0;
  let exportedItems = 0;
  let exportedDerivatives = 0;
  let hasMainChart = false;
  const failedPages: number[] = [];

  for (const page of pages) {
    try {
      const canvas = createCanvas();
      const ctx = canvas?.getContext("2d") ?? null;
      if (!canvas || !ctx) {
        failedPages.push(page.pageIndex + 1);
        continue;
      }

      canvas.width = width * scale;
      canvas.height = Math.ceil(page.height) * scale;
      ctx.scale(scale, scale);

      // Background
      ctx.fillStyle = "#080e0c";
      ctx.fillRect(0, 0, width, page.height);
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
      const badgeText =
        totalPages > 1 ? `链上异动日报 · 第 ${page.pageIndex + 1}/${totalPages} 张` : "链上异动日报";
      const badgeW = ctx.measureText(badgeText).width + 14;
      drawRoundedRect(ctx, width - pad - badgeW, y + 1, badgeW, 20, 4);
      ctx.strokeStyle = "#38443f";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillText(badgeText, width - pad - badgeW + 7, y + 15);
      y += 38;

      if (page.isFirst) {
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
      } else {
        ctx.fillStyle = "#9aaaa3";
        ctx.font = `600 12px ${fontStack}`;
        ctx.fillText(
          `山寨异动 · 续页（${formatShanghaiMonthDay(generatedAtMs)} · 截至 ${formatShanghaiDateTime(generatedAtMs)} UTC+8）`,
          pad,
          y + 14,
        );
        y += 30;
      }

      // Items on this page
      if (!page.items.length && page.isFirst) {
        ctx.fillStyle = "#9aaaa3";
        ctx.font = `500 13px ${fontStack}`;
        ctx.fillText("当前暂无符合条件的链上异动事件。", pad, y + 28);
        y += 56;
      } else {
        for (const entry of page.items) {
          const { item, headingLines, summaryLines, watchLines, caveatLines, chartKind, chartHeight } = entry;
          const toneHex = TONE_HEX[item.tone];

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

          ctx.fillStyle = "#f3f7f3";
          ctx.font = `700 15px ${fontStack}`;
          for (const line of headingLines) {
            ctx.fillText(line, pad, y + 12);
            y += 21;
          }

          if (chartKind && chartHeight > 0) {
            y += 6;
            drawCanvasMainChart(ctx, item, chartKind, pad, y, innerW, chartHeight, fontStack);
            y += chartHeight + 8;
            hasMainChart = true;
          } else {
            y += 4;
          }

          ctx.fillStyle = "#bdc9c2";
          ctx.font = `400 12.5px ${fontStack}`;
          for (const line of summaryLines) {
            ctx.fillText(line, pad, y + 11);
            y += 18;
          }
          y += 4;

          if (caveatLines.length) {
            ctx.fillStyle = "#facc15";
            ctx.font = `400 11.5px ${fontStack}`;
            for (const line of caveatLines) {
              ctx.fillText(line, pad, y + 11);
              y += 17;
            }
            y += 4;
          }

          ctx.fillStyle = "#c1fa53";
          ctx.font = `600 12px ${fontStack}`;
          for (const line of watchLines) {
            ctx.fillText(line, pad, y + 11);
            y += 18;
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

      // Derivatives table (all rows, zero silent cap)
      if (page.derivatives.length > 0) {
        ctx.fillStyle = "#f3f7f3";
        ctx.font = `700 15px ${fontStack}`;
        ctx.fillText("合约参考", pad, y + 14);
        y += 28;
        for (const item of page.derivatives) {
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
      ctx.fillText(
        `Signal Hub 链上异动整理 · 纯浏览器本地导出${totalPages > 1 ? `（第 ${page.pageIndex + 1}/${totalPages} 张）` : ""}`,
        pad,
        y + 14,
      );
      ctx.fillText(
        "提币与充值仅反映资金流向，无法确认买卖；待核实与推断项已标注。",
        pad,
        y + 32,
      );

      const dataUrl = canvas.toDataURL("image/png");
      const filename =
        totalPages > 1
          ? `signal-hub-probe-${stamp}-p${page.pageIndex + 1}.png`
          : `signal-hub-probe-${stamp}.png`;
      const downloaded = triggerDownload(filename, dataUrl);
      if (downloaded) {
        exportedPages += 1;
        exportedItems += page.items.length;
        exportedDerivatives += page.derivatives.length;
      } else {
        failedPages.push(page.pageIndex + 1);
      }
    } catch {
      failedPages.push(page.pageIndex + 1);
    }
  }

  const complete =
    failedPages.length === 0 &&
    exportedPages === totalPages &&
    exportedItems === items.length &&
    exportedDerivatives === derivativesItems.length;

  let message: string;
  if (complete) {
    message =
      totalPages > 1
        ? `已分 ${totalPages} 张导出全部 ${exportedItems} 条异动${hasMainChart ? "（含主图）" : ""}`
        : `已导出 PNG（全部 ${exportedItems} 条异动${hasMainChart ? "，含主图" : ""}）`;
  } else {
    message = `导出不完整：仅成功导出 ${exportedPages}/${totalPages} 张（${exportedItems}/${items.length} 条异动），第 ${failedPages.join("、")} 张失败，请允许浏览器多文件下载或截屏保存。`;
  }

  return {
    ok: complete,
    exportedPages,
    totalPages,
    exportedItems,
    totalItems: items.length,
    exportedDerivatives,
    totalDerivatives: derivativesItems.length,
    hasMainChart,
    failedPages,
    message,
  };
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
  const [exportFeedback, setExportFeedback] = useState<DailyPosterExportResult | null>(null);

  const highSignalItems = items.filter((item) => !item.isNoise);
  const noiseCount = items.length - highSignalItems.length;
  const posterItems =
    includeNoise || highSignalItems.length === 0 ? items : highSignalItems;
  const featuredVisualId = resolveFeaturedVisualId(posterItems);
  const derivativeRows = posterItems.filter((item) => Boolean(item.derivativesSummary));

  const handleExport = () => {
    const result = exportDailyPosterPng({
      generatedAtMs,
      metrics,
      items: posterItems,
      dayVerdict,
    });
    setExportFeedback(result);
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
            {exportFeedback?.ok ? (
              <>
                <Check aria-hidden className="size-3.5" />
                {exportFeedback.totalPages > 1 ? `已分 ${exportFeedback.totalPages} 张导出` : "已导出 PNG"}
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

      {exportFeedback ? (
        <p
          data-poster-export-status
          className={`mx-auto w-full max-w-[510px] text-center text-xs ${
            exportFeedback.ok ? "text-success" : "text-warning"
          }`}
        >
          {exportFeedback.message}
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
            <div className="mt-4 rounded-xl border border-warning/35 bg-[#101815] px-3.5 py-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-warning">
                <span aria-hidden="true" className="h-2 w-2 rounded-full bg-warning" />
                <span>今日判断</span>
              </div>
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
                        {item.priceUsd !== null
                          ? formatPriceUsd(item.priceUsd)
                          : `${CHAIN_LABELS[item.chain]} · ${item.amountDisplay}`}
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
                          sourceConfidence={item.sourceConfidence}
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
            <p>Signal Hub 链上异动整理 · 纯浏览器端渲染与导出 PNG（超长自动分图，不增服务端负载）</p>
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
