import { AppShell } from "@/components/app-shell";
import { NewsTerminal } from "@/components/news-terminal";
import { parseNewsMarketSymbol } from "@/lib/news-terminal-client";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function NewsPage({ searchParams }: {
  searchParams: Promise<{
    symbol?: string | string[];
    alertAt?: string | string[];
    alertDir?: string | string[];
    alertPct?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const symbol = parseNewsMarketSymbol(params.symbol);
  const rawAt = typeof params.alertAt === "string" ? Number(params.alertAt) : NaN;
  const rawDir: "up" | "down" | undefined =
    params.alertDir === "up" || params.alertDir === "down" ? params.alertDir : undefined;
  const rawPct = typeof params.alertPct === "string" ? Number(params.alertPct) : NaN;
  const initialAlertContext =
    symbol && Number.isFinite(rawAt) && rawAt > 0
      ? {
          symbol,
          alertAt: rawAt,
          alertDir: rawDir,
          alertPct: Number.isFinite(rawPct) ? rawPct : null,
        }
      : undefined;
  return (
    <AppShell
      activeNav="news"
      subtitle="新闻交易"
      mainClassName="min-h-0 w-full p-0"
    >
      <NewsTerminal
        key={symbol ?? "default"}
        initialSymbol={symbol}
        initialAlertContext={initialAlertContext}
      />
    </AppShell>
  );
}
