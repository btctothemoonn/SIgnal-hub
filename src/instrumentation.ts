export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV !== "production") return;
  const { installShutdownDeadline, shutdownGraceMs } = await import("./lib/shutdown-deadline");
  installShutdownDeadline({ graceMs: shutdownGraceMs(process.env.SIGNAL_HUB_SHUTDOWN_GRACE_MS) });
}
