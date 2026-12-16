// Reusable independent on-chain scan subcomponents (health/ops details, 90-day address profiles,
// and Layer-3 audit evidence) integrated into the unified AltcoinProbePanel, plus a thin
// OnchainScanPanel wrapper for backwards compatibility.

import type { ProbeChain } from "@/lib/altcoin-probe-types";
import type { OnchainEvent, OnchainProfile, OnchainSnapshot } from "@/lib/onchain-scan-types";
import {
  CHAIN_LABELS,
  classifyDispersalSource,
  describeSubwalletOutflows,
  EXPLORER_BASES,
  formatShanghaiDateTime,
  formatTokensZh,
  parseSafeList,
  parseTxHashes,
  shortHex,
} from "@/lib/probe-board-model";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function AddressExplorerLink({
  chain,
  address,
  label,
}: {
  chain: ProbeChain;
  address: string;
  label?: string | null;
}) {
  return (
    <a
      href={`${EXPLORER_BASES[chain]}/address/${address}`}
      target="_blank"
      rel="noreferrer"
      className="font-mono text-foreground underline decoration-line underline-offset-2 transition-colors hover:text-accent"
    >
      {label ? `${label} ${shortHex(address)}` : shortHex(address)}
    </a>
  );
}

export function TxExplorerLink({
  chain,
  tx,
  label,
  eventLog = false,
}: {
  chain: ProbeChain;
  tx: string;
  label?: string;
  eventLog?: boolean;
}) {
  return (
    <a
      href={`${EXPLORER_BASES[chain]}/tx/${tx}${eventLog ? "#eventlog" : ""}`}
      target="_blank"
      rel="noreferrer"
      className="font-mono text-foreground underline decoration-line underline-offset-2 transition-colors hover:text-accent"
    >
      {label ?? shortHex(tx)}
    </a>
  );
}

function FactCell({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-muted">{label}</dt>
      <dd className="mt-0.5 break-words font-mono text-xs tabular-nums text-foreground">
        {value}
        {note ? <span className="block text-warning">{note}</span> : null}
      </dd>
    </div>
  );
}

