"use client";

import { ArrowRightLeft, BarChart3, Info } from "lucide-react";
import type { ReactNode } from "react";
import type { ProbeCase } from "@/lib/altcoin-probe-types";
import {
  CHAIN_LABELS,
  computeSankeyBranches,
  formatApproxUsdZh,
  formatLedgerTokens,
  formatTokensZh,
  shortHex,
  type ProbeExchangeSlice,
  type ProbeSankeyBranch,
  type ProbeSankeyData,
  type ProbeSankeyLayout,
  type ProbeSourceConfidence,
} from "@/lib/probe-board-model";

function branchStrokeColor(tone: ProbeSankeyBranch["tone"], posterMode: boolean): string {
  switch (tone) {
    case "blue":
      return posterMode ? "#66baff" : "var(--probe-sankey-dist, #3b82f6)";
    case "danger":
      return posterMode ? "#ff7376" : "var(--danger, #dc2626)";
    case "warning":
      return posterMode ? "#facc15" : "var(--warning, #d97706)";
    case "accent":
      return posterMode ? "#c1fa53" : "var(--accent, #446d0d)";
  }
}

function buildCurveBundle(
  keyPrefix: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
  strokeColor: string,
  strands: number,
): ReactNode[] {
  const mid = (x1 + x2) / 2;
  const pathAt = (offset: number) =>
    `M${x1} ${(y1 + offset).toFixed(1)} C${mid.toFixed(1)} ${(y1 + offset).toFixed(1)} ${mid.toFixed(1)} ${(y2 + offset).toFixed(1)} ${x2} ${(y2 + offset).toFixed(1)}`;
  const nodes: ReactNode[] = [
    <path
      key={`${keyPrefix}-fill`}
      fill="none"
      stroke={strokeColor}
      strokeWidth={thickness}
      opacity={0.14}
      d={pathAt(0)}
    />,
  ];
  const safeStrands = Math.max(2, strands);
  for (let i = 0; i < safeStrands; i += 1) {
    const offset = thickness * (i / (safeStrands - 1) - 0.5);
    const d = pathAt(offset);
    nodes.push(
      <path
        key={`${keyPrefix}-line-${i}`}
        fill="none"
        stroke={strokeColor}
        strokeWidth={i === 0 || i === safeStrands - 1 ? 1 : 0.6}
        opacity={0.5}
        d={d}
      />,
      <path
        key={`${keyPrefix}-dot-${i}`}
        fill="none"
        stroke={strokeColor}
        strokeWidth={1.6}
        opacity={0.88}
        strokeDasharray="2 56"
        strokeDashoffset={(i * 17 + i * i * 11) % 58}
        strokeLinecap="round"
        d={d}
      />,
    );
  }
  return nodes;
}

/**
 * Computes proportional branch ribbon thicknesses that sum to `trunk`,
 * with strictly zero ribbons for zero-value destinations (never inflating 0 to a thick flow).
 */
export function computeBranchThicknesses(
  branches: readonly ProbeSankeyBranch[],
  trunk: number,
): number[] {
  const total = branches.reduce((sum, b) => sum + b.amount, 0);
  if (total <= 0 || branches.length === 0) return [];
  const raw = branches.map((b) => Math.max(2.5, (b.amount / total) * trunk));
  const rawSum = raw.reduce((sum, v) => sum + v, 0);
  return raw.map((v) => Number(((v / rawSum) * trunk).toFixed(2)));
}

function targetYPositions(count: number, narrow: boolean): { height: number; ys: number[]; yCenter: number } {
  if (narrow) {
    if (count <= 1) return { height: 184, ys: [92], yCenter: 92 };
    if (count === 2) return { height: 212, ys: [66, 134], yCenter: 102 };
    if (count === 3) return { height: 256, ys: [52, 128, 202], yCenter: 128 };
    return { height: 298, ys: [46, 114, 182, 248], yCenter: 148 };
  }
  if (count <= 1) return { height: 176, ys: [90], yCenter: 90 };
  if (count === 2) return { height: 204, ys: [48, 150], yCenter: 104 };
  if (count === 3) return { height: 238, ys: [40, 118, 196], yCenter: 118 };
  return { height: 280, ys: [36, 104, 172, 240], yCenter: 138 };
}

