"use client";

import { useEffect } from "react";
import { Volume2 } from "lucide-react";
import { hasActiveNewsSoundRules } from "@/lib/news-sound-config";
import {
  acquireNewsSoundMonitor,
  unlockNewsSoundAudio,
  useNewsSoundState,
} from "@/lib/news-sound-runtime";

/**
 * Mounted once inside AppShell so every authenticated page participates in
 * global news sound monitoring (single SSE connection, multi-tab leader lock).
 * Displays a corner unlock prompt only when at least one channel/source sound
 * rule is enabled and the browser has not yet unlocked AudioContext in this tab.
 */
export function NewsSoundMonitor() {
  const { prefs, audioState, missedWhileLocked, hydrated } = useNewsSoundState();
  const active = hydrated && hasActiveNewsSoundRules(prefs);
  const needsUnlock = active && audioState === "locked";

  useEffect(() => acquireNewsSoundMonitor(), []);

  useEffect(() => {
    if (!needsUnlock) return;
    const handleGesture = () => {
      void unlockNewsSoundAudio();
    };
    window.addEventListener("click", handleGesture);
    window.addEventListener("keydown", handleGesture);
    return () => {
      window.removeEventListener("click", handleGesture);
      window.removeEventListener("keydown", handleGesture);
    };
  }, [needsUnlock]);

  if (!needsUnlock) return null;

  return (
    <div
      data-news-sound-unlock
      className="fixed right-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-50 lg:bottom-4"
    >
      <button
        type="button"
        onClick={() => {
          void unlockNewsSoundAudio();
        }}
        className="group flex items-center gap-2.5 rounded-full border border-accent/55 bg-workspace-surface/95 px-4 py-2.5 text-xs font-semibold text-foreground shadow-[0_10px_28px_-10px_rgba(0,0,0,0.45)] backdrop-blur-xl transition-all hover:border-accent hover:bg-workspace-surface-raised active:scale-[0.98]"
      >
        <span className="relative flex h-2.5 w-2.5 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-75" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent" />
        </span>
        <Volume2 aria-hidden className="h-4 w-4 shrink-0 text-accent" />
        <span className="whitespace-nowrap">
          {missedWhileLocked ? "有新消息 · 点一下开启新闻提示音" : "点一下开启新闻提示音"}
        </span>
      </button>
    </div>
  );
}
