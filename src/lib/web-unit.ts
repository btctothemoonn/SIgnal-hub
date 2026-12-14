import { readlinkSync } from "node:fs";

// Preserve the stable logical name in watchdog and CLI output.
export function physicalUnit(name: string, link = "/etc/caddy/hub-live") {
  if (name !== "signal-hub-web") return name;
  try {
    return readlinkSync(link) === "hub-3001" ? "signal-hub-web-green" : name;
  } catch { return name; }
}
