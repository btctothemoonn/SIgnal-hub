const MAX_OPEN_CHANNELS = 10;
const MIN_DELAY_MS = 1000;
const ERROR_DELAY_MS = 60_000;

// Keep the Telegram viewing subscription active for selected monitor channels.
// Checkpoints here are transient. The periodic history pass covers restarts and gaps.
export function createChannelUpdatePoller({ getPts, getDifference, onMessages, onError, now = Date.now }) {
  const states = new Map();
  let floodUntil = 0;
  let running = false;

  return async function poll(channels) {
    if (running || now() < floodUntil) return;
    running = true;
    try {
      const selected = channels.filter(({ entity }) => entity.className === "Channel")
        .sort((a, b) => Number(Boolean(b.entity.left)) - Number(Boolean(a.entity.left)) ||
          (b.channel.lastMessageAt ?? "").localeCompare(a.channel.lastMessageAt ?? ""))
        .slice(0, MAX_OPEN_CHANNELS);
      const ids = new Set(selected.map(({ channel }) => channel.channelId));
      for (const id of states.keys()) if (!ids.has(id)) states.delete(id);
      for (const target of selected) {
        const id = target.channel.channelId;
        const state = states.get(id) ?? { pts: null, retryAt: 0 };
        if (now() < state.retryAt) continue;
        states.set(id, state);
        try {
          state.pts ??= await getPts(target);
          if (!Number.isInteger(state.pts) || state.pts <= 0) throw new Error("Missing channel update checkpoint");
          const difference = await getDifference(target, state.pts);
          const next = difference.pts ?? difference.dialog?.pts;
          if (!Number.isInteger(next) || next < state.pts) throw new Error("Invalid channel update checkpoint");
          await onMessages(target, difference.newMessages ?? difference.messages ?? []);
          state.pts = next;
          state.retryAt = now() + (difference.final
            ? Math.max(MIN_DELAY_MS, (difference.timeout ?? 1) * 1000)
            : MIN_DELAY_MS);
        } catch (error) {
          const floodMs = Number(error?.seconds) * 1000;
          state.retryAt = now() + Math.max(ERROR_DELAY_MS, floodMs || 0);
          onError(target, error);
          if (floodMs > 0) {
            floodUntil = state.retryAt;
            break;
          }
        }
      }
    } finally {
      running = false;
    }
  };
}
