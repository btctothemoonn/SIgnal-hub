import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { RpcUsagePanel } from "@/components/rpc-usage-panel";

export default function RpcPage() {
  return (
    <AppShell activeNav="settings" subtitle="信息健康 / RPC 用量"
      mainClassName="mx-auto w-full max-w-[1180px] px-4 py-5 sm:px-6 lg:py-7">
      <Link href="/settings" className="inline-flex items-center gap-2 text-sm text-muted hover:text-accent">
        <ArrowLeft size={15} /> 返回设置
      </Link>
      <h1 className="mt-3 text-2xl font-semibold">RPC 用量</h1>
      <RpcUsagePanel />
    </AppShell>
  );
}
