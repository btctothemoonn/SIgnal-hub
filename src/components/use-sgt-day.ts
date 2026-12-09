"use client";
import { useEffect, useState } from "react";
import { msUntilNextSgtDay, sgtDayStartMs } from "@/lib/sgt-day";

/**
 * Today's 00:00 SGT as seen by the browser, re-rendering exactly when the next SGT day starts (and when a
 * background tab becomes visible again), so "today" changes drop to "—" at midnight without waiting for a poll.
 */
export function useSgtDayStart() {
  const [dayStart, setDayStart] = useState(() => sgtDayStartMs(Date.now()));
  useEffect(() => {
    let timer = 0;
    const arm = () => {
      window.clearTimeout(timer);
      // One clock read for both, so a read straddling midnight cannot leave yesterday armed for a whole day.
      const now = Date.now();
      setDayStart(sgtDayStartMs(now));
      timer = window.setTimeout(arm, msUntilNextSgtDay(now) + 50);
    };
    const onVisible = () => { if (!document.hidden) arm(); };
    arm();
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, []);
  return dayStart;
}
