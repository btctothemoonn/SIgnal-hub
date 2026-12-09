"use client";

// 重点监控币: due diligence, market + derivatives, supply and unlocks, top holders and large on-chain transfers.
import { changeForSgtDay } from "@/lib/sgt-day";
import { useSgtDayStart } from "./use-sgt-day";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FreshnessBadge, useNow } from "@/components/market-context";
import { WatchCoinChart } from "@/components/watch-coin-chart";
import { KIND_LABEL } from "@/lib/watch-coin-flows";
import { PUSH_KINDS } from "@/lib/watch-coin-push";
import type { PartyView, TransferView, WatchCoinView } from "@/lib/watch-coin-view";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const REFRESH_MS = 60_000;

const dateTime = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });
const dateOnly = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Asia/Shanghai" });

function compact(value: number | null | undefined, digits = 2) {
  if (value == null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${(value / 1e8).toFixed(digits)} 亿`;
  if (abs >= 1e4) return `${(value / 1e4).toFixed(abs >= 1e6 ? 0 : 1)} 万`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
}
const usd = (value: number | null | undefined) => (value == null || !Number.isFinite(value) ? "—" : `$${compact(value)}`);
const price = (value: number | null | undefined) => (value == null || !Number.isFinite(value) ? "—" : `$${value.toLocaleString("en-US", { maximumFractionDigits: value >= 10 ? 2 : 4 })}`);
const pct = (value: number | null | undefined, digits = 1, signed = true) =>
  value == null || !Number.isFinite(value) ? "—" : `${signed && value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
const tone = (value: number | null | undefined) => (value == null || !Number.isFinite(value) || value === 0 ? "text-muted" : value > 0 ? "text-success" : "text-danger");
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

function countdown(ms: number) {
  if (ms <= 0) return "进行中";
  const days = Math.floor(ms / DAY_MS);
  const hours = Math.floor((ms % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
  return days > 0 ? `${days} 天 ${hours} 小时` : `${hours} 小时 ${minutes} 分`;
}

function Section({ title, aside, children, id }: { title: string; aside?: ReactNode; children: ReactNode; id: string }) {
  return (
    <section data-watch-section={id} className="min-w-0 rounded-xl bg-workspace-surface p-3 sm:p-4">
      <header className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-sm font-bold text-foreground">{title}</h2>
        {aside ? <div className="text-[11px] text-muted">{aside}</div> : null}
      </header>
      {children}
    </section>
  );
}

function Stat({ label, value, sub, valueClass = "" }: { label: string; value: ReactNode; sub?: ReactNode; valueClass?: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-workspace-surface-raised px-3 py-2">
      <div className="text-[11px] font-semibold text-muted">{label}</div>
      <div className={`font-mono text-base font-extrabold tabular-nums text-foreground ${valueClass}`}>{value}</div>
      {sub ? <div className="mt-0.5 text-[11.5px] leading-snug text-muted">{sub}</div> : null}
    </div>
  );
}

function Party({ party, explorer }: { party: PartyView; explorer: string }) {
  return (
    <a href={`${explorer}/address/${party.address}`} target="_blank" rel="noreferrer" title={party.basis ? `${party.address}\n${party.basis}` : party.address}
      className="inline-flex max-w-full items-center gap-1 truncate hover:underline">
      {party.label ? <span className={party.role === "exchange" ? "font-semibold text-info" : party.role === "dex" ? "text-muted" : "font-semibold text-warning"}>{party.label}</span> : null}
      <span className="font-mono text-[11px] text-muted">{short(party.address)}</span>
    </a>
  );
}

/** Small inline line chart for one 5-minute series. */
function Spark({ values, className = "text-info" }: { values: (number | null)[]; className?: string }) {
  const points = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null && Number.isFinite(p[1]));
  if (points.length < 2) return <div className="h-8 text-[11px] text-muted">数据积累中</div>;
  const ys = points.map(p => p[1]);
  const min = Math.min(...ys), max = Math.max(...ys);
  const span = max - min || 1;
  const width = values.length - 1 || 1;
  const d = points.map(([x, y], i) => `${i ? "L" : "M"}${((x / width) * 100).toFixed(2)},${(28 - ((y - min) / span) * 26).toFixed(2)}`).join(" ");
  return (
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className={`h-8 w-full ${className}`} aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Daily net flow into exchanges (bars, red = in) with the running total since the first day (line). */
function DailyFlows({ days }: { days: WatchCoinView["daily"] }) {
  if (days.length < 2) return <p className="text-sm text-muted">数据积累中</p>;
  const nets = days.map(d => d.exIn - d.exOut);
  const cumulative = nets.reduce<number[]>((sums, net) => [...sums, (sums.at(-1) ?? 0) + net], []);
  const maxBar = Math.max(1, ...nets.map(Math.abs));
  const lo = Math.min(0, ...cumulative), hi = Math.max(0, ...cumulative);
  const width = 100, height = 40;
  const x = (i: number) => (i + 0.5) * (width / days.length);
  const y = (v: number) => height - ((v - lo) / Math.max(1, hi - lo)) * height;
  const line = cumulative.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join("");
  return (
    <div>
      <div className="relative h-32">
        <div className="absolute inset-0 flex items-center gap-px">
          {days.map((d, i) => (
            <div key={d.dayMs} className="flex h-full min-w-0 flex-1 flex-col justify-center"
              title={`${dateOnly.format(d.dayMs)}\n充值 ${compact(d.exIn)} · 提币 ${compact(d.exOut)} · 净 ${compact(nets[i])}\n累计净流入 ${compact(cumulative[i])}`}>
              <div className="flex h-1/2 items-end">{nets[i] > 0 ? <div className="w-full bg-danger/60" style={{ height: `${(100 * nets[i]) / maxBar}%` }} /> : null}</div>
              <div className="flex h-1/2 items-start">{nets[i] < 0 ? <div className="w-full bg-success/60" style={{ height: `${(-100 * nets[i]) / maxBar}%` }} /> : null}</div>
            </div>
          ))}
        </div>
        <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="pointer-events-none absolute inset-0 h-full w-full text-info" aria-hidden>
          <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10.5px] text-muted">
        <span>{dateOnly.format(days[0].dayMs)}</span>
        <span>累计净流入 <b className={tone(-cumulative.at(-1)!)}>{compact(cumulative.at(-1))}</b> 枚</span>
        <span>{dateOnly.format(days.at(-1)!.dayMs)}</span>
      </div>
    </div>
  );
}

const KIND_FILTERS = [
  { key: "all", label: "全部" },
  { key: "pressure", label: "抛压相关" },
  { key: "exchange", label: "交易所充提" },
  { key: "project", label: "项目方/解锁" },
] as const;
type KindFilter = (typeof KIND_FILTERS)[number]["key"];

function matches(filter: KindFilter, t: TransferView) {
  if (filter === "all") return true;
  if (filter === "pressure") return t.bearish;
  if (filter === "exchange") return ["deposit", "deposit_via", "withdraw", "project_deposit"].includes(t.kind);
  return ["unlock", "project_deposit", "project_out"].includes(t.kind);
}

export function WatchCoinPage({ initialData }: { initialData: WatchCoinView }) {
  const [data, setData] = useState(initialData);
  const [filter, setFilter] = useState<KindFilter>("all");
  const nowMs = useNow(30_000, initialData.generatedAt);
  // Today's change turns to — exactly at 00:00 SGT, without waiting for the next poll.
  const sgtDayStart = useSgtDayStart();

  useEffect(() => {
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const response = await fetch(`/api/watch-coin?coin=${encodeURIComponent(initialData.coin.symbol)}`, { cache: "no-store" });
        if (response.ok && !cancelled) setData(await response.json() as WatchCoinView);
      } catch { /* keep the last data; the freshness badges show the age */ }
    }, REFRESH_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [initialData.coin.symbol]);

  const { coin, market, bithumb, supply, unlocks, flows, holders, tvl } = data;
  const safes = data.lockups.value?.filter(l => l.kind === "safe") ?? [];
  const contractLockups = data.lockups.value?.filter(l => l.kind !== "safe") ?? [];
  const m = market.value;
  const b = bithumb.value;
  const dd = coin.diligence;
  const explorer = coin.explorer;
  const unlockTimes = useMemo(() => unlocks.past.map(e => e.atMs), [unlocks.past]);
  const transfers = data.transfers.filter(t => matches(filter, t));
  const points = data.points;
  const maxFlow = Math.max(1, ...flows.hours.map(h => Math.max(h.exIn, h.exOut)));

  return (
    <div className="grid gap-3" data-watch-coin={coin.symbol}>
      {/* Header: the numbers to glance at first. */}
      <section className="rounded-xl bg-workspace-surface p-3 sm:p-4" data-watch-section="header">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h1 className="text-lg font-extrabold text-foreground">{coin.symbol}</h1>
            <span className="text-sm text-muted">{coin.name} · {coin.chainName}</span>
            {data.coins.length > 1 ? (
              <nav className="flex flex-wrap gap-1" aria-label="切换重点币" data-watch-coins>
                {data.coins.map(c => (
                  <a key={c.symbol} href={`/watch?coin=${c.symbol}`}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${c.symbol === coin.symbol ? "bg-brand text-brand-contrast" : "bg-workspace-surface-raised text-muted hover:text-foreground"}`}>{c.symbol}</a>
                ))}
              </nav>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted">
            <FreshnessBadge label="行情" atMs={market.okAt} nowMs={nowMs} warnMs={10 * MINUTE_MS} staleMs={30 * MINUTE_MS} failed={Boolean(market.error)} />
            <FreshnessBadge label="链上" atMs={data.chain.okAt} nowMs={nowMs} warnMs={10 * MINUTE_MS} staleMs={30 * MINUTE_MS} failed={Boolean(data.chain.error)} />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Binance 永续" value={price(m?.price)} sub={<><span title="从新加坡时间（UTC+8）0 点起算">今日</span> <b className={tone(changeForSgtDay(m?.changeDayPct, m?.changeDayStartMs, sgtDayStart))}>{pct(changeForSgtDay(m?.changeDayPct, m?.changeDayStartMs, sgtDayStart))}</b> · 成交 {usd(m?.quoteVolume24h)}</>} />
          <Stat label="未平仓量 OI" value={usd(m?.oiUsd)} sub={m?.cmcCirculating ? `CMC 流通 ${compact(m.cmcCirculating)}` : undefined} />
          <Stat label="资金费率" value={m?.funding == null ? "—" : `${(m.funding * 100).toFixed(4)}%`} valueClass={tone(m?.funding == null ? null : -m.funding)}
            sub={m?.nextFundingAt ? `下次结算 ${dateTime.format(m.nextFundingAt)}` : undefined} />
          <Stat label="多空人数比" value={m?.globalLongShort?.toFixed(2) ?? "—"}
            sub={m?.globalLongPct == null ? undefined : <>做多 {m.globalLongPct.toFixed(0)}% · 大户持仓比 {m.topLongShort?.toFixed(2) ?? "—"} · 主动买卖比 {m.takerBuySell?.toFixed(2) ?? "—"}</>} />
          <Stat label="Bithumb 韩元溢价" value={pct(b?.premiumPct, 2)} valueClass={tone(b?.premiumPct)}
            sub={b ? <>₩{b.krwPrice.toLocaleString("en-US")} · 24h 成交 {usd(b.volume24hUsd)}</> : bithumb.error ? "Bithumb 暂不可用" : undefined} />
          <Stat label="流通市值 / FDV" value={usd(supply.marketCap)} sub={<>FDV {usd(supply.fdv)}{supply.fdvToTvl ? <> · TVL 的 <b className="text-danger">{compact(supply.fdvToTvl, 0)}</b> 倍</> : null}</>} />
        </div>
        {data.lockups.claimable ? (
          <div className="mt-2 rounded-lg bg-danger-soft px-3 py-2 text-[12.5px] text-danger" data-watch-claimable>
            <b>已解锁未领取 {compact(data.lockups.claimable)} 枚（{usd(m?.price ? m.price * data.lockups.claimable : null)}）</b>
            ：以太坊锁仓里已到期、项目方还没领的份额，随时可以一次性领出并跨链到 BSC。
          </div>
        ) : null}
        {data.position ? (() => {
          const p = data.position;
          const mark = m?.price ?? p.markPrice;
          const liqRoom = p.liquidationPrice > 0 ? (p.side === "SHORT" ? 100 * (p.liquidationPrice / mark - 1) : 100 * (1 - p.liquidationPrice / mark)) : null;
          return (
            <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg bg-workspace-surface-raised px-3 py-2 text-[12.5px]" data-watch-position>
              <b className={p.side === "SHORT" ? "text-danger" : "text-success"}>我的仓位 · {p.side === "SHORT" ? "空" : "多"} {compact(Math.abs(p.amount))} 枚 · {p.leverage}x</b>
              <span className="text-muted">开仓 {price(p.entryPrice)} · 现价 {price(mark)}</span>
              <span className="text-muted">强平 {price(p.liquidationPrice || null)}{liqRoom !== null ? <>（距离 <b className={liqRoom < 15 ? "text-danger" : "text-foreground"}>{liqRoom.toFixed(1)}%</b>）</> : null}</span>
              <span className={tone(p.unrealizedPnl)}>浮动盈亏 {usd(p.unrealizedPnl)}</span>
              <a href="/holding" className="text-info hover:underline">止损与风险 →</a>
            </div>
          );
        })() : null}
      </section>

      <Section id="history" title={`交易所资金流 · 近 ${data.history?.days ?? 90} 天（按天）`}
        aside={data.history
          ? data.history.status === "done"
            ? `已补齐${data.history.coveredFromMs ? `（${dateOnly.format(data.history.coveredFromMs)} 起）` : ""}`
            : `历史补抓中 ${data.history.progressPct.toFixed(0)}%${data.history.coveredFromMs ? ` · 已到 ${dateOnly.format(data.history.coveredFromMs)}` : ""}`
          : "只有上线后的数据（未配置归档节点）"}>
        <DailyFlows days={data.daily} />
        <p className="mt-2 text-[11.5px] text-muted">
          柱子 = 每天净流入交易所（红：流入，偏抛压；绿：流出）；蓝线 = 窗口内的累计净流入。按 UTC 日统计，单位：枚。更早的只补了项目方、Safe、跨链合约的转账（见「项目方与跨链记录」）。
        </p>
        {data.topDeposits.length ? (
          <div className="mt-3 overflow-x-auto">
            <h3 className="mb-1 text-[12px] font-semibold text-muted">窗口内最大的充值（含疑似充值、项目方充值）</h3>
            <table className="w-full min-w-[560px] text-left text-[12.5px]">
              <thead className="text-[11px] text-muted"><tr><th className="py-1">时间</th><th>类型</th><th className="text-right">数量</th><th className="text-right">当时价值</th><th className="pl-4">从</th><th className="pl-3">到</th></tr></thead>
              <tbody>
                {data.topDeposits.map(t => (
                  <tr key={`${t.tx}-${t.amount}`} className="border-t border-workspace-line-strong">
                    <td className="py-1.5 font-mono text-[11.5px]"><a href={`${explorer}/tx/${t.tx}`} target="_blank" rel="noreferrer" className="hover:underline">{dateOnly.format(t.atMs)}</a></td>
                    <td className="font-semibold text-danger">{t.kindLabel}{t.viaExchange ? ` → ${t.viaExchange}` : ""}</td>
                    <td className="text-right font-mono tabular-nums">{compact(t.amount)}</td>
                    <td className="text-right font-mono tabular-nums">{usd(t.usd)}</td>
                    <td className="max-w-[220px] pl-4"><Party party={t.from} explorer={explorer} /></td>
                    <td className="max-w-[220px] pl-3"><Party party={t.to} explorer={explorer} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-1 text-[11px] text-muted">历史转账按当时 DEX 主池（BTW/USDT）的链上价格估值，每批（约几小时）取一个价格。</p>
          </div>
        ) : null}
      </Section>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Section id="chart" title="1 小时 K 线 · 近 14 天" aside="黄色箭头 = 月度解锁">
          {m?.klines.length ? <WatchCoinChart klines={m.klines} unlockTimes={unlockTimes} /> : <p className="text-sm text-muted">等待行情数据</p>}
          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            {([
              ["OI（美元）", points.map(p => p.oiUsd), "text-info"],
              ["资金费率", points.map(p => p.funding), "text-warning"],
              ["多空人数比", points.map(p => p.globalLongShort), "text-success"],
              ["韩元溢价", points.map(p => p.premiumPct), "text-danger"],
            ] as const).map(([label, values, color]) => (
              <div key={label} className="rounded-lg bg-workspace-surface-raised px-2 py-1.5">
                <div className="text-[11px] font-semibold text-muted">{label} · 7 天</div>
                <Spark values={[...values]} className={color} />
              </div>
            ))}
          </div>
        </Section>

        <Section id="unlocks" title="解锁" aside="数据依据：以太坊锁仓合约，每 5 分钟读取">
          {unlocks.next ? (
            <div className="rounded-lg bg-warning-soft p-3">
              <div className="text-[11px] font-semibold text-warning">下一次解锁 · {dateTime.format(unlocks.next.atMs)}（北京时间）· 累积到锁仓，项目方领取后才会流出</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
                <span className="font-mono text-2xl font-extrabold tabular-nums text-foreground">{countdown(unlocks.next.atMs - nowMs)}</span>
                <span className="text-sm text-foreground">{compact(unlocks.next.amount)} 枚 · {usd(unlocks.next.usd)}</span>
              </div>
              <div className="mt-1 text-[12px] text-muted">
                占链上流通 {pct(unlocks.next.pctOfCirculating, 1, false)} · 占真实流通 {pct(unlocks.next.pctOfFloat, 1, false)}
                {unlocks.next.volumeDays != null ? <> · 约等于 {(unlocks.next.volumeDays * 24).toFixed(1)} 小时的合约成交量</> : null}
                <br />{unlocks.next.parts.map(p => `${p.label} ${compact(p.amount)}`).join(" ＋ ")}
              </div>
            </div>
          ) : <p className="text-sm text-muted">没有待解锁份额</p>}
          <div className="mt-2 grid grid-cols-3 gap-2">
            {unlocks.window.map(w => <Stat key={w.days} label={`未来 ${w.days} 天`} value={compact(w.amount)} sub="枚" />)}
          </div>
          {safes.length ? (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left text-[12.5px]" data-watch-safes>
                <thead className="text-[11px] text-muted"><tr><th className="py-1">{coin.wording.locked}</th><th className="text-right">余额</th></tr></thead>
                <tbody>
                  {safes.map(l => (
                    <tr key={l.key} className="border-t border-workspace-line-strong">
                      <td className="py-1.5"><a href={`${data.lockups.explorer}/address/${l.address}`} target="_blank" rel="noreferrer" className="font-semibold text-foreground hover:underline">{l.label}</a></td>
                      <td className="text-right font-mono tabular-nums">{compact(l.balance)}</td>
                    </tr>
                  ))}
                  <tr className="border-t border-workspace-line-strong font-semibold"><td className="py-1.5">合计</td><td className="text-right font-mono tabular-nums">{compact(safes.reduce((sum, l) => sum + l.balance, 0))}</td></tr>
                </tbody>
              </table>
            </div>
          ) : null}
          {contractLockups.length ? (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[520px] text-left text-[12.5px]" data-watch-lockups>
                <thead className="text-[11px] text-muted"><tr><th className="py-1">以太坊锁仓</th><th className="text-right">每月</th><th className="text-right">已领取</th><th className="text-right">可领未领</th><th className="text-right">仍锁定</th></tr></thead>
                <tbody>
                  {contractLockups.map(l => (
                    <tr key={l.key} className="border-t border-workspace-line-strong">
                      <td className="py-1.5"><a href={`${data.lockups.explorer}/address/${l.address}`} target="_blank" rel="noreferrer" className="font-semibold text-foreground hover:underline">{l.label}</a>
                        <span className="ml-1 text-[11px] text-muted">{l.firstMonth} 起 {l.count} 期</span></td>
                      <td className="text-right font-mono tabular-nums">{compact(l.monthly)}</td>
                      <td className="text-right font-mono tabular-nums">{compact(l.withdrawn)}</td>
                      <td className={`text-right font-mono tabular-nums ${l.available > 0 ? "font-bold text-danger" : ""}`}>{compact(l.available)}</td>
                      <td className="text-right font-mono tabular-nums">{compact(l.balance - l.available)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <div className={`mt-2 rounded-lg px-3 py-2 text-[12px] ${unlocks.check.status === "match" ? "bg-success-soft text-success" : unlocks.check.status === "mismatch" ? "bg-danger-soft text-danger" : "bg-workspace-surface-raised text-muted"}`}>
            {unlocks.check.status === "match" ? "链上核对一致：各锁仓的「已领取＋可领」等于时间表到今天应解锁的数量。"
              : unlocks.check.status === "mismatch" ? `链上核对不一致：锁仓合约与时间表相差 ${compact(unlocks.check.gap)} 枚，可能有人改了参数或提前提走，时间表需要更新。`
                : safes.length ? "这些是多签 Safe，没有领取记录可以和时间表核对：时间表到期不代表币会流出，Safe 转出 ≥ " + compact(coin.thresholds.vaultOutTokens) + " 枚就推送。"
                  : "等待以太坊锁仓数据"}
          </div>
          <details className="mt-2 text-[12px]">
            <summary className="cursor-pointer font-semibold text-foreground">时间表（接下来 18 次 · 已发生 {unlocks.past.length} 次）</summary>
            <table className="mt-2 w-full text-left">
              <thead className="text-muted"><tr><th className="py-1">日期</th><th>数量</th><th>构成</th></tr></thead>
              <tbody>
                {unlocks.upcoming.map(e => (
                  <tr key={e.atMs} className="border-t border-workspace-line-strong">
                    <td className="py-1 font-mono">{dateOnly.format(e.atMs)}</td>
                    <td className="font-mono">{compact(e.amount)}</td>
                    <td className="text-muted">{e.parts.map(p => p.label).join("＋")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="mt-2 space-y-1 text-muted">
              {unlocks.tranches.map(t => <li key={t.key}><b className="text-foreground">{t.label}</b>：{t.basis}</li>)}
            </ul>
          </details>
        </Section>
      </div>

      <div className="grid gap-3 xl:grid-cols-2">
        <Section id="supply" title="筹码与估值" aside={tvl.value ? <>TVL 来自 DefiLlama · <FreshnessBadge label="" atMs={tvl.okAt} nowMs={nowMs} warnMs={12 * HOUR_MS} staleMs={2 * DAY_MS} /></> : null}>
          {supply.vestingBalance !== null ? (
            <>
              <div className="flex h-4 w-full overflow-hidden rounded-full" aria-label="供应分布">
                {([
                  [supply.vestingBalance, "bg-muted/60", coin.wording.locked],
                  [supply.treasuryBalance, "bg-info", "Safe 多签"],
                  [supply.projectBalance, "bg-warning", "项目方已解锁未卖"],
                  [supply.float, "bg-success", "真实流通"],
                ] as const).map(([value, color, label]) => value ? (
                  <div key={label} className={color} style={{ width: `${(100 * value) / coin.totalSupply}%` }} title={`${label} ${compact(value)}`} />
                ) : null)}
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Stat label={coin.wording.locked} value={pct((100 * supply.vestingBalance) / coin.totalSupply, 1, false)} sub={`${compact(supply.vestingBalance)} 枚${coin.vestingContract ? "（含可领未领）" : ""}`} />
                <Stat label="Safe 多签" value={supply.treasuryBalance === null ? "—" : pct((100 * supply.treasuryBalance) / coin.totalSupply, 1, false)} sub={`${compact(supply.treasuryBalance)} 枚`} />
                <Stat label="项目方已解锁未卖" value={supply.projectBalance === null ? "—" : pct((100 * supply.projectBalance) / coin.totalSupply, 1, false)} sub={`${compact(supply.projectBalance)} 枚`} />
                <Stat label="真实流通" value={supply.float === null ? "—" : pct((100 * supply.float) / coin.totalSupply, 1, false)} sub={<>{compact(supply.float)} 枚 · 市值 {usd(supply.floatCap)}</>} valueClass="text-success" />
              </div>
              <p className="mt-2 text-[11.5px] text-muted">
                {coin.wording.supplyNote} = {compact(supply.circulating)} 枚；真实流通再扣掉项目方和 Safe 多签。
                {tvl.value ? <> TVL {usd(tvl.value.tvl)}。</> : null}
              </p>
            </>
          ) : <p className="text-sm text-muted">等待链上余额</p>}
        </Section>

        <Section id="flows" title="交易所链上资金流 · 近 72 小时" aside={flows.trackedSince ? `从 ${dateTime.format(flows.trackedSince)} 开始统计` : "统计中"}>
          <div className="grid grid-cols-3 gap-2">
            <Stat label="24h 充值" value={compact(flows.last24h.exIn)} sub="枚 · 进交易所" />
            <Stat label="24h 提币" value={compact(flows.last24h.exOut)} sub="枚 · 出交易所" />
            <Stat label="24h 净流入" value={compact(flows.last24h.net)} valueClass={tone(-flows.last24h.net)} sub={flows.last24h.net > 0 ? "净流入交易所（偏抛压）" : "净流出交易所"} />
          </div>
          <div className="mt-3 flex h-24 items-center gap-px" aria-label="每小时充值（上）与提币（下）">
            {flows.hours.map(h => (
              <div key={h.hourMs} className="flex h-full min-w-0 flex-1 flex-col justify-center" title={`${dateTime.format(h.hourMs)}\n充值 ${compact(h.exIn)} · 提币 ${compact(h.exOut)}`}>
                <div className="flex h-1/2 items-end"><div className="w-full bg-danger/70" style={{ height: `${(100 * h.exIn) / maxFlow}%` }} /></div>
                <div className="flex h-1/2 items-start"><div className="w-full bg-success/70" style={{ height: `${(100 * h.exOut) / maxFlow}%` }} /></div>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11.5px] text-muted">
            红柱 = 充值进交易所，绿柱 = 从交易所提出。只统计 BSC 链上；Binance 合约和 Bithumb 内部成交不上链，看不到。
            DEX 24h 买 {compact(flows.last24h.dexBuy)} / 卖 {compact(flows.last24h.dexSell)} 枚。
            {data.chain.gaps.length ? <b className="text-warning"> 近 30 天有 {data.chain.gaps.length} 段链上数据缺口（采集中断超过节点保留期）。</b> : null}
          </p>
        </Section>
      </div>

      <div className="grid gap-3 xl:grid-cols-2">
        <Section id="reserves" title="交易所储备（热钱包余额）" aside={`${data.reserves.byExchange.length} 家 · 近 30 天`}>
          {data.reserves.total !== null ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                <Stat label="热钱包合计" value={compact(data.reserves.total)} sub={`枚 · 占总量 ${pct((100 * data.reserves.total) / coin.totalSupply, 1, false)}`} />
                <Stat label="24h 变化" value={data.reserves.change24h === null ? "—" : `${data.reserves.change24h >= 0 ? "+" : ""}${compact(data.reserves.change24h)}`}
                  valueClass={tone(data.reserves.change24h === null ? null : -data.reserves.change24h)} sub={data.reserves.change24h === null ? "满 24 小时后显示" : data.reserves.change24h > 0 ? "流入交易所（偏抛压）" : "流出交易所"} />
              </div>
              <div className="mt-2 rounded-lg bg-workspace-surface-raised px-2 py-1.5">
                <Spark values={data.reserves.series.map(r => r.total)} className="text-danger" />
              </div>
              <table className="mt-2 w-full text-left text-[12.5px]">
                <thead className="text-[11px] text-muted"><tr><th className="py-1">交易所</th><th className="text-right">余额</th><th className="text-right">24h</th></tr></thead>
                <tbody>
                  {data.reserves.byExchange.slice(0, 8).map(r => (
                    <tr key={r.label} className="border-t border-workspace-line-strong">
                      <td className="py-1">{r.label}</td>
                      <td className="text-right font-mono tabular-nums">{compact(r.amount)}</td>
                      <td className={`text-right font-mono tabular-nums ${tone(r.change24h === null ? null : -r.change24h)}`}>{r.change24h === null ? "—" : `${r.change24h >= 0 ? "+" : ""}${compact(r.change24h)}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-1 text-[11px] text-muted">只算 BSC 上已识别的热钱包（BscScan 标签＋自动识别）。热钱包只留周转用的币，交易所的大头在用户充值地址和冷钱包里，链上认不全，所以这个数远小于交易所实际持有量。只看变化方向；资金进出交易所以上面的净流入为准。Binance 合约账户里的币不在链上，看不到。</p>
            </>
          ) : <p className="text-sm text-muted">等待第一次读取</p>}
        </Section>

        <Section id="project-moves" title="项目方与跨链记录" aside="TGE 以来 · 项目地址、Safe、跨链转入">
          {data.projectMoves.length ? (
            <div className="max-h-80 overflow-auto">
              <table className="w-full min-w-[480px] text-left text-[12.5px]">
                <thead className="sticky top-0 bg-workspace-surface text-[11px] text-muted"><tr><th className="py-1">日期</th><th>类型</th><th className="text-right">数量</th><th className="pl-3">到</th></tr></thead>
                <tbody>
                  {data.projectMoves.map(t => (
                    <tr key={`${t.tx}-${t.amount}`} className="border-t border-workspace-line-strong">
                      <td className="py-1 font-mono text-[11.5px]"><a href={`${explorer}/tx/${t.tx}`} target="_blank" rel="noreferrer" className="hover:underline">{dateOnly.format(t.atMs)}</a></td>
                      <td className={t.kind === "project_deposit" ? "font-semibold text-danger" : "text-muted"}>{t.kindLabel}</td>
                      <td className="text-right font-mono tabular-nums">{compact(t.amount)}</td>
                      <td className="max-w-[220px] pl-3"><Party party={t.to} explorer={explorer} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="text-sm text-muted">{data.history?.status === "done" ? "没有记录" : "历史补抓完成后显示"}</p>}
          <p className="mt-1 text-[11px] text-muted">领取的锁仓份额先在以太坊领出，再经跨链合约转入 BSC 的项目地址；项目地址往交易所转币是最直接的抛压信号。</p>
        </Section>
      </div>

      <Section id="transfers" title={`链上大额转账 · ≥ ${usd(coin.thresholds.largeUsd)} · 近 7 天`}
        aside={<div className="flex flex-wrap gap-1">{KIND_FILTERS.map(f => (
          <button key={f.key} type="button" onClick={() => setFilter(f.key)}
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${filter === f.key ? "bg-brand text-brand-contrast" : "bg-workspace-surface-raised text-muted"}`}>{f.label}</button>
        ))}</div>}>
        {transfers.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-[12.5px]">
              <thead className="text-[11px] text-muted"><tr><th className="py-1">时间</th><th>类型</th><th className="text-right">数量</th><th className="text-right">价值</th><th className="pl-4">从</th><th className="pl-3">到</th></tr></thead>
              <tbody>
                {transfers.map(t => (
                  <tr key={`${t.tx}-${t.atMs}-${t.amount}`} className="border-t border-workspace-line-strong">
                    <td className="py-1.5 font-mono text-[11.5px]"><a href={`${explorer}/tx/${t.tx}`} target="_blank" rel="noreferrer" className="hover:underline">{dateTime.format(t.atMs)}</a></td>
                    <td className={t.bearish ? "font-semibold text-danger" : t.kind === "withdraw" || t.kind === "dex_buy" ? "font-semibold text-success" : "text-muted"}>
                      {t.kindLabel}{t.viaExchange ? ` → ${t.viaExchange}` : ""}
                    </td>
                    <td className="text-right font-mono tabular-nums">{compact(t.amount)}</td>
                    <td className="text-right font-mono tabular-nums">{usd(t.usd)}</td>
                    <td className="max-w-[220px] pl-4"><Party party={t.from} explorer={explorer} /></td>
                    <td className="max-w-[220px] pl-3"><Party party={t.to} explorer={explorer} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-muted">近 7 天没有符合条件的大额转账{flows.trackedSince ? `（从 ${dateTime.format(flows.trackedSince)} 开始记录）` : ""}。</p>}
        <p className="mt-2 text-[11.5px] text-muted">
          「疑似充值」= 转入的地址随后把币归集到交易所热钱包（48 小时内）。交易所标签来自 BscScan 公开标签；发出过 100 万笔以上交易的普通地址标为「未命名交易所热钱包」。
        </p>
      </Section>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Section id="holders" title="前十持仓" aside={<>
          {holders.value?.holderCount ? `持币地址 ${holders.value.holderCount.toLocaleString("en-US")} · ` : ""}
          <FreshnessBadge label="GoPlus" atMs={holders.okAt} nowMs={nowMs} warnMs={2 * HOUR_MS} staleMs={6 * HOUR_MS} failed={Boolean(holders.error)} />
        </>}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left text-[12.5px]">
              <thead className="text-[11px] text-muted"><tr><th className="py-1">#</th><th>地址</th><th className="text-right">持仓</th><th className="text-right">占比</th><th className="text-right">24h 变化</th></tr></thead>
              <tbody>
                {holders.rows.map(h => (
                  <tr key={h.address} className="border-t border-workspace-line-strong">
                    <td className="py-1.5 text-muted">{h.rank}</td>
                    <td className="max-w-[260px]">
                      <Party party={{ address: h.address, label: h.label ?? (h.isContract ? "合约" : null), role: h.role, basis: h.basis }} explorer={explorer} />
                    </td>
                    <td className="text-right font-mono tabular-nums">{compact(h.balance)}</td>
                    <td className="text-right font-mono tabular-nums">{h.pct.toFixed(2)}%</td>
                    <td className={`text-right font-mono tabular-nums ${tone(h.change24h)}`}>
                      {h.change24h === null ? <span className="text-muted" title={h.trackedSince ? `从 ${dateTime.format(h.trackedSince)} 开始跟踪` : undefined}>跟踪中</span>
                        : h.change24h === 0 ? "0" : `${h.change24h > 0 ? "+" : ""}${compact(h.change24h)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>

        <Section id="security" title="合约安全" aside="GoPlus">
          <ul className="grid grid-cols-2 gap-1.5 text-[12.5px]">
            {(holders.value?.flags ?? []).map(f => (
              <li key={f.label} className={f.ok ? "text-success" : "font-semibold text-danger"}>{f.ok ? "✓" : "✗"} {f.label}</li>
            ))}
          </ul>
          <p className="mt-2 text-[11.5px] text-muted">
            链上 DEX 流动性 {usd(holders.value?.dexLiquidityUsd)}，交易几乎都在中心化交易所。
          </p>
          <h3 className="mb-1 mt-3 text-[12px] font-bold text-foreground">链上事件与推送记录 · 近 30 天</h3>
          {data.events.length ? (
            <ul className="space-y-1 text-[12px]">
              {data.events.map(e => (
                <li key={`${e.kind}-${e.atMs}`} className="flex gap-2">
                  <span className="font-mono text-muted">{dateTime.format(e.atMs)}</span>
                  <span className={PUSH_KINDS[e.kind]?.priority === 1 ? "font-semibold text-danger" : "text-foreground"}>
                    {PUSH_KINDS[e.kind]?.label ?? KIND_LABEL[e.kind as keyof typeof KIND_LABEL] ?? e.kind}
                    {e.kind === "unlock_reminder" ? ` · ${compact(Number(e.detail?.amount))} 枚`
                      : e.kind === "vesting_release" ? ` · ${compact(Number(e.detail?.amount))} 枚`
                        : e.detail?.amount != null ? ` · ${String(e.detail.fromLabel ?? "")} → ${String(e.detail.toLabel ?? "")} ${compact(Number(e.detail.amount))} 枚 ${usd(Number(e.detail.usd))}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : <p className="text-[12px] text-muted">暂无。解锁合约转出、项目方转币会记在这里。</p>}
          <p className="mt-2 text-[11.5px] leading-relaxed text-muted" data-watch-push-rules>
            推送（开启「重要通知」的设备）：项目方地址或 Safe 转出 ≥ {usd(coin.thresholds.largeUsd)}（充值交易所时标明），前十大户充值交易所 ≥ {usd(coin.thresholds.holderDepositUsd)}，
            任意单笔充值 ≥ {usd(coin.thresholds.bigDepositUsd)}，解锁前 {Math.round(coin.thresholds.unlockReminderMs / 3_600_000)} 小时提醒；
            {safes.length ? <>项目 Safe 转出 ≥ {compact(coin.thresholds.vaultOutTokens)} 枚、</> : <>以太坊锁仓被领取或参数被改、≥ {compact(coin.thresholds.bridgeInTokens)} 枚跨链转入 BSC、</>}交易所储备  24 小时增加 ≥ {compact(coin.thresholds.reserveJumpTokens)} 枚且 ≥ {coin.thresholds.reserveJumpPct}%；
            空头风险：资金费率 ≤ {(coin.shortRisk.fundingRate * 100).toFixed(2)}%、{coin.shortRisk.oiWindowMs / 3_600_000} 小时内合约持仓 +{coin.shortRisk.oiRisePct}% 且价格不跌、韩元溢价 ≥ {coin.shortRisk.premiumPct}% 或 1 小时内拉升 {coin.shortRisk.premiumJumpPts} 个点；
            {coin.listings.upbit ? "Upbit 或 " : ""}Binance 现货出现 {coin.symbol}（{data.listings.value ? `目前：${coin.listings.upbit ? `Upbit ${data.listings.value.upbit.length ? data.listings.value.upbit.join("、") : "未上"}，` : ""}Binance 现货 ${data.listings.value.binanceSpot ?? "未上"}` : "检查中"}）。同一轮同类合并成一条。
          </p>
        </Section>
      </div>

      <Section id="diligence" title="尽调" aside={`研究快照 ${dd.asOf}`}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2 text-[13px] leading-relaxed text-foreground">
            {dd.overview.map(text => <p key={text}>{text}</p>)}
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12.5px]">
              {dd.facts.map(f => <div key={f.label} className="contents"><dt className="text-muted">{f.label}</dt><dd>{f.value}</dd></div>)}
              <dt className="text-muted">合约地址</dt>
              <dd><a className="font-mono text-[11.5px] hover:underline" href={`${explorer}/token/${coin.contract}`} target="_blank" rel="noreferrer">{coin.contract}</a></dd>
            </dl>
            <table className="w-full text-left text-[12.5px]">
              <thead className="text-[11px] text-muted"><tr><th className="py-1">分配</th><th className="text-right">占比</th><th className="pl-3">释放</th></tr></thead>
              <tbody>
                {coin.allocations.map(a => (
                  <tr key={a.label} className="border-t border-workspace-line-strong">
                    <td className="py-1">{a.label}</td><td className="text-right font-mono">{a.pct}%</td><td className="pl-3 text-muted">{a.vesting}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="space-y-2">
            {dd.findings.map(f => (
              <div key={f.title} className={`rounded-lg px-3 py-2 ${f.tone === "risk" ? "bg-danger-soft" : f.tone === "positive" ? "bg-success-soft" : "bg-workspace-surface-raised"}`}>
                <div className={`text-[12.5px] font-bold ${f.tone === "risk" ? "text-danger" : f.tone === "positive" ? "text-success" : "text-foreground"}`}>{f.title}</div>
                <div className="text-[12.5px] leading-relaxed text-foreground">{f.body}</div>
              </div>
            ))}
            <h3 className="pt-1 text-[12px] font-bold text-foreground">时间线</h3>
            <ul className="space-y-0.5 text-[12.5px]">
              {dd.catalysts.map(c => <li key={c.date + c.text}><span className="font-mono text-muted">{c.date}</span> {c.text}</li>)}
            </ul>
            <h3 className="pt-1 text-[12px] font-bold text-foreground">来源</h3>
            <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[12px]">
              {dd.sources.map(s => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer" className="text-info hover:underline">{s.label}</a></li>)}
            </ul>
          </div>
        </div>
      </Section>
    </div>
  );
}
