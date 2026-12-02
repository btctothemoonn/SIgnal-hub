// `next start` stops by closing the HTTP server and waiting for every
// connection to finish. Behind Caddy that never happens: Caddy keeps upstream
// connections alive and reuses them for EventSource reconnects, so systemd
// waited out TimeoutStopSec (10s) and SIGKILLed the web app on every deploy.
// After a short grace for ordinary requests, end the process the way the
// signal would have, so systemd records a clean stop and the new release
// starts sooner.

export const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;

type ShutdownSignal = "SIGTERM" | "SIGINT";

type ProcessLike = {
  pid: number;
  once(signal: ShutdownSignal, listener: () => void): unknown;
  removeAllListeners(signal: ShutdownSignal): unknown;
  kill(pid: number, signal: ShutdownSignal): unknown;
};

export function shutdownGraceMs(raw: string | undefined) {
  const parsed = Number(raw?.trim());
  return raw?.trim() && Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_SHUTDOWN_GRACE_MS;
}

export function installShutdownDeadline({
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
  target = process as unknown as ProcessLike,
  schedule = (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    // Never keep an otherwise finished process alive.
    timer.unref?.();
  },
}: {
  graceMs?: number;
  target?: ProcessLike;
  schedule?: (callback: () => void, ms: number) => void;
} = {}) {
  let started = false;
  const onSignal = (signal: ShutdownSignal) => () => {
    if (started) return;
    started = true;
    schedule(() => {
      // Drop Next's graceful handler (and ours) so the re-raised signal takes
      // its default action: terminate by signal, which systemd treats as clean.
      target.removeAllListeners("SIGTERM");
      target.removeAllListeners("SIGINT");
      target.kill(target.pid, signal);
    }, graceMs);
  };
  target.once("SIGTERM", onSignal("SIGTERM"));
  target.once("SIGINT", onSignal("SIGINT"));
}
