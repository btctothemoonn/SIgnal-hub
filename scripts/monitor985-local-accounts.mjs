import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { getXPipelineConfiguredAccounts } from "../src/lib/x-pipeline-accounts.ts";

// Hash this small file as well as checking mtime: rapid successive saves
// can share a timestamp. Only reconcile SQLite when the account list changes.
export function createLocalAccountReader(path, apply, env = process.env) {
  let previousStamp;
  let previousAccounts;
  return function refresh(force = false) {
    const stat = statSync(path, { throwIfNoEntry: false });
    const content = stat ? readFileSync(path, "utf8") : "{}";
    const stamp = [stat?.mtimeMs, createHash("sha256").update(content).digest("hex")].join("/");
    if (!force && stamp === previousStamp) return;
    const config = JSON.parse(content);
    const items = config.twitterAccounts ?? [];
    if (!Array.isArray(items)) throw new Error("Invalid twitterAccounts list");
    const accounts = getXPipelineConfiguredAccounts({
      twitterAccounts: items.flatMap(item => {
        if (typeof item === "string") return [{ ref: item, tags: [] }];
        if (typeof item?.ref !== "string") return [];
        const tags = Array.isArray(item.tags) ? item.tags.filter(tag => typeof tag === "string") : [];
        return [{ ref: item.ref, tags }];
      }),
    }, env);
    const serialized = JSON.stringify(accounts);
    if (force || serialized !== previousAccounts) apply(accounts);
    previousStamp = stamp;
    previousAccounts = serialized;
  };
}
