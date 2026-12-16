"use client";

import { ArrowRightLeft, BarChart3, Info } from "lucide-react";
import type { ReactNode } from "react";
import type { ProbeCase } from "@/lib/altcoin-probe-types";
import {
  CHAIN_LABELS,
  formatApproxUsdZh,
  formatTokensZh,
  shortHex,
  type ProbeExchangeSlice,
  type ProbeSankeyData,
} from "@/lib/probe-board-model";

function clampVisualRatio(raw: number): number {
  if (!Number.isFinite(raw)) return 0.5;
  return Math.min(0.84, Math.max(0.16, raw));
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

function SankeySvg({
  data,
  narrow,
  posterMode,
}: {
  data: ProbeSankeyData;
  narrow: boolean;
  posterMode: boolean;
}) {
  const totalIn =
    (data.originAmount ?? 0) + Math.max(0, data.moreWithdrawn) + Math.max(0, data.otherIn);
  const denom = Math.max(
    1,
    totalIn > 0 ? totalIn : data.distributed + Math.max(0, data.remaining ?? 0),
  );
  const distPctRaw = Math.min(100, Math.max(0, (data.distributed / denom) * 100));
  const remAmount = data.remaining !== null && data.remaining >= 0 ? data.remaining : null;
  const remPctRaw = remAmount !== null ? Math.min(100, Math.max(0, (remAmount / denom) * 100)) : null;

  const distRatio = remAmount !== null ? clampVisualRatio(distPctRaw / 100) : 1;
  const remRatio = remAmount !== null ? 1 - distRatio : 0;

  const w = narrow ? 284 : 620;
  const h = narrow ? 210 : 200;
  const xStart = narrow ? 8 : 16;
  const xMid = narrow ? 118 : 224;
  const xEnd = narrow ? 274 : 444;
  const yCenter = narrow ? 102 : 106;
  const yTop = narrow ? 64 : 42;
  const yBottom = narrow ? 128 : 148;
  const trunk = narrow ? 42 : 60;

  const distThick = Math.max(6, trunk * distRatio);
  const remThick = remAmount !== null ? Math.max(6, trunk * remRatio) : 0;
  const yMidDist = yCenter - trunk / 2 + distThick / 2;
  const yMidRem = yCenter + trunk / 2 - remThick / 2;

  const trunkColor = posterMode ? "#80e4c0" : "var(--probe-sankey-trunk, #14b8a6)";
  const midBarColor = posterMode ? "#defef1" : "var(--foreground)";
  const distColor = posterMode ? "#66baff" : "var(--probe-sankey-dist, #3b82f6)";
  const remColor = posterMode ? "#c1fa53" : "var(--accent)";
  const textPrimary = posterMode ? "#f3f7f3" : "var(--foreground)";
  const textMuted = posterMode ? "#b2c0b9" : "var(--muted)";

  const sourceShort = data.sourceAddress ? shortHex(data.sourceAddress) : "源地址";
  const leftTitle =
    data.sourceConfidence === "cross_chain_inferred" && data.exchange
      ? `疑似 ${data.exchange}`
      : data.exchange ?? sourceShort;
  const leftSub =
    data.originAmount !== null
      ? `${formatTokensZh(data.originAmount)}${data.sourceConfidence === "cross_chain_inferred" ? " · 跨链推断" : ""}`
      : formatTokensZh(data.distributed);
  const midSub = data.sourceConfidence === "cross_chain_inferred" ? "收币分发源" : "提币源地址";
  const distLabel = `分发 ${formatTokensZh(data.distributed)}`;
  const distSub = `${data.recipients} 个地址 · ${distPctRaw.toFixed(1)}%`;
  const remLabel = remAmount !== null ? `约 ${formatTokensZh(remAmount)}` : "剩余未知";
  const remSub =
    remPctRaw !== null
      ? `${data.usedPriorHoldings ? "含原有持仓 · " : ""}推算剩余 · ${remPctRaw.toFixed(1)}%`
      : "未读到源地址余量";

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label={`${leftTitle} ${leftSub} 流向 ${sourceShort}，向 ${data.recipients} 个地址分发 ${formatTokensZh(data.distributed)}，${remLabel}`}
      className="mx-auto my-1.5 block w-full max-w-[760px]"
    >
      {/* Stage 1: Exchange -> Source */}
      {buildCurveBundle("s1", xStart, yCenter, xMid, yCenter, trunk, trunkColor, narrow ? 11 : 15)}

      {/* Stage 2a: Source -> Distributed */}
      {buildCurveBundle(
        "s2a",
        xMid,
        yMidDist,
        xEnd,
        remAmount !== null ? yTop : yCenter,
        distThick,
        distColor,
        Math.max(4, Math.round(distRatio * 14)),
      )}

      {/* Stage 2b: Source -> Remaining */}
      {remAmount !== null
        ? buildCurveBundle(
            "s2b",
            xMid,
            yMidRem,
            xEnd,
            yBottom,
            remThick,
            remColor,
            Math.max(4, Math.round(remRatio * 14)),
          )
        : null}

      {/* Vertical node bars */}
      <path d={`M${xStart} ${yCenter - trunk / 2 - 4}v${trunk + 8}`} stroke={trunkColor} strokeWidth={5} />
      <path d={`M${xMid} ${yCenter - trunk / 2 - 4}v${trunk + 8}`} stroke={midBarColor} strokeWidth={5} />
      <path
        d={`M${xEnd} ${(remAmount !== null ? yTop : yCenter) - distThick / 2 - 4}v${distThick + 8}`}
        stroke={distColor}
        strokeWidth={5}
      />
      {remAmount !== null ? (
        <path
          d={`M${xEnd} ${yBottom - remThick / 2 - 4}v${remThick + 8}`}
          stroke={remColor}
          strokeWidth={5}
        />
      ) : null}

      {/* Left node labels */}
      <text
        x={xStart - 2}
        y={yCenter - trunk / 2 - 14}
        fontSize={narrow ? 13 : 17}
        fontWeight="700"
        fill={textPrimary}
      >
        {leftTitle}
      </text>
      <text
        x={xStart - 2}
        y={yCenter + trunk / 2 + 21}
        fontSize={narrow ? 11.5 : 15}
        fontWeight="700"
        fill={textPrimary}
      >
        {leftSub}
      </text>

      {/* Mid node labels */}
      <text
        x={xMid}
        y={yCenter - trunk / 2 - 14}
        fontSize={narrow ? 12 : 16}
        fontWeight="700"
        textAnchor="middle"
        fill={textPrimary}
      >
        {sourceShort}
      </text>
      <text
        x={xMid}
        y={yCenter + trunk / 2 + 21}
        fontSize={narrow ? 10.5 : 13}
        fontWeight="500"
        textAnchor="middle"
        fill={textMuted}
      >
        {midSub}
      </text>

      {/* Right labels */}
      {narrow ? (
        <>
          <text x={xEnd + 2} y={20} fontSize={13} fontWeight="700" textAnchor="end" fill={distColor}>
            {distLabel}
          </text>
          <text x={xEnd + 2} y={39} fontSize={11} fontWeight="500" textAnchor="end" fill={textMuted}>
            {distSub}
          </text>
          {remAmount !== null ? (
            <>
              <text x={xEnd + 2} y={176} fontSize={13} fontWeight="700" textAnchor="end" fill={remColor}>
                {remLabel}
              </text>
              <text x={xEnd + 2} y={196} fontSize={10.5} fontWeight="500" textAnchor="end" fill={textMuted}>
                {remSub}
              </text>
            </>
          ) : null}
        </>
      ) : (
        <>
          <text x={xEnd + 16} y={yTop - 3} fontSize={17} fontWeight="700" fill={distColor}>
            {distLabel}
          </text>
          <text x={xEnd + 16} y={yTop + 19} fontSize={13} fontWeight="500" fill={textMuted}>
            {distSub}
          </text>
          {remAmount !== null ? (
            <>
              <text x={xEnd + 16} y={yBottom - 4} fontSize={18} fontWeight="700" fill={remColor}>
                {remLabel}
              </text>
              <text x={xEnd + 16} y={yBottom + 18} fontSize={13} fontWeight="500" fill={textMuted}>
                {remSub}
              </text>
            </>
          ) : null}
        </>
      )}
    </svg>
  );
}

