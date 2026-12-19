import { AppShell } from "@/components/app-shell";
import { NewsTerminal } from "@/components/news-terminal";
import { parseNewsMarketSymbol, parseNewsMarketVenue } from "@/lib/news-terminal-client";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function NewsPage({ searchParams }: {
  searchParams: Promise<{
    symbol?: string | string[];
    venue?: string | string[];
    alertAt?: string | string[];
    alertDir?: string | string[];
    alertPct?: string | string[];
    story?: string | string[];
    source?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const symbol = parseNewsMarketSymbol(params.symbol);
  const venue = parseNewsMarketVenue(params.venue);
  const rawAt = typeof params.alertAt === "string" ? Number(params.alertAt) : NaN;
  const rawDir: "up" | "down" | undefined =
    params.alertDir === "up" || params.alertDir === "down" ? params.alertDir : undefined;
  // Push notifications link here: ?story=<news id> opens that flash, ?source=apewire filters the feed.
  const story = typeof params.story === "string" && /^(?:[1-9]\d{0,15}|ws:[a-f0-9]{64}|ape:\d{1,20}:\d{1,12})$/.test(params.story) ? params.story : undefined;
  const source = typeof params.source === "string" && /^[a-z0-9_-]{1,40}$/i.test(params.source) ? params.source : undefined;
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
        key={`${symbol ?? "default"}|${venue ?? ""}|${story ?? ""}|${source ?? ""}`}
        initialSymbol={symbol}
        initialVenue={venue}
        initialAlertContext={initialAlertContext}
        initialStory={story}
        initialSource={source}
      />
    </AppShell>
  );
}
