import type { ProbeChain } from "@/lib/altcoin-probe-types";
import type { OnchainEvent, OnchainProfile, OnchainSnapshot } from "@/lib/onchain-scan-types";

// 独立链上扫描 section of /alerts/probe. Server-rendered from the pushed snapshot (no client JS, no extra requests).

const CHAIN_LABELS: Record<ProbeChain, string> = { ethereum: "ETH", bsc: "BSC", base: "BASE" };
const EXPLORERS: Record<ProbeChain, string> = { ethereum: "https://etherscan.io", bsc: "https://bscscan.com", base: "https://basescan.org" };

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai",
});
const at = (ms: number | null | undefined) => (ms ? timeFormatter.format(ms) : "—");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function tokens(n: number | null | undefined) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const text = abs >= 1e8 ? `${(abs / 1e8).toFixed(2)} 亿` : abs >= 1e4 ? `${(abs / 1e4).toFixed(abs >= 1e6 ? 0 : 1)} 万` : abs.toFixed(abs >= 100 ? 0 : 2);
  return `${n < 0 ? "-" : ""}${text}`;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function AddressLink({ chain, address, label }: { chain: ProbeChain; address: string; label?: string | null }) {
  return (
    <a href={`${EXPLORERS[chain]}/address/${address}`} target="_blank" rel="noreferrer" className="font-mono text-foreground underline decoration-line underline-offset-2 hover:text-accent">
      {label ? `${label} ${short(address)}` : short(address)}
    </a>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-muted">{label}</dt>
      <dd className="break-words font-mono text-xs tabular-nums text-foreground">{value}</dd>
    </div>
  );
}

function DispersalFacts({ e }: { e: OnchainEvent }) {
  const f = e.facts;
  const checked = num(f.checked) ?? 0;
  const gas = checked ? `${f.withGas ?? 0} 有 Gas · ${f.gasTopups ?? 0} 追踪期补 Gas` : "余额尚未采集";
  const held = checked ? `${f.holding ?? 0} 个仍持有 · ${tokens(num(f.heldTokens))} 枚` : "余额尚未采集";
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
      <Fact label="首笔提币" value={f.exchange ? `${f.exchange} ${tokens(num(f.originAmount))} 枚` : "未见交易所提币（来源持仓未知）"} />
      <Fact label="已分发" value={`${f.recipients} 个地址 · ${tokens(num(f.distributed))} 枚`} />
      <Fact label="源地址剩余" value={f.remaining === null ? "未知" : `${tokens(num(f.remaining))} 枚${f.usedPriorHoldings ? "（另动用原有持仓）" : ""}`} />
      <Fact label="分发时间" value={`${at(num(f.firstLegMs))} → ${at(num(f.lastLegMs))}`} />
      <Fact label="新地址（7 日内首次收币）" value={`${f.freshRecipients} / ${f.recipients}`} />
      <Fact label="回流交易所" value={`${f.exchangeRecipients} 个地址 · ${tokens(num(f.exchangeAmount))} 枚`} />
      <Fact label="二次转出" value={`${f.secondaryRecipients} 个地址 · ${tokens(num(f.secondaryAmount))} 枚`} />
      <Fact label="子钱包 Gas" value={gas} />
      <Fact label="子钱包持币" value={held} />
      <Fact label="地址数变化" value={String(f.growth || "—")} />
      <Fact label="追踪至" value={`${at(num(f.trackUntilMs))}${f.balanceStopped ? "（余额查询已达上限，转账继续跟踪）" : ""}`} />
      {num(f.timesInterpolated) ? <Fact label="时间精度" value={`${f.timesInterpolated} 笔按区块插值`} /> : null}
    </dl>
  );
}

function MultisigFacts({ e }: { e: OnchainEvent }) {
  const f = e.facts;
  const signer = f.signerSource === "event_block" ? "按每笔提币当时的区块读取，签名人完全一致" : "节点缺当时状态：仅当前签名人相同（推断，稍后按当时区块重查）";
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
      <Fact label="交易所分布" value={String(f.byExchange ?? "—")} />
      <Fact label="签名人证据" value={signer} />
      <Fact label="归组规则" value={String(f.groupRule ?? "—")} />
      <Fact label="多签明细" value={String(f.safeList ?? "—").split("；").map((s) => s.replace(/0x[0-9a-f]{40}/, (a) => short(a))).join("；")} />
      <Fact label="当前合计余额" value={f.balance === null ? "未读取" : `${tokens(num(f.balance))} 枚（已查 ${f.balanceKnown ?? "—"} 个，${at(num(f.balanceAtMs))}）`} />
    </dl>
  );
}