/**
 * Pure React + SVG Sankey flow chart for Phase-2 dispersal events.
 * Gracefully degrades to a 2-stage proportional summary bar when no exchange origin was seen.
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
  const hasOrigin = Boolean(
    data.sourceConfidence !== "unknown" &&
      data.exchange &&
      data.originAmount !== null &&
      data.originAmount > 0,
  );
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

      {hasOrigin ? (
        forceNarrow ? (
          <SankeySvg data={data} narrow posterMode={posterMode} />
        ) : (
          <>
            <div className="hidden sm:block">
              <SankeySvg data={data} narrow={false} posterMode={posterMode} />
            </div>
            <div className="block sm:hidden">
              <SankeySvg data={data} narrow posterMode={posterMode} />
            </div>
          </>
        )
      ) : (
        <div className="my-2.5 grid gap-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            <div
              className={`rounded-lg border-t-2 p-2.5 ${
                posterMode
                  ? "border-t-[#66baff] bg-[#101c18]"
                  : "border-t-blue-500 bg-workspace-surface"
              }`}
            >
              <div className={`text-[11px] ${mutedText}`}>已向子钱包分发</div>
              <div className={`mt-0.5 font-mono text-lg font-extrabold ${posterMode ? "text-[#66baff]" : "text-blue-600 dark:text-blue-400"}`}>
                {formatTokensZh(data.distributed)}
              </div>
              <div className={`text-[11px] ${mutedText}`}>
                {data.recipients} 个地址（7 日新地址 {data.freshRecipients}）
              </div>
            </div>
            <div
              className={`rounded-lg border-t-2 p-2.5 ${
                posterMode
                  ? "border-t-[#c1fa53] bg-[#101c18]"
                  : "border-t-accent bg-workspace-surface"
              }`}
            >
              <div className={`text-[11px] ${mutedText}`}>源地址 {data.sourceAddress ? shortHex(data.sourceAddress) : ""} 剩余</div>
              <div className={`mt-0.5 font-mono text-lg font-extrabold ${posterMode ? "text-[#c1fa53]" : "text-accent"}`}>
                {data.remaining !== null ? formatTokensZh(data.remaining) : "未知"}
              </div>
              <div className={`text-[11px] ${mutedText}`}>
                {data.usedPriorHoldings ? "动用源地址原有持仓" : "未见交易所提币来源"}
              </div>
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

/** Horizontal proportional bar chart for Phase-2 multisig withdrawals by exchange. */
export function ProbeExchangeBars({
  symbol,
  chain,
  slices,
  totalTokens,
  inferredSigner,
  posterMode = false,
}: {
  symbol: string;
  chain: ProbeSankeyData["chain"];
  slices: readonly ProbeExchangeSlice[];
  totalTokens: number | null;
  inferredSigner: boolean;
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

  return (
    <div data-probe-exchange-bars={symbol} className={containerClass}>
      <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold">
        <BarChart3 aria-hidden className={`size-3.5 ${posterMode ? "text-[#c1fa53]" : "text-accent"}`} />
        <span>各所提币分布</span>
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
                className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2.5 text-xs"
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
                    {slice.transfers !== null ? `${slice.transfers} 笔` : sharePct !== null ? `${sharePct.toFixed(0)}%` : ""}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className={`py-4 text-center text-xs ${mutedText}`}>
          合计提币 {formatTokensZh(totalTokens)}（暂无分交易所明细）
        </p>
      )}

      <div className={`mt-2.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed ${mutedText}`}>
        <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {inferredSigner
            ? "签名人当前仅按最新块状态推断，待节点补查提币区块核实；提币量不能直接等同实际买入成本。"
            : "各所提币合计按已扫描链上记录统计，仅反映资金流出交易所，无法确认买卖成本。"}
        </span>
      </div>
    </div>
  );
}

