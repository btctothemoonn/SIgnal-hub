import Link from "next/link";
import { ArrowLeft, Gauge } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { RpcUsagePanel } from "@/components/rpc-usage-panel";

export default function RpcPage() {
  return (
    <AppShell
      activeNav="settings"
      subtitle="信息健康 / RPC 额度与用量"
      mainClassName="mx-auto w-full max-w-[1180px] px-4 py-5 sm:px-6 lg:py-7"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link
            href="/settings"
            className="inline-flex items-center gap-1.5 rounded-lg px-1 py-0.5 text-xs font-semibold text-muted transition-colors hover:text-accent"
          >
            <ArrowLeft size={14} /> 返回设置
          </Link>
          <div className="mt-2 flex items-center gap-2.5">
            <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent-soft text-accent">
              <Gauge size={18} />
            </span>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
                RPC 额度与用量
              </h1>
              <p className="text-xs text-muted">
                聚焦剩余额度与使用比例，统一只读展示全站 RPC 节点池套餐余量、本地估算额度、自设预算与调用快照
              </p>
            </div>
          </div>
        </div>
      </div>

      <RpcUsagePanel />
    </AppShell>
  );
}
