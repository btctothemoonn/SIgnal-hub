// Private stdin from the supervisor: v1 task, then bounded bridge JSONL.
// No file access, SDK or pipeline modules. Only emit reconstructed summaries.
import { readFileSync } from "node:fs";
import { validateXOwnedReaderEvent } from "../src/lib/x-owned-reader-protocol.ts";

function check(ok) {
  if (!ok) throw new Error();
}

function stop(reason, requests, next = "unknown") {
  process.exitCode = 1;
  return `STOP reason=${reason} requests=${requests ?? "unknown"} nextRetryAt=${next}`;
}

function summarize(input) {
  const [header, ...lines] = input.trimEnd().split("\n");
  const task = JSON.parse(header);
  const doctor = task.mode === "doctor";
  let requests, failure, ready, complete, sample;
  const seen = new Set();

  for (const line of lines) {
    check(requests === undefined && Buffer.byteLength(line) <= 512 * 1024);
    const raw = JSON.parse(line);
    const event = validateXOwnedReaderEvent(raw, task);
    switch (event.type) {
      case "paused":
      case "error":
        failure ??= event;
        break;
      case "doctor":
        check(!ready && raw.nextRetryAt !== undefined);
        ready = true;
        if (event.sdkVersion !== "0.20.1") failure = { reason: "sdk_unavailable" };
        else if (!event.sessionAvailable) failure = { reason: "session_unavailable" };
        else if (event.coolingDown || event.nextRetryAt !== null)
          failure = { reason: "session_cooldown", nextRetryAt: event.nextRetryAt };
        break;
      case "tweet": {
        check(!complete);
        const item = event.feedItem;
        if (!raw.feedItem.inReplyToTweetId && item.eventType !== "NEW_TWEET_REPLY") {
          // Rank by Snowflake time. Only the final sample must match its reported time.
          const second = Math.floor(Number((BigInt(item.id) >> 22n) + 1288834974657n) / 1000);
          if (!sample || second > sample.second) {
            sample = { id: item.id, second, createdAt: item.createdAt, length: [...item.text].length };
          }
        }
        seen.add(item.id);
        break;
      }
      case "account_complete":
        check(!complete && event.accepted === seen.size);
        complete = event;
        break;
      case "cycle_complete":
        check(typeof event.requests === "number");
        requests = event.requests;
        check(raw.completedAccounts === Number(Boolean(complete?.complete)));
        if (!failure && raw.reason != null) {
          check(complete?.complete && ["request_budget_reached", "cycle_deadline_reached"].includes(raw.reason));
        }
        break;
    }
  }
  check(requests !== undefined);
  if (failure) return stop(failure.reason, requests, failure.nextRetryAt);
  if (doctor) {
    check(ready && requests === 0);
    return "DOCTOR_OK requests=0 coolingDown=false";
  }
  if (!complete?.complete) return stop("incomplete", requests);
  check(requests >= complete.pages);
  if (!sample) return stop(seen.size ? "sample_missing" : "empty", requests);
  check(Math.floor(Date.parse(sample.createdAt) / 1000) === sample.second);
  const createdAt = new Date(sample.second * 1000).toISOString();
  return `READ_OK author=@elonmusk tweetId=${sample.id} createdAt=${createdAt} textLength=${sample.length} requests=${requests} coolingDown=false`;
}

try {
  check(process.argv.length === 2);
  console.log(summarize(readFileSync(0, "utf8")));
} catch {
  console.log(stop("protocol_invalid"));
}