function EventItem({ e }: { e: OnchainEvent }) {
  const dispersal = e.kind === "dispersal";
  return (
    <li data-onchain-event={e.kind} className="min-w-0 rounded-xl border border-line bg-workspace-surface px-3.5 py-3 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm font-extrabold text-foreground">{e.symbol}</span>
        <span className="rounded bg-workspace-surface-raised px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">{CHAIN_LABELS[e.chain]}</span>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${dispersal ? "border border-blue-500/25 bg-blue-500/12 text-blue-600 dark:text-blue-400" : "border border-success/25 bg-success-soft text-success"}`}>
          {dispersal ? "集中提币后批量分发" : "多签集中提币"}
        </span>
        {dispersal && e.facts.status === "closed" ? <span className="text-[11px] text-muted">已结束（72 小时）</span> : null}
        <span className="ml-auto font-mono text-[11px] text-muted">{at(e.firstSeenMs)} 起 · 更新 {at(e.updatedMs)}</span>
      </div>
      <p className="mt-1.5 break-words text-sm leading-snug text-foreground">{e.headline}</p>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs font-semibold text-muted hover:text-foreground">明细</summary>
        <div className="mt-2">{dispersal ? <DispersalFacts e={e} /> : <MultisigFacts e={e} />}</div>
        {dispersal && typeof e.facts.source === "string" ? (
          <p className="mt-2 text-[11px] text-muted">源地址 <AddressLink chain={e.chain} address={e.facts.source} />
            {typeof e.facts.originTx === "string" ? <> · <a className="underline" href={`${EXPLORERS[e.chain]}/tx/${e.facts.originTx}`} target="_blank" rel="noreferrer">提币交易</a></> : null}</p>
        ) : null}
      </details>
    </li>
  );
}

function ProfileTable({ rows }: { rows: OnchainProfile[] }) {
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full min-w-[720px] text-left text-xs">
        <thead className="text-[11px] text-muted">
          <tr className="border-b border-line">
            <th className="py-1.5 pr-3 font-semibold">币 / 链</th><th className="py-1.5 pr-3 font-semibold">地址</th><th className="py-1.5 pr-3 font-semibold">身份</th>
            <th className="py-1.5 pr-3 text-right font-semibold">当前持仓</th><th className="py-1.5 pr-3 text-right font-semibold">7 日净变化</th>
            <th className="py-1.5 pr-3 text-right font-semibold">90 日交易所 提 / 充</th><th className="py-1.5 font-semibold">最近活动</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line font-mono tabular-nums">
          {rows.map((p) => (
            <tr key={`${p.chain}:${p.contract}:${p.address}`}>
              <td className="py-1.5 pr-3 font-sans font-bold text-foreground">{p.symbol} <span className="font-mono text-[10px] text-muted">{CHAIN_LABELS[p.chain]}</span></td>
              <td className="py-1.5 pr-3"><AddressLink chain={p.chain} address={p.address} label={p.label} /></td>
              <td className="py-1.5 pr-3 font-sans text-muted">{p.reasons.join("、")}{p.dormantWake ? <b className="ml-1 text-warning">沉睡苏醒</b> : null}</td>
              <td className="py-1.5 pr-3 text-right text-foreground">{tokens(p.balance)}</td>
              <td className={`py-1.5 pr-3 text-right ${p.net7d > 0 ? "text-success" : p.net7d < 0 ? "text-danger" : "text-muted"}`}>{tokens(p.net7d)}</td>
              <td className="py-1.5 pr-3 text-right text-muted">{tokens(p.cexIn90d)} / {tokens(p.cexOut90d)}</td>
              <td className="py-1.5 text-muted">{at(p.lastActiveMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function OnchainScanPanel({ snapshot }: { snapshot: OnchainSnapshot | null }) {
  if (!snapshot) return null;
  const { status } = snapshot;
  const usage = status.usage;
  const profiles = [...snapshot.profiles].sort((a, b) => Math.abs(b.net7d) - Math.abs(a.net7d)).slice(0, 30);
  return (
    <section aria-label="链上独立扫描" data-onchain-scan className="mt-6 grid min-w-0 gap-3 border-t border-line pt-5">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span aria-hidden className="size-2 shrink-0 self-center rounded-full bg-blue-500" />
        <h2 className="text-base font-bold text-foreground">链上独立扫描</h2>
        <span className="text-xs text-muted">BTW · PIEVERSE · CT · O · LAB，不依赖行情触发</span>
        <span className="ml-auto font-mono text-[11px] tabular-nums text-muted">
          推送 {at(snapshot.receivedAtMs)} UTC+8 · 今日 RPC {usage.cu.toLocaleString()} / {usage.capCu.toLocaleString()} CU（≈ ${usage.usd.toFixed(3)}）{usage.monthCu !== undefined ? ` · 本月 ${usage.monthCu.toLocaleString()} CU` : ""}
        </span>
      </header>
      {snapshot.stale ? <p data-onchain-stale className="text-xs text-warning">计算节点超过 2 小时没有推送，以下为最后一次结果。</p> : null}
      {usage.breaker ? <p className="text-xs text-warning">RPC 已熔断，到 {at(usage.breaker.until)} 恢复：{usage.breaker.reason}</p> : null}
      <p className="text-[11px] text-muted">
        {status.chains.map((c) => `${CHAIN_LABELS[c.chain]} 每 ${c.intervalMin} 分钟 · ${c.mode === "alchemy" ? "Alchemy" : c.mode === "public" ? "公共节点" : c.host}${c.lagBlocks !== null ? ` · 落后 ${c.lagBlocks} 块` : ""}${c.lastError ? ` · 本轮失败：${c.lastError}` : ""}`).join("；")}
      </p>
      {status.coverage.length ? <p data-onchain-coverage className="text-[11px] text-muted">说明：{status.coverage.join("；")}</p> : null}
      {snapshot.events.length ? (
        <ul className="grid min-w-0 gap-2.5">{snapshot.events.map((e) => <EventItem key={e.id} e={e} />)}</ul>
      ) : (
        <p className="rounded-xl border border-dashed border-line bg-workspace-surface px-4 py-6 text-center text-sm text-muted">暂无进行中的拆分或多签收筹事件</p>
      )}
      {snapshot.archived > snapshot.events.length ? <p className="text-[11px] text-muted">另有 {snapshot.archived - snapshot.events.length} 条已结束事件存档 90 天（不在此展示）。</p> : null}
      {profiles.length ? (
        <div className="min-w-0 rounded-xl border border-line bg-workspace-surface p-3.5 sm:p-4">
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold text-foreground">重点地址档案</h3>
            <span className="text-[11px] text-muted">分发源、同签名人多签、大额提币与充值地址 · 保存 90 天</span>
          </div>
          <ProfileTable rows={profiles} />
        </div>
      ) : null}
    </section>
  );
}
