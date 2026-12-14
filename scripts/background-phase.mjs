// Offset a daemon's startup batch only. Keep one-shot invocations synchronous.
export const PREWARM_PHASE_MS = 37_000;
export const MEDIA_PHASE_MS = 83_000;

export async function startPrewarm(once, stopped, run, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  if (!once) await wait(PREWARM_PHASE_MS);
  if (!stopped()) await run("startup");
}

// Keep the fixed interval anchored to the first sweep. Slow sweeps serialize,
// including the next due tick, without running concurrent directory walks.
export function scheduleMediaSweep(run, period, clock = globalThis) {
  let tail = Promise.resolve();
  function enqueue() {
    tail = tail.then(run, run);
    return tail;
  }
  clock.setTimeout(() => {
    clock.setInterval(enqueue, period);
    return enqueue();
  }, MEDIA_PHASE_MS);
}
