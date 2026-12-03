import { AppShell } from "@/components/app-shell";
import { SignalScorecard } from "@/components/signal-scorecard";
import { getScorecardData } from "@/lib/signal-scorecard-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default function ReviewPage() {
  const data = getScorecardData();
  return (
    <AppShell
      activeNav="review"
      subtitle="复盘 · 信号实盘记分卡"
      mainClassName="mx-auto min-h-0 w-full max-w-[1680px] px-3 py-3 sm:px-5 lg:py-4"
      statusPills={[{
        label: "复盘",
        children: "信号记分卡",
        status: data.snapshot ? `${data.snapshot.total} 条信号` : "等待首条",
        tone: "text-info",
      }]}
    >
      <SignalScorecard initialData={data} />
    </AppShell>
  );
}
