import { subscribe } from "node:diagnostics_channel";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

// Only emit route templates from this build. No fallback to the request URL.
export function routeLookup(manifest: Record<string, string>) {
  const known = new Set<string>();
  const dynamic: [RegExp, string][] = [];
  for (const key of Object.keys(manifest)) {
    if (!/\/(page|route)$/.test(key)) continue;
    const path = key.replace(/\/(page|route)$/, "") || "/";
    if (!/^\/[a-zA-Z0-9_\-/[\]]*$/.test(path) || path.startsWith("/_")) continue;
    if (path.includes("[")) {
      dynamic.push([new RegExp("^" + path.replace(/\[\w+\]/g, "[^/]+") + "$"), path]);
    } else known.add(path);
  }
  return (url: string) => {
    const path = url.split("?", 1)[0];
    if (known.has(path)) return path;
    return dynamic.find(([pattern]) => pattern.test(path))?.[1];
  };
}

export function rotatingWriter(file: string, limit = 4 * 1024 * 1024) {
  let bytes: number | undefined;
  let queue = Promise.resolve();
  let pending = 0;
  let warned = false;
  function warn() {
    if (!warned) console.warn("Web timing records dropped");
    warned = true;
  }
  return (line: string) => {
    if (pending >= 512) { warn(); return queue; }
    pending++;
    queue = queue.then(async () => {
      if (bytes === undefined) {
        try { bytes = (await stat(file)).size; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          bytes = 0;
        }
      }
      if (bytes + line.length > limit) {
        await rename(file, file + ".1");
        bytes = 0;
      }
      await appendFile(file, line, { mode: 0o600 });
      bytes += line.length; // ASCII only
    }).catch(() => { bytes = undefined; warn(); }).finally(() => { pending--; });
    return queue;
  };
}

export async function installWebTiming(dir: string, port: string, manifest: Record<string, string>) {
  const lookup = routeLookup(manifest);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const write = rotatingWriter(join(dir, port + ".jsonl"));
  subscribe("http.server.request.start", message => {
    const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
    if (String(request.socket.localPort) !== port) return;
    const path = lookup(request.url || "");
    if (!path) return;
    const start = performance.now();
    response.once("finish", () => {
      const status = response.statusCode;
      if (status < 200 || status >= 300) return;
      const ms = Math.round((performance.now() - start) * 100) / 100;
      void write(JSON.stringify({ at: Date.now(), path, status, ms }) + "\n");
    });
  });
}

export async function startWebTiming(port: string, runtime: string) {
  try {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), ".next/server/app-paths-manifest.json"), "utf8"));
    await installWebTiming(join(runtime, "web-timing"), port, manifest);
  } catch { console.warn("Web timing unavailable"); }
}