/** Layer-3 detailed facts & clickable explorer evidence for a Phase-2 OnchainEvent. */
export function OnchainEventAuditDetails({
  event,
  profiles = [],
}: {
  event: OnchainEvent;
  profiles?: readonly OnchainProfile[];
}) {
  const f = event.facts;
  const txHashes = parseTxHashes(f);

  if (event.kind === "dispersal") {
    const sourceCheck = classifyDispersalSource(event, profiles);
    const outflows = describeSubwalletOutflows(f);
    const checked = num(f.checked) ?? 0;
    const gas = checked
      ? `${f.withGas ?? 0} 有 Gas · ${f.gasTopups ?? 0} 追踪期补 Gas`
      : "余额尚未采集";
    const held = checked
      ? `${f.holding ?? 0} 个仍持有 · ${formatTokensZh(num(f.heldTokens))}`
      : "余额尚未采集";

    const originText =
      sourceCheck.confidence === "confirmed_exchange" && sourceCheck.cleanExchange
        ? `${sourceCheck.cleanExchange} ${formatTokensZh(num(f.originAmount))}`
        : sourceCheck.confidence === "cross_chain_inferred" && sourceCheck.cleanExchange
          ? `疑似 ${sourceCheck.cleanExchange}（跨链推断） ${formatTokensZh(num(f.originAmount))}`
          : sourceCheck.confidence === "unverified_exchange" && sourceCheck.cleanExchange
            ? `标记来源 ${sourceCheck.cleanExchange}（核验等级待核实） ${formatTokensZh(num(f.originAmount))}`
            : "未见本链交易所提币（来源待核实）";

    return (
      <div className="grid gap-3">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3 lg:grid-cols-4">
          <FactCell label="提币来源" value={originText} />
          <FactCell
            label="已分发"
            value={`${f.recipients ?? 0} 个地址 · ${formatTokensZh(num(f.distributed))}`}
          />
          <FactCell
            label="源地址剩余"
            value={
              f.remaining === null
                ? "未知"
                : `${formatTokensZh(num(f.remaining))}${f.usedPriorHoldings ? "（另动用原有持仓）" : ""}`
            }
          />
          <FactCell
            label="分发窗口"
            value={`${formatShanghaiDateTime(num(f.firstLegMs))} → ${formatShanghaiDateTime(num(f.lastLegMs))}`}
          />
          <FactCell
            label="新地址（7 日内首次收币）"
            value={`${f.freshRecipients ?? 0} / ${f.recipients ?? 0}`}
          />
          {outflows.total ? (
            <>
              <FactCell label="钱包实际总转出" value={outflows.total.wallet} />
              <FactCell
                label="本批可归因上限"
                value={outflows.total.upper}
                note={outflows.uncertain ? "归因不确定" : undefined}
              />
            </>
          ) : null}
          <FactCell label="回流交易所" value={outflows.exchange.text} />
          <FactCell label="二次转出" value={outflows.secondary.text} />
          <FactCell label="子钱包 Gas" value={gas} />
          <FactCell label="子钱包持币" value={held} />
          <FactCell label="地址数变化" value={String(f.growth || "—")} />
          <FactCell
            label="追踪截止"
            value={`${formatShanghaiDateTime(num(f.trackUntilMs))}${f.balanceStopped ? "（余额查询已达上限，转账继续跟踪）" : ""}`}
          />
          {num(f.timesInterpolated) ? (
            <FactCell label="时间精度" value={`${f.timesInterpolated} 笔按区块插值`} />
          ) : null}
        </dl>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line pt-2 text-[11.5px] text-muted">
          {typeof f.source === "string" && /^0x[0-9a-fA-F]{40}$/.test(f.source) ? (
            <span>
              源地址 <AddressExplorerLink chain={event.chain} address={f.source} />
            </span>
          ) : null}
          {typeof f.originTx === "string" && /^0x[0-9a-fA-F]{64}$/.test(f.originTx) ? (
            <span>
              首笔提币 <TxExplorerLink chain={event.chain} tx={f.originTx} label={`查看交易 ${shortHex(f.originTx)}`} />
            </span>
          ) : null}
          {txHashes.filter((h) => h !== f.originTx).length > 0 ? (
            <span className="flex flex-wrap items-center gap-1.5">
              关联交易：
              {txHashes
                .filter((h) => h !== f.originTx)
                .slice(0, 8)
                .map((hash) => (
                  <TxExplorerLink key={hash} chain={event.chain} tx={hash} />
                ))}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  // Multisig audit details
  const safeEntries = parseSafeList(f);
  const signerText =
    f.signerSource === "event_block"
      ? "按每笔提币当时的区块读取，签名人完全一致"
      : "节点缺当时状态：仅当前签名人相同（按当前状态推断，稍后按当时区块重查）";

  return (
    <div className="grid gap-3">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2.5 sm:grid-cols-2">
        <FactCell label="交易所分布" value={String(f.byExchange ?? "—")} />
        <FactCell label="签名人证据" value={signerText} />
        <FactCell label="归组规则" value={String(f.groupRule ?? "—")} />
        <FactCell
          label="当前合计余额"
          value={
            f.balance === null
              ? "未读取"
              : `${formatTokensZh(num(f.balance))}（已查 ${String(f.balanceKnown ?? "—")} 个，${formatShanghaiDateTime(num(f.balanceAtMs))}）`
          }
        />
      </dl>

      {safeEntries.length > 0 ? (
        <div className="grid gap-1.5 border-t border-line pt-2">
          <div className="text-[11px] font-semibold text-muted">
            多签 Safe 地址明细（{safeEntries.length} 个）
          </div>
          <ul className="grid gap-1.5 sm:grid-cols-2">
            {safeEntries.map((safe) => (
              <li
                key={safe.address}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-workspace-surface px-2.5 py-1.5 text-xs"
              >
                <div className="flex items-center gap-1.5">
                  <AddressExplorerLink chain={event.chain} address={safe.address} />
                  {safe.thresholdText ? (
                    <span className="rounded bg-workspace-surface-raised px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
                      {safe.thresholdText}
                    </span>
                  ) : null}
                </div>
                <span className="font-mono text-[11px] text-muted">
                  {[safe.withdrawnText, safe.balanceText].filter(Boolean).join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {txHashes.length > 0 ? (
        <div className="grid gap-1 border-t border-line pt-2">
          <div className="text-[11px] font-semibold text-muted">
            链上提币交易（{txHashes.length} 笔）
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px]">
            {txHashes.slice(0, 16).map((hash) => (
              <TxExplorerLink key={hash} chain={event.chain} tx={hash} />
            ))}
            {txHashes.length > 16 ? (
              <span className="text-muted">…等共 {txHashes.length} 笔</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Responsive 90-day focus address archive:
 * - Desktop (>= md): full data table
 * - Mobile (< md): compact 2-row cards with zero horizontal overflow at 390px
 */
export function OnchainProfileList({
  rows,
  emptyText = "暂无重点地址档案",
  compact = false,
}: {
  rows: readonly OnchainProfile[];
  emptyText?: string;
  compact?: boolean;
}) {
  if (!rows.length) {
    return <p className="py-4 text-center text-xs text-muted">{emptyText}</p>;
  }

  return (
    <div className="min-w-0">
      {/* Mobile card list (< md): zero horizontal scroll */}
      <ul className="grid gap-2 md:hidden" data-profile-mobile-list>
        {rows.map((p) => (
          <li
            key={`${p.chain}:${p.contract}:${p.address}`}
            className="grid gap-1.5 rounded-lg border border-line bg-workspace-surface-raised/40 p-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-bold text-foreground">{p.symbol}</span>
                <span className="rounded bg-workspace-surface px-1.5 py-0.5 font-mono text-[10px] text-muted">
                  {CHAIN_LABELS[p.chain]}
                </span>
                <AddressExplorerLink chain={p.chain} address={p.address} label={p.label} />
              </div>
              {p.dormantWake ? (
                <span className="rounded-full border border-warning/30 bg-warning-soft px-2 py-0.5 text-[10.5px] font-bold text-warning">
                  沉睡苏醒
                </span>
              ) : null}
            </div>
            <div className="text-[11.5px] leading-snug text-muted">
              {p.reasons.join("、") || "重点观察地址"}
            </div>
            <div className="grid grid-cols-3 gap-2 border-t border-line pt-1.5 font-mono text-[11px] tabular-nums">
              <div className="min-w-0">
                <div className="font-sans text-[10px] text-muted">当前持仓</div>
                <div className="truncate font-semibold text-foreground">{formatTokensZh(p.balance, false)}</div>
              </div>
              <div className="min-w-0">
                <div className="font-sans text-[10px] text-muted">7 日净变化</div>
                <div
                  className={`truncate font-semibold ${
                    p.net7d > 0 ? "text-success" : p.net7d < 0 ? "text-danger" : "text-muted"
                  }`}
                >
                  {formatTokensZh(p.net7d, false)}
                </div>
              </div>
              <div className="min-w-0 text-right">
                <div className="font-sans text-[10px] text-muted">90 日提/充</div>
                <div className="truncate text-muted">
                  {formatTokensZh(p.cexIn90d, false)} / {formatTokensZh(p.cexOut90d, false)}
                </div>
              </div>
            </div>
          </li>
        ))}
      </ul>

      {/* Desktop table (>= md) */}
      <div className="hidden min-w-0 overflow-x-auto md:block">
        <table className="w-full text-left text-xs">
          <thead className="text-[11px] text-muted">
            <tr className="border-b border-line">
              {!compact ? <th className="py-1.5 pr-3 font-semibold">币 / 链</th> : null}
              <th className="py-1.5 pr-3 font-semibold">地址</th>
              <th className="py-1.5 pr-3 font-semibold">身份</th>
              <th className="py-1.5 pr-3 text-right font-semibold">当前持仓</th>
              <th className="py-1.5 pr-3 text-right font-semibold">7 日净变化</th>
              <th className="py-1.5 pr-3 text-right font-semibold">90 日交易所 提 / 充</th>
              <th className="py-1.5 text-right font-semibold">最近活动</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line font-mono tabular-nums">
            {rows.map((p) => (
              <tr key={`${p.chain}:${p.contract}:${p.address}`}>
                {!compact ? (
                  <td className="py-2 pr-3 font-sans font-bold text-foreground whitespace-nowrap">
                    {p.symbol}{" "}
                    <span className="font-mono text-[10px] text-muted">{CHAIN_LABELS[p.chain]}</span>
                  </td>
                ) : null}
                <td className="py-2 pr-3 whitespace-nowrap">
                  <AddressExplorerLink chain={p.chain} address={p.address} label={p.label} />
                </td>
                <td className="py-2 pr-3 font-sans text-muted">
                  {p.reasons.join("、")}
                  {p.dormantWake ? (
                    <span className="ml-1.5 rounded-full border border-warning/30 bg-warning-soft px-1.5 py-0.5 text-[10.5px] font-bold text-warning">
                      沉睡苏醒
                    </span>
                  ) : null}
                </td>
                <td className="py-2 pr-3 text-right text-foreground whitespace-nowrap">
                  {formatTokensZh(p.balance, false)}
                </td>
                <td
                  className={`py-2 pr-3 text-right whitespace-nowrap ${
                    p.net7d > 0 ? "text-success" : p.net7d < 0 ? "text-danger" : "text-muted"
                  }`}
                >
                  {formatTokensZh(p.net7d, false)}
                </td>
                <td className="py-2 pr-3 text-right text-muted whitespace-nowrap">
                  {formatTokensZh(p.cexIn90d, false)} / {formatTokensZh(p.cexOut90d, false)}
                </td>
                <td className="py-2 text-right text-muted whitespace-nowrap">
                  {formatShanghaiDateTime(p.lastActiveMs)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Compact operational status & coverage drawer contents for the independent scanner. */
export function OnchainHealthDetails({ snapshot }: { snapshot: OnchainSnapshot }) {
  const { status } = snapshot;
  const usage = status.usage;
  return (
    <div data-onchain-scan className="grid min-w-0 gap-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-foreground">
          链上独立扫描运行状态（BTW · PIEVERSE · CT · O · LAB）
        </div>
        <span className="font-mono text-[11px] tabular-nums text-muted">
          推送 {formatShanghaiDateTime(snapshot.receivedAtMs)} UTC+8 · 今日 RPC{" "}
          {usage.cu.toLocaleString("en-US")} / {usage.capCu.toLocaleString("en-US")} CU（≈ $
          {usage.usd.toFixed(3)}）
          {usage.monthCu !== undefined ? ` · 本月 ${usage.monthCu.toLocaleString("en-US")} CU` : ""}
        </span>
      </div>

      {snapshot.stale ? (
        <p data-onchain-stale className="text-xs font-medium text-warning">
          计算节点超过 2 小时没有推送，以下为最后一次结果。
        </p>
      ) : null}

      {usage.breaker ? (
        <p className="text-xs font-medium text-warning">
          RPC 已熔断，到 {formatShanghaiDateTime(usage.breaker.until)} 恢复：{usage.breaker.reason}
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
        {status.chains.map((c) => (
          <div
            key={c.chain}
            className="rounded-lg border border-line bg-workspace-surface px-2.5 py-1.5 text-[11.5px]"
          >
            <div className="flex items-center justify-between gap-2 font-semibold text-foreground">
              <span>{CHAIN_LABELS[c.chain]}</span>
              <span className="font-mono text-[10.5px] font-normal text-muted">
                每 {c.intervalMin}m · {c.mode === "alchemy" ? "Alchemy" : c.mode === "public" ? "公共节点" : c.host}
              </span>
            </div>
            <div className="mt-0.5 text-[11px] text-muted">
              {c.lagBlocks !== null ? `落后 ${c.lagBlocks} 块` : "区块游标待同步"}
              {c.lastError ? <span className="text-warning"> · 失败：{c.lastError}</span> : null}
            </div>
          </div>
        ))}
      </div>

      {status.coverage.length > 0 ? (
        <p data-onchain-coverage className="text-[11px] leading-relaxed text-muted">
          覆盖说明：{status.coverage.join("；")}
        </p>
      ) : null}

      {snapshot.archived > snapshot.events.length ? (
        <p className="text-[11px] text-muted">
          另有 {snapshot.archived - snapshot.events.length} 条已结束事件存档 90 天（不占主列表）。
        </p>
      ) : null}
    </div>
  );
}

/**
 * Standalone backwards-compatible wrapper (used if anything renders OnchainScanPanel directly).
 * The primary /alerts/probe page merges Phase-2 events directly into AltcoinProbePanel.
 */
export function OnchainScanPanel({ snapshot }: { snapshot: OnchainSnapshot | null }) {
  if (!snapshot) return null;
  const profiles = [...snapshot.profiles]
    .sort((a, b) => Math.abs(b.net7d) - Math.abs(a.net7d))
    .slice(0, 30);

  return (
    <section
      aria-label="链上独立扫描"
      className="mt-6 grid min-w-0 gap-3 border-t border-line pt-5"
    >
      <div className="rounded-xl border border-line bg-workspace-surface p-3.5 sm:p-4">
        <OnchainHealthDetails snapshot={snapshot} />
      </div>
      {profiles.length > 0 ? (
        <div className="min-w-0 rounded-xl border border-line bg-workspace-surface p-3.5 sm:p-4">
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-foreground">重点地址档案</h3>
            <span className="text-[11px] text-muted">分发源、同签名人多签、大额提币与充值地址 · 保存 90 天</span>
          </div>
          <OnchainProfileList rows={profiles} />
        </div>
      ) : null}
    </section>
  );
}
