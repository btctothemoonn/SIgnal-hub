export type SignalFeedSourceKey = "telegram" | "x";

export type SignalFeedSourceHealth = {
  enabled: boolean;
  streamConnected: boolean;
  streamDisconnectedSinceMs: number | null;
  lastReadOkAtMs: number | null;
  restError: string | null;
};

export type SignalFeedHealthState = Record<
  SignalFeedSourceKey,
  SignalFeedSourceHealth
>;

/** Wait this long after SSE disconnect before triggering a fallback REST read. */
export const STREAM_DISCONNECT_GRACE_MS = 10_000;
/**
 * Only treat a disconnect without a REST error as failed when disconnected AND
 * no successful read (REST or SSE) has arrived within this window (> 30s poll).
 */
export const STREAM_STALE_TIMEOUT_MS = 45_000;

export function createSignalFeedHealth({
  xEnabled,
  nowMs,
  initialTelegramOk = true,
  initialXOk = true,
}: {
  xEnabled: boolean;
  nowMs: number;
  initialTelegramOk?: boolean;
  initialXOk?: boolean;
}): SignalFeedHealthState {
  return {
    telegram: {
      enabled: true,
      streamConnected: false,
      streamDisconnectedSinceMs: null,
      lastReadOkAtMs: initialTelegramOk ? nowMs : null,
      restError: null,
    },
    x: {
      enabled: xEnabled,
      streamConnected: !xEnabled,
      streamDisconnectedSinceMs: null,
      lastReadOkAtMs: xEnabled && initialXOk ? nowMs : null,
      restError: null,
    },
  };
}

export function markStreamConnected(
  state: SignalFeedHealthState,
  source: SignalFeedSourceKey,
  nowMs: number,
  withData = false,
): SignalFeedHealthState {
  const prev = state[source];
  if (!prev.enabled) return state;
  return {
    ...state,
    [source]: {
      ...prev,
      streamConnected: true,
      streamDisconnectedSinceMs: null,
      lastReadOkAtMs: withData ? nowMs : prev.lastReadOkAtMs,
      restError: withData ? null : prev.restError,
    },
  };
}

export function markStreamDisconnected(
  state: SignalFeedHealthState,
  source: SignalFeedSourceKey,
  nowMs: number,
): SignalFeedHealthState {
  const prev = state[source];
  if (!prev.enabled) return state;
  return {
    ...state,
    [source]: {
      ...prev,
      streamConnected: false,
      streamDisconnectedSinceMs: prev.streamDisconnectedSinceMs ?? nowMs,
    },
  };
}

export function markRestSuccess(
  state: SignalFeedHealthState,
  source: SignalFeedSourceKey,
  nowMs: number,
): SignalFeedHealthState {
  const prev = state[source];
  if (!prev.enabled) return state;
  return {
    ...state,
    [source]: {
      ...prev,
      lastReadOkAtMs: nowMs,
      restError: null,
    },
  };
}

export function markRestFailure(
  state: SignalFeedHealthState,
  source: SignalFeedSourceKey,
  message: string,
): SignalFeedHealthState {
  const prev = state[source];
  if (!prev.enabled) return state;
  return {
    ...state,
    [source]: {
      ...prev,
      restError: message,
    },
  };
}

export type SignalFeedHealthEvaluation = {
  telegramError: string | null;
  xError: string | null;
  hasError: boolean;
  anyDisconnected: boolean;
  summaryMessage: string | null;
};

function evaluateSource(
  source: SignalFeedSourceHealth,
  nowMs: number,
  staleTimeoutMs: number,
): string | null {
  if (!source.enabled) return null;
  if (
    source.restError &&
    (!source.streamConnected || source.lastReadOkAtMs === null)
  ) {
    return source.restError;
  }
  if (source.streamDisconnectedSinceMs !== null) {
    const disconnectedFor = nowMs - source.streamDisconnectedSinceMs;
    const sinceLastRead =
      source.lastReadOkAtMs === null
        ? disconnectedFor
        : nowMs - source.lastReadOkAtMs;
    if (disconnectedFor >= staleTimeoutMs && sinceLastRead >= staleTimeoutMs) {
      return "暂时无法更新，请检查网络后重试";
    }
  }
  return null;
}

export function evaluateSignalFeedHealth(
  state: SignalFeedHealthState,
  nowMs: number,
  options: { staleTimeoutMs?: number } = {},
): SignalFeedHealthEvaluation {
  const staleTimeoutMs = options.staleTimeoutMs ?? STREAM_STALE_TIMEOUT_MS;
  const telegramError = evaluateSource(state.telegram, nowMs, staleTimeoutMs);
  const xError = evaluateSource(state.x, nowMs, staleTimeoutMs);
  const hasError = Boolean(telegramError || xError);
  const anyDisconnected =
    (state.telegram.enabled && state.telegram.streamDisconnectedSinceMs !== null) ||
    (state.x.enabled && state.x.streamDisconnectedSinceMs !== null);
  const summaryMessage =
    telegramError && xError
      ? "Telegram 与 X 信号暂时无法更新"
      : telegramError
        ? "Telegram 信号暂时无法更新"
        : xError
          ? "X 信号暂时无法更新"
          : null;
  return {
    telegramError,
    xError,
    hasError,
    anyDisconnected,
    summaryMessage,
  };
}
