import { AppShell } from "@/components/app-shell";
import { WatchCoinPage } from "@/components/watch-coin-page";
import { getWatchCoinData } from "@/lib/watch-coin-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function WatchPage({ searchParams }: { searchParams: Promise<{ coin?: string | string[] }> }) {
  const params = await searchParams;
  const data = getWatchCoinData(process.env, Date.now(), Array.isArray(params.coin) ? params.coin[0] : params.coin);
  return (
    <AppShell
      activeNav="watch"
      subtitle={`重点币 · ${data.coin.symbol} 尽调与链上监控`}
      mainClassName="mx-auto min-h-0 w-full max-w-[1680px] px-3 py-3 sm:px-5 lg:py-4"
      statusPills={[{
        label: "重点币",
        children: data.coin.symbol,
        status: data.market.value ? `$${data.market.value.price}` : "等待数据",
        tone: "text-info",
      }]}
    >
      <WatchCoinPage key={data.coin.symbol} initialData={data} />
    </AppShell>
  );
}
