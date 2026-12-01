import { AppShell } from "@/components/app-shell";
import { HomeKpiStrip, loadHomeKpis } from "@/components/home-kpi-strip";
import { SignalsResponsiveLayout } from "@/components/signals-responsive-layout";
import {
  DEFAULT_SIGNAL_FEED_RANGE,
  getSignalFeedRangeLimit,
} from "@/lib/signal-feed-range";
import { prepareTelegramSnapshotForClient } from "@/lib/telegram-client-snapshot";
import { getTelegramPipelineSnapshot } from "@/lib/telegram-pipeline-store";
import { getXPipelineSnapshot } from "@/lib/x-pipeline-store";
import { isXRestSnapshotMode } from "@/lib/x-snapshot-mode";

export const dynamic = "force-dynamic";

export default async function Home() {
  const pollXSnapshot = isXRestSnapshotMode();
  const [telegramSnapshot, xSnapshot] = await Promise.all([
    Promise.resolve(getTelegramPipelineSnapshot()),
    Promise.resolve(
      getXPipelineSnapshot(getSignalFeedRangeLimit(DEFAULT_SIGNAL_FEED_RANGE, "x")),
    ),
  ]);
  return (
    <AppShell
      activeNav="signals"
      mainClassName="mx-auto w-full max-w-[1780px] min-h-0 px-3 py-3 sm:px-5 lg:py-4"
    >
      <HomeKpiStrip data={loadHomeKpis({ telegramFeed: telegramSnapshot.feed, xFeed: xSnapshot.feed })} />
      <SignalsResponsiveLayout
        initialTelegramSnapshot={prepareTelegramSnapshotForClient(
          telegramSnapshot,
        )}
        initialXSnapshot={xSnapshot}
        pollXSnapshot={pollXSnapshot}
      />
    </AppShell>
  );
}