function SankeySvg({
  data,
  layout,
  narrow,
  posterMode,
}: {
  data: ProbeSankeyData;
  layout: ProbeSankeyLayout;
  narrow: boolean;
  posterMode: boolean;
}) {
  const { branches } = layout;
  const w = narrow ? 288 : 620;
  const { height: h, ys, yCenter } = targetYPositions(branches.length, narrow);
  const xStart = narrow ? 6 : 16;
  const xMid = narrow ? 132 : 220;
  const xEnd = narrow ? 278 : 436;
  const trunk = narrow ? 42 : 60;

  const thicknesses = computeBranchThicknesses(branches, trunk);
  const trunkColor = posterMode ? "#80e4c0" : "var(--probe-sankey-trunk, #14b8a6)";
  const midBarColor = posterMode ? "#defef1" : "var(--foreground)";
  const textPrimary = posterMode ? "#f3f7f3" : "var(--foreground)";
  const textMuted = posterMode ? "#b2c0b9" : "var(--muted)";

  const sourceShort = data.sourceAddress ? shortHex(data.sourceAddress) : "源地址";
  const leftTitle =
    data.sourceConfidence === "confirmed_exchange" && data.exchange
      ? data.exchange
      : data.sourceConfidence === "cross_chain_inferred" && data.exchange
        ? `疑似 ${data.exchange}`
        : data.exchange
          ? `${data.exchange}（待核）`
          : sourceShort;
  const leftSubSuffix =
    narrow
      ? ""
      : data.sourceConfidence === "cross_chain_inferred"
        ? " · 跨链推断"
        : data.sourceConfidence === "unverified_exchange"
          ? " · 待核实"
          : "";
  const leftSub =
    data.originAmount !== null
      ? `${formatTokensZh(data.originAmount)}${leftSubSuffix}`
      : formatTokensZh(data.distributed);
  const midSub =
    data.sourceConfidence === "confirmed_exchange" ? "提币源地址" : "分发源地址";

  const branchLayouts = branches.map((branch, idx) => {
    const thick = thicknesses[idx];
    const priorOffset = thicknesses.slice(0, idx).reduce((sum, v) => sum + v, 0);
    const yMid = yCenter - trunk / 2 + priorOffset + thick / 2;
    return {
      branch,
      thick,
      yMid,
      yTarget: ys[idx] ?? yCenter,
      color: branchStrokeColor(branch.tone, posterMode),
    };
  });

  const ariaSummary = `${leftTitle} ${leftSub} 流向 ${sourceShort}；去向：${branches
    .map((b) => `${b.label}（${b.sub}）`)
    .join("，")}`;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label={ariaSummary}
      className="mx-auto my-1.5 block w-full max-w-[760px]"
    >
      {/* Stage 1: Origin -> Source */}
      {buildCurveBundle("s1", xStart, yCenter, xMid, yCenter, trunk, trunkColor, narrow ? 11 : 15)}

      {/* Stage 2: True positive outgoing branches only (zero-value destinations omitted) */}
      {branchLayouts.map(({ branch, thick, yMid, yTarget, color }) => (
        <g key={branch.kind} data-sankey-branch={branch.kind} data-sankey-thickness={thick}>
          {buildCurveBundle(
            `s2-${branch.kind}`,
            xMid,
            yMid,
            xEnd,
            yTarget,
            thick,
            color,
            Math.max(2, Math.round((thick / trunk) * 14)),
          )}
          <path
            d={`M${xEnd} ${(yTarget - thick / 2 - 4).toFixed(1)}v${(thick + 8).toFixed(1)}`}
            stroke={color}
            strokeWidth={5}
          />
        </g>
      ))}

      {/* Left & Mid node vertical bars */}
      <path d={`M${xStart} ${yCenter - trunk / 2 - 4}v${trunk + 8}`} stroke={trunkColor} strokeWidth={5} />
      <path d={`M${xMid} ${yCenter - trunk / 2 - 4}v${trunk + 8}`} stroke={midBarColor} strokeWidth={5} />

      {/* Left node labels */}
      <text
        x={xStart - 2}
        y={yCenter - trunk / 2 - 14}
        fontSize={narrow ? 11 : 16}
        fontWeight="700"
        fill={textPrimary}
      >
        {leftTitle}
      </text>
      <text
        x={xStart - 2}
        y={yCenter + trunk / 2 + 21}
        fontSize={narrow ? 10.5 : 14}
        fontWeight="700"
        fill={textPrimary}
      >
        {leftSub}
      </text>

      {/* Mid node labels */}
      <text
        x={xMid}
        y={yCenter - trunk / 2 - 14}
        fontSize={narrow ? 10.5 : 15.5}
        fontWeight="700"
        textAnchor="middle"
        fill={textPrimary}
      >
        {sourceShort}
      </text>
      <text
        x={xMid}
        y={yCenter + trunk / 2 + 21}
        fontSize={narrow ? 9.5 : 12.5}
        fontWeight="500"
        textAnchor="middle"
        fill={textMuted}
      >
        {midSub}
      </text>

      {/* Right branch labels */}
      {branchLayouts.map(({ branch, thick, yTarget, color }, idx) => {
        if (narrow) {
          const placeAbove = idx === 0 && branches.length >= 2;
          const placeBelow = idx === branches.length - 1 && branches.length >= 2;
          const labelY = placeAbove
            ? Math.max(18, yTarget - thick / 2 - 22)
            : placeBelow
              ? Math.min(h - 24, yTarget + thick / 2 + 22)
              : yTarget - 3;
          const subY = labelY + 16;
          return (
            <g key={`label-${branch.kind}`}>
              <text x={xEnd + 2} y={labelY} fontSize={12.5} fontWeight="700" textAnchor="end" fill={color}>
                {branch.label}
              </text>
              <text x={xEnd + 2} y={subY} fontSize={10.5} fontWeight="500" textAnchor="end" fill={textMuted}>
                {branch.sub}
              </text>
            </g>
          );
        }
        return (
          <g key={`label-${branch.kind}`}>
            <text x={xEnd + 16} y={yTarget - 3} fontSize={16} fontWeight="700" fill={color}>
              {branch.label}
            </text>
            <text x={xEnd + 16} y={yTarget + 17} fontSize={12.5} fontWeight="500" fill={textMuted}>
              {branch.sub}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * Pure React + SVG Sankey flow chart for Phase-2 dispersal events.
 * Allocates stream width strictly by real outgoing amounts (`distributed`, `toExchange`,
 * `otherOut`, `remaining > 0`), omits zero remaining streams, and falls back to structured
 * amount breakdown cards when origin is unknown or prior holdings exceed inflow.
 */
export function ProbeSankeyFlow({
  data,
  posterMode = false,
  forceNarrow = false,
}: {
  data: ProbeSankeyData;
  posterMode?: boolean;
  forceNarrow?: boolean;
}) {
  const layout = computeSankeyBranches(data);
  const containerClass = posterMode
    ? "rounded-xl border border-[#23362c] bg-[#0a120f] p-3.5 text-[#f3f7f3]"
    : "rounded-xl border border-line bg-workspace-surface-raised/60 p-3.5 text-foreground dark:bg-[#0d1512]/90";
  const mutedText = posterMode ? "text-[#9aaaa3]" : "text-muted";

  return (
    <div
      data-probe-sankey={data.symbol}
      className={containerClass}
      style={
        posterMode
          ? {
              backgroundImage:
                "radial-gradient(circle at 48% 50%, rgba(23,53,44,0.38), transparent 68%), radial-gradient(#25372e 0.75px, transparent 0.9px)",
              backgroundSize: "100% 100%, 14px 14px",
            }
          : undefined
      }
    >
      <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold">
        <ArrowRightLeft aria-hidden className={`size-3.5 ${posterMode ? "text-[#c1fa53]" : "text-accent"}`} />
        <span>资金分流</span>
        <span className={`ml-auto font-mono text-[11px] font-normal ${mutedText}`}>
          {CHAIN_LABELS[data.chain]} · {data.symbol}
        </span>
      </div>

      {layout.canRenderSankey ? (
        forceNarrow ? (
          <SankeySvg data={data} layout={layout} narrow posterMode={posterMode} />
        ) : (
          <>
            <div className="hidden sm:block">
              <SankeySvg data={data} layout={layout} narrow={false} posterMode={posterMode} />
            </div>
            <div className="block sm:hidden">
              <SankeySvg data={data} layout={layout} narrow posterMode={posterMode} />
            </div>
          </>
        )
      ) : (
        <div className="my-2.5 grid grid-cols-2 gap-2.5" data-sankey-breakdown>
          <div
            className={`rounded-lg border p-2.5 ${
              posterMode
                ? "border-[#26332d] bg-[#101c18]"
                : "border-line bg-workspace-surface"
            }`}
          >
            <div className={`flex items-center gap-1.5 text-[11px] ${mutedText}`}>
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  posterMode ? "bg-[#66baff]" : "bg-info"
                }`}
              />
              <span>已向子钱包分发</span>
            </div>
            <div
              className={`mt-0.5 font-mono text-lg font-extrabold ${
                posterMode ? "text-[#66baff]" : "text-info"
              }`}
            >
              {formatTokensZh(data.distributed)}
            </div>
            <div className={`text-[11px] ${mutedText}`}>
              {data.recipients} 个地址（7 日新地址 {data.freshRecipients}）
            </div>
          </div>

          {data.toExchange > 0 ? (
            <div
              className={`rounded-lg border p-2.5 ${
                posterMode
                  ? "border-[#26332d] bg-[#101c18]"
                  : "border-line bg-workspace-surface"
              }`}
            >
              <div className={`flex items-center gap-1.5 text-[11px] ${mutedText}`}>
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    posterMode ? "bg-[#ff7376]" : "bg-danger"
                  }`}
                />
                <span>源地址另转交易所</span>
              </div>
              <div
                className={`mt-0.5 font-mono text-lg font-extrabold ${
                  posterMode ? "text-[#ff7376]" : "text-danger"
                }`}
              >
                {formatTokensZh(data.toExchange)}
              </div>
              <div className={`text-[11px] ${mutedText}`}>非子钱包分发支出</div>
            </div>
          ) : null}

          {data.otherOut > 0 ? (
            <div
              className={`rounded-lg border p-2.5 ${
                posterMode
                  ? "border-[#26332d] bg-[#101c18]"
                  : "border-line bg-workspace-surface"
              }`}
            >
              <div className={`flex items-center gap-1.5 text-[11px] ${mutedText}`}>
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    posterMode ? "bg-[#facc15]" : "bg-warning"
                  }`}
                />
                <span>源地址其他转出</span>
              </div>
              <div
                className={`mt-0.5 font-mono text-lg font-extrabold ${
                  posterMode ? "text-[#facc15]" : "text-warning"
                }`}
              >
                {formatTokensZh(data.otherOut)}
              </div>
              <div className={`text-[11px] ${mutedText}`}>非子钱包分发支出</div>
            </div>
          ) : null}

          <div
            className={`rounded-lg border p-2.5 ${
              posterMode
                ? "border-[#26332d] bg-[#101c18]"
                : "border-line bg-workspace-surface"
            }`}
          >
            <div className={`flex items-center gap-1.5 text-[11px] ${mutedText}`}>
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  posterMode ? "bg-[#c1fa53]" : "bg-accent"
                }`}
              />
              <span>
                源地址 {data.sourceAddress ? shortHex(data.sourceAddress) : ""} 剩余
              </span>
            </div>
            <div
              className={`mt-0.5 font-mono text-lg font-extrabold ${
                posterMode ? "text-[#c1fa53]" : "text-accent"
              }`}
            >
              {data.remaining !== null ? formatTokensZh(data.remaining) : "未知"}
            </div>
            <div className={`text-[11px] ${mutedText}`}>
              {data.usedPriorHoldings
                ? "动用源地址原有持仓"
                : data.sourceConfidence === "unknown"
                  ? "来源待核实"
                  : "按已知流水推算"}
            </div>
          </div>
        </div>
      )}

      <div className={`mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed ${mutedText}`}>
        <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>{data.note}</span>
      </div>
    </div>
  );
}

/** Horizontal proportional bar chart for Phase-2 multisig receipts by source exchange. */
export function ProbeExchangeBars({
  symbol,
  chain,
  slices,
  totalTokens,
  inferredSigner,
  sourceConfidence = "unverified_exchange",
  posterMode = false,
}: {
  symbol: string;
  chain: ProbeSankeyData["chain"];
  slices: readonly ProbeExchangeSlice[];
  totalTokens: number | null;
  inferredSigner: boolean;
  sourceConfidence?: ProbeSourceConfidence;
  posterMode?: boolean;
}) {
  const maxAmount = Math.max(1, ...slices.map((s) => s.amountTokens));
  const sumSlices = slices.reduce((sum, s) => sum + s.amountTokens, 0);
  const containerClass = posterMode
    ? "rounded-xl border border-[#23362c] bg-[#0a120f] p-3.5 text-[#f3f7f3]"
    : "rounded-xl border border-line bg-workspace-surface-raised/60 p-3.5 text-foreground dark:bg-[#0d1512]/90";
  const mutedText = posterMode ? "text-[#9aaaa3]" : "text-muted";
  const trackBg = posterMode ? "bg-[#21372b]" : "bg-workspace-surface-raised dark:bg-[#23312a]";
  const barFill = posterMode ? "bg-[#c1fa53]" : "bg-accent";

  const chartTitle =
    sourceConfidence === "confirmed_exchange"
      ? "各所提币分布"
      : sourceConfidence === "cross_chain_inferred"
        ? "各来源分布（含跨链推断）"
        : "各标记来源分布（待核实）";

  const caveat = [
    sourceConfidence === "confirmed_exchange"
      ? "各所提币合计按已扫描链上记录统计，仅反映资金流出交易所，无法确认买卖成本。"
      : sourceConfidence === "cross_chain_inferred"
        ? "部分来源标签仅来自跨链推断，非本链直接核验的热钱包标签；入账量无法确认买卖成本。"
        : "当前推送仅提供交易所名，未附带本链核验等级，暂按待核实展示；入账量无法确认买卖成本。",
    inferredSigner ? "签名人当前仅按最新块状态推断，待节点补查提币区块核实。" : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div data-probe-exchange-bars={symbol} className={containerClass}>
      <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold">
        <BarChart3 aria-hidden className={`size-3.5 ${posterMode ? "text-[#c1fa53]" : "text-accent"}`} />
        <span>{chartTitle}</span>
        <span className={`ml-auto font-mono text-[11px] font-normal ${mutedText}`}>
          {CHAIN_LABELS[chain]} · {symbol}
        </span>
      </div>

      {slices.length > 0 ? (
        <div className="grid gap-2.5 py-1">
          {slices.map((slice) => {
            const widthPct = Math.max(4, Math.min(100, (slice.amountTokens / maxAmount) * 100));
            const sharePct = sumSlices > 0 ? (slice.amountTokens / sumSlices) * 100 : null;
            return (
              <div
                key={slice.exchange}
                className="grid grid-cols-[minmax(4.5rem,7.5rem)_minmax(0,1fr)_auto] items-center gap-2.5 text-xs"
              >
                <span className="truncate font-semibold">{slice.exchange}</span>
                <div className={`h-2.5 overflow-hidden rounded-full ${trackBg}`}>
                  <div
                    className={`h-full rounded-full ${barFill}`}
                    style={{ width: `${widthPct.toFixed(1)}%` }}
                  />
                </div>
                <div className="text-right font-mono tabular-nums whitespace-nowrap">
                  <span className="font-bold">{slice.amountText}</span>
                  <span className={`ml-1.5 text-[11px] ${mutedText}`}>
                    {slice.transfers !== null
                      ? `${slice.transfers} 笔`
                      : sharePct !== null
                        ? `${sharePct.toFixed(0)}%`
                        : ""}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className={`py-4 text-center text-xs ${mutedText}`}>
          合计入账 {formatTokensZh(totalTokens)}（暂无分来源明细）
        </p>
      )}

      <div className={`mt-2.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed ${mutedText}`}>
        <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>{caveat}</span>
      </div>
    </div>
  );
}

/** Compact 2-column directional summary block for Phase-1 ProbeCase items. */
export function ProbeCaseFlowSummary({ item }: { item: ProbeCase }) {
  const firstHop = item.path[0];
  const keyHop = item.path.find((row) => row.highlight) ?? item.path[item.path.length - 1];
  const amountLabel = item.dispersals?.length
    ? (item.withdrawal ? "分发前提币数量" : "分发前转入数量")
    : item.tag === "大额转入" ? "大额收币规模（归属待核实）" : "可追溯归因规模";
  const borderAccent =
    item.tag === "交易所内部归集" || item.tag === "大额转入"
      ? "border-t-muted"
      : item.amountTone === "sell"
        ? "border-t-danger"
        : item.amountTone === "buy"
          ? "border-t-success"
          : "border-t-blue-500";
  const amountColor =
    item.tag === "交易所内部归集" || item.tag === "大额转入"
      ? "text-muted"
      : item.amountTone === "sell"
        ? "text-danger"
        : item.amountTone === "buy"
          ? "text-success"
          : "text-blue-600 dark:text-blue-400";

  return (
    <div
      data-probe-flow-summary={item.symbol}
      className="rounded-xl border border-line bg-workspace-surface-raised/60 p-3.5"
    >
      <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-foreground">
        <ArrowRightLeft aria-hidden className="size-3.5 text-accent" />
        <span>链上流向摘要</span>
        <span className="ml-auto font-mono text-[11px] font-normal text-muted">
          {CHAIN_LABELS[item.chain]} · {item.symbol}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="rounded-lg border border-line bg-workspace-surface px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
            <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${borderAccent.replace("border-t-", "bg-")}`} />
            <span>{amountLabel}</span>
          </div>
          <div className={`mt-0.5 font-mono text-lg font-extrabold tabular-nums ${amountColor}`}>
            {item.dispersals?.length ? formatLedgerTokens(item.amountTokens) : formatTokensZh(item.amountTokens)}
          </div>
          <div className="mt-0.5 text-[11.5px] text-muted">{formatApproxUsdZh(item.amountUsd)}</div>
        </div>
        <div className="rounded-lg border border-line bg-workspace-surface px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-accent" />
            <span>关键流向路径</span>
          </div>
          <div className="mt-0.5 break-words text-sm font-bold text-foreground">
            {firstHop && keyHop
              ? firstHop === keyHop
                ? `${firstHop.from} → ${firstHop.to}`
                : `${firstHop.from} → ${keyHop.to}`
              : item.tag}
          </div>
          <div className="mt-0.5 text-[11.5px] text-muted">
            共 {item.path.length} 段追踪记录 · 提币/充值仅反映资金流向
          </div>
        </div>
      </div>
      {item.pending ? (
        <div className="mt-2.5 flex items-start gap-1.5 rounded-lg border border-warning/25 bg-warning-soft px-2.5 py-1.5 text-[11.5px] text-warning">
          <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>
            待核实 {item.pending.amount.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 枚（
            {item.pending.reasons.join("、")}），不计入外部流入。
          </span>
        </div>
      ) : null}
    </div>
  );
}
