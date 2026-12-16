"use client";

import { useEffect, useState } from "react";
import type { RpcUsage } from "@/lib/rpc-usage-reader";

const number = (n?: number | null) => n == null ? "未统计" : n.toLocaleString("en-US");
const stamp = (ms?: number | null) => ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "未统计";
const ru = (n?: number | null) => n == null ? "未统计" : number(n) + " RU";
const tile = "rounded-2xl border border-line bg-panel p-4";
const muted = "text-xs leading-5 text-muted";
const fields = ["今日", "本月", "报错", "其中 429", "触发熔断", "最近成功"];

function Package({ data }: { data: RpcUsage }) {
  const { sample, plan, grant, sampleExpired, grantExpired } = data;
  return (
    <section aria-label="BlockPI 套餐和本地授权" className="grid gap-3 md:grid-cols-2">
      <div className={tile}>
        <h2 className="flex items-center gap-2 text-sm font-semibold">BlockPI · 套餐剩余
          {sampleExpired && <span className="text-warning">已过期</span>}
        </h2>
        <div className="my-2 flex flex-wrap items-baseline gap-x-2">
          <strong className="text-xl text-accent">{ru(sample?.remaining)}</strong>
          <span className={muted}>共 {ru(plan?.total)}</span>
        </div>
        {plan && sample && <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full bg-accent" style={{ width: (100 * sample.remaining / plan.total) + "%" }} />
        </div>}
        <p className={muted}>样本 {stamp(sample?.checked)} · 满 6 小时过期</p>
        <p className={muted}>套餐到期 {stamp(plan?.expires)}</p>
      </div>
      <div className={tile}>
        <h2 className="flex items-center gap-2 text-sm font-semibold">香港 BTW · 本地授权名义余量
          {grant && (grantExpired || sampleExpired) && <span className="text-warning">已过期</span>}
        </h2>
        <div className="my-2 flex flex-wrap items-baseline gap-x-2">
          <strong className="text-xl">{ru(grant?.left)}</strong>
          <span className={muted}>上限 {ru(grant?.ceiling)}</span>
        </div>
        <p className={muted}>授权截止 {stamp(grant?.until)}</p>
        <p className={muted}>按授权上限扣除累计记账，不按月重置。实际放行仍由采集器判断。</p>
      </div>
    </section>
  );
}

export function RpcUsagePanel() {
  const [data, setData] = useState<RpcUsage | null>(null);
  const [failed, setFailed] = useState(false);
  const [period, setPeriod] = useState<"today" | "month">("today");
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/rpc-usage", { cache: "no-store", signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error();
        return response.json();
      })
      .then(setData)
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  if (failed) return <p role="alert" className="py-6 text-warning">读取失败，请检查登录状态并重新打开页面。</p>;
  if (!data) return <p className="py-6 text-muted">正在读取本地快照…</p>;
  return (
    <div className="mt-2 space-y-4 pb-8 tabular-nums">
      <p className={muted}>{data.day} · 按 UTC 自然日和自然月统计，所有时间均为 UTC · 打开时读取快照</p>
      <Package data={data} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">节点明细</h2>
        <div className="flex items-center gap-1 text-xs">
          <span className="mr-1 text-muted">报错与熔断</span>
          {(["today", "month"] as const).map(p =>
            <button key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}
              className={`rounded-lg px-3 py-2 font-semibold ${p === period ? "bg-accent-soft text-accent" : "bg-panel text-muted"}`}>
              {p === "today" ? "今日" : "本月"}
            </button>)}
        </div>
      </div>
      <table className="block w-full text-sm lg:table lg:overflow-hidden lg:rounded-2xl lg:bg-panel">
        <thead className="hidden text-right text-xs text-muted lg:table-header-group">
          <tr><th className="p-4 text-left">节点 / 来源</th>
            {fields.map(f => <th key={f} className="p-3">{f}</th>)}
            <th className="p-4">快照 / 记录起点</th>
          </tr>
        </thead>
        <tbody className="grid gap-3 sm:grid-cols-2 lg:table-row-group">
          {data.rows.map(row => {
            const stats = row[period];
            const values = [row.today, row.month].map(v => v ? number(v.calls) + " " + row.unit : "未统计");
            values.push(number(stats?.failures), number(stats?.limited), number(stats?.opens), stamp(row.lastSuccessMs));
            return (
              <tr key={row.name} className="grid grid-cols-3 gap-y-3 rounded-2xl border border-line bg-panel p-4 lg:table-row lg:border-x-0 lg:border-b-0">
                <th scope="row" className="col-span-3 text-left lg:p-4">
                  <span className="flex items-center gap-2">{row.name}
                    <span className={`rounded-md px-2 py-1 text-xs font-medium ${row.state === "已过期" ? "bg-warning-soft text-warning" :
                      row.state === "已采集" ? "bg-success-soft text-success" : "bg-line text-muted"}`}>{row.state}</span>
                  </span>
                  <span className={muted + " font-normal"}>{row.source}</span>
                </th>
                {values.map((v, i) => <td key={fields[i]} className={`lg:p-3 lg:text-right ${i < 2 ? "col-span-3 flex justify-between font-semibold lg:table-cell" : i === 5 ? "col-span-3 flex justify-between text-xs lg:table-cell" : ""} ${!row.unit ? "hidden lg:table-cell" : ""} ${v === "未统计" ? "text-xs font-normal text-muted" : ""}`}>
                  <span className="block text-xs font-normal text-muted lg:hidden">{fields[i]}</span>
                  {row.unit ? v : "—"}
                </td>)}
                <td className={muted + " col-span-3 lg:p-4 lg:text-right" + (!row.unit ? " hidden lg:table-cell" : "")}>
                  {row.at ? <><span className="lg:hidden">快照 </span>{stamp(row.at)}</> : row.unit ? "暂无快照" : "—"}
                  {row.since && <span className="lg:block"> 自 {row.since} 起</span>}
                  {row.detailSince && row.since && row.detailSince > row.since &&
                    <span className="block">429 / 熔断自 {row.detailSince} 起</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className={muted}>
        <p>BlockPI 按香港 BTW 采集器保守记账，含 WS 通知和套餐检查，不含网站请求。套餐样本与本地记账独立。</p>
        <p>Orca 按链统计 RPC 调用，含重试，排除本地拒绝。报错按节点故障计，429 为其中的明确状态码。三链共用熔断，仅记在触发链。</p>
        <p>只累计有记录的时段。香港导出满 15 分钟、Orca 推送超过 2 小时标记过期，跨日或跨月缺少新快照时显示未统计。</p>
      </div>
    </div>
  );
}
