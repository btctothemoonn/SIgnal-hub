import { isDailyBriefPrewarmEnabled } from "./brief-clock.mjs";
export {
  isDailyBriefPrewarmEnabled,
  getDailyBriefWorkerIntervalMs,
  getDailyBriefNextRunDelayMs,
  getDailyBriefWorkerDelayMs,
} from "./brief-clock.mjs";
import {
  getLatestDailyInvestmentBrief,
  getOrCreateDailyInvestmentBrief,
  isDailyBriefDue,
  type DailyBriefSnapshot,
} from "./daily-investment-brief.ts";

type EnvLike = Record<string, string | undefined>;

type GenerateBrief = (request: {
  force: true;
  now: Date;
  env: EnvLike;
}) => Promise<DailyBriefSnapshot>;

type GetLatestBrief = (request: {
  now: Date;
  env: EnvLike;
}) => Promise<DailyBriefSnapshot>;

export type DailyBriefPrewarmResult = {
  success: boolean;
  status: DailyBriefSnapshot["status"] | "skipped";
  generatedAt: string | null;
  candidateCount: number;
  error: string | null;
  shouldRetry: boolean;
};

export async function prewarmDailyInvestmentBrief({
  env = process.env,
  now = new Date(),
  getLatestBrief = getLatestDailyInvestmentBrief as GetLatestBrief,
  generateBrief = getOrCreateDailyInvestmentBrief as GenerateBrief,
}: {
  env?: EnvLike;
  now?: Date;
  getLatestBrief?: GetLatestBrief;
  generateBrief?: GenerateBrief;
} = {}): Promise<DailyBriefPrewarmResult> {
  if (!isDailyBriefPrewarmEnabled(env)) {
    return {
      success: true,
      status: "skipped",
      generatedAt: null,
      candidateCount: 0,
      error: null,
      shouldRetry: false,
    };
  }

  try {
    const latest = await getLatestBrief({ now, env });
    const generatedAt = latest.success ? latest.generatedAt : null;
    if (!isDailyBriefDue({ now, env, generatedAt })) {
      return {
        success: true,
        status: "skipped",
        generatedAt,
        candidateCount: latest.candidateCount,
        error: null,
        shouldRetry: false,
      };
    }

    const snapshot = await generateBrief({ force: true, now, env });
    const fulfilled =
      snapshot.success &&
      !isDailyBriefDue({ now, env, generatedAt: snapshot.generatedAt });
    return {
      success: snapshot.success,
      status: snapshot.status,
      generatedAt: snapshot.generatedAt,
      candidateCount: snapshot.candidateCount,
      error: snapshot.error,
      shouldRetry: !fulfilled,
    };
  } catch (error) {
    return {
      success: false,
      status: "error",
      generatedAt: null,
      candidateCount: 0,
      error: error instanceof Error ? error.message : String(error),
      shouldRetry: true,
    };
  }
}