/** Compact 2-column directional summary block for Phase-1 ProbeCase items. */
export function ProbeCaseFlowSummary({ item }: { item: ProbeCase }) {
  const firstHop = item.path[0];
  const keyHop = item.path.find((row) => row.highlight) ?? item.path[item.path.length - 1];
  const borderAccent =
    item.tag === "交易所内部归集"
      ? "border-t-muted"
      : item.amountTone === "sell"
        ? "border-t-danger"
        : item.amountTone === "buy"
          ? "border-t-success"
          : "border-t-blue-500";
  const amountColor =
    item.tag === "交易所内部归集"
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
        <div className={`rounded-lg border border-line border-t-2 ${borderAccent} bg-workspace-surface px-3 py-2.5`}>
          <div className="text-[11px] font-medium text-muted">可追溯归因规模</div>
          <div className={`mt-0.5 font-mono text-lg font-extrabold tabular-nums ${amountColor}`}>
            {formatTokensZh(item.amountTokens)}
          </div>
          <div className="mt-0.5 text-[11.5px] text-muted">{formatApproxUsdZh(item.amountUsd)}</div>
        </div>
        <div className="rounded-lg border border-line border-t-2 border-t-accent bg-workspace-surface px-3 py-2.5">
          <div className="text-[11px] font-medium text-muted">关键流向路径</div>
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
