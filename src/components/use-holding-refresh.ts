"use client";

import { useCallback, useEffect, useRef } from "react";

export type HoldingRefreshMode = "initial" | "automatic" | "manual";

export function useHoldingRefresh(
  enabled: boolean,
  load: (signal: AbortSignal, mode: HoldingRefreshMode) => Promise<void>,
) {
  const manual = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let pending: AbortController | null = null;
    let initialTimer: number | undefined;
    let interval: number | undefined;

    function pause() {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      pending?.abort();
      pending = null;
    }

    async function refresh(mode: HoldingRefreshMode) {
      if (document.visibilityState !== "visible") return;
      if (pending && mode !== "manual") return;
      pending?.abort();
      const request = new AbortController();
      pending = request;
      try {
        await load(request.signal, mode);
      } finally {
        if (pending === request) pending = null;
      }
    }

    function start(initial: boolean) {
      if (document.visibilityState !== "visible") return;
      if (initial) initialTimer = window.setTimeout(() => void refresh("initial"), 0);
      else void refresh("automatic");
      interval = window.setInterval(() => void refresh("automatic"), 30_000);
    }

    function onVisibility() {
      pause();
      start(false);
    }

    manual.current = () => refresh("manual");
    document.addEventListener("visibilitychange", onVisibility);
    start(true);
    return () => {
      manual.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      pause();
    };
  }, [enabled, load]);

  return useCallback(() => manual.current?.(), []);
}
