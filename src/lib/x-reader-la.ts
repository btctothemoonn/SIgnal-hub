import { randomUUID } from "node:crypto";
import { normalizeXOwnedUsername } from "./x-owned-reader-config.ts";
import { validateXOwnedReaderEvent, type XOwnedReaderTask } from "./x-owned-reader-protocol.ts";

// Offline only. Neither the caller nor the fixture transport handles local paths.
type Target = { username: string; userId: string; fromAt: string; throughAt: string };
type Task = Omit<XOwnedReaderTask, "sessionDbPath" | "cooldownFilePath">;
type Replay = {
  enabled?: boolean;
  accounts: Target[];
  localState: () => { readerRunning: boolean; lockHeld: boolean; coolingDown: boolean };
  transport: (task: Task) => {
    exit: number | "timeout" | "interrupted";
    events: Record<string, unknown>[];
  };
};
type Coverage = { username: string; throughAt: string; replyCoverageComplete: boolean };

function stop(reason: string, nextRetryAt: string | null = null) {
  return { status: "stopped", reason, nextRetryAt, uniqueTweets: 0, coverage: [] as Coverage[] };
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("protocol_invalid");
}

function targets(accounts: Target[]) {
  check(accounts.length > 0 && accounts.length <= 100);
  const names = new Set<string>();
  const ids = new Set<string>();
  return accounts.map(({ username, userId, fromAt, throughAt }) => {
    const name = normalizeXOwnedUsername(username);
    check(name && !names.has(name) && !ids.has(userId));
    check(typeof userId === "string" && /^[1-9]\d{0,19}$/.test(userId) && BigInt(userId) <= BigInt("18446744073709551615"));
    const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
    check(typeof fromAt === "string" && typeof throughAt === "string" && utc.test(fromAt) && utc.test(throughAt));
    const duration = Date.parse(throughAt) - Date.parse(fromAt);
    check(duration > 0 && duration <= 48 * 3600_000);
    names.add(name);
    ids.add(userId);
    return { username: name, userId, fromAt, throughAt };
  });
}

export function simulateLaReader(input: Replay) {
  if (input.enabled !== true) return stop("disabled");
  try {
    const accounts = targets(input.accounts);
    const coverage: Coverage[] = [];
    const finished = new Set<string>();
    const owners = new Map<string, string>();
    const counts = new Map<string, number>();

    for (const doctor of [true, false]) {
      const local = input.localState();
      if (local.readerRunning !== false || local.lockHeld !== false) return stop("in_progress");
      if (local.coolingDown !== false) return stop("session_cooldown");

      const task: Task = {
        version: 1, runId: randomUUID(), minIntervalMs: 2000,
        ...(doctor
          ? { mode: "doctor" as const, maxRequests: 0, deadlineMs: 10_000, maxPages: 0, accounts: [] }
          : { maxRequests: 80, deadlineMs: 180_000, maxPages: 5, accounts }),
      };
      // Only the existing validator needs the full type. Empty paths cannot run a bridge.
      const validationTask = { ...task, sessionDbPath: "", cooldownFilePath: "" };
      const { exit, events } = input.transport(structuredClone(task));
      if (exit === "timeout") return stop("bridge_timeout");
      if (exit !== 0) return stop("bridge_interrupted");

      // The bridge also exits 0 on SDK exceptions. A pause invalidates even earlier completions.
      let ready = false;
      let ended = false;
      for (const raw of events) {
        check(!ended);
        const event = validateXOwnedReaderEvent(raw, validationTask);
        if (event.type === "paused" || event.type === "error") {
          return stop(String(event.reason), (event.nextRetryAt as string | null) ?? null);
        }
        if (event.type === "cycle_complete") {
          check(typeof event.requests === "number" && (!doctor || ready));
          check(raw.completedAccounts === undefined || raw.completedAccounts === coverage.length);
          // Optional replies can exhaust the budget after every primary window completed.
          if (raw.reason != null) {
            check(!doctor && coverage.length === accounts.length &&
              (raw.reason === "request_budget_reached" || raw.reason === "cycle_deadline_reached"));
          }
          check(!coverage.length || event.requests > 0);
          ended = true;
        } else if (event.type === "doctor") {
          check(!ready && raw.nextRetryAt !== undefined);
          if (event.sdkVersion !== "0.20.1") return stop("sdk_unavailable");
          // v1 sessionAvailable means count(*) == 1 AND active == 1.
          if (!event.sessionAvailable) return stop("session_unavailable");
          if (event.coolingDown || event.nextRetryAt !== null) {
            return stop("session_cooldown", event.nextRetryAt as string | null);
          }
          ready = true;
        } else if (event.type === "tweet") {
          const { username } = event.account!;
          const { id } = event.feedItem!;
          check(!finished.has(username));
          if (owners.has(id)) {
            check(owners.get(id) === username);
            continue;
          }
          owners.set(id, username);
          counts.set(username, (counts.get(username) ?? 0) + 1);
        } else {
          check(event.type === "account_complete");
          const username = String(event.username);
          check(!finished.has(username) && event.accepted === (counts.get(username) ?? 0));
          finished.add(username);
          if (event.complete) coverage.push({
            username, throughAt: String(event.throughAt), replyCoverageComplete: event.replyCoverageComplete === true,
          });
        }
      }
      if (!ended) return stop("bridge_missing_completion");
    }

    return {
      status: coverage.length === accounts.length ? "complete" : "incomplete",
      reason: finished.size < accounts.length ? "account_missing_completion" : null,
      nextRetryAt: null, uniqueTweets: owners.size, coverage,
    };
  } catch {
    return stop("protocol_invalid");
  }
}
