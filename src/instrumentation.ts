export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV !== "production") return;
  const { installShutdownDeadline, shutdownGraceMs } = await import("./lib/shutdown-deadline");
  installShutdownDeadline({ graceMs: shutdownGraceMs(process.env.SIGNAL_HUB_SHUTDOWN_GRACE_MS) });
  const { SIGNAL_HUB_WEB_PORT: port, SIGNAL_HUB_RUNTIME_DIR: runtime } = process.env;
  if (runtime && (port === "3000" || port === "3001")) {
    const { startWebTiming } = await import("./lib/web-timing");
    await startWebTiming(port, runtime);
  }
}
