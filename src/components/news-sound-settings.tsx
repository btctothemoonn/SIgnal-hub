"use client";

import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";
import { Bell, BellOff, Search, Volume1, Volume2, VolumeX, X } from "lucide-react";
import {
  countSelectedNewsSoundRules,
  hasActiveNewsSoundRules,
  isNewsSoundChannelEnabled,
  isNewsSoundSourceEnabled,
  NEWS_SOUND_MAX_VOLUME,
  NEWS_SOUND_MIN_VOLUME,
  NEWS_SOUND_MORE_CHANNELS,
  NEWS_SOUND_PRIMARY_CHANNELS,
  normalizeNewsSoundSourceKey,
} from "@/lib/news-sound-config";
import {
  setNewsSoundEnabled,
  setNewsSoundVolumeSetting,
  testPlayNewsSound,
  toggleNewsSoundChannelSetting,
  toggleNewsSoundSourceSetting,
  unlockNewsSoundAudio,
  useNewsSoundState,
} from "@/lib/news-sound-runtime";
import type { NewsSourceSummary } from "@/lib/news-terminal-types";

type SourceOption = {
  key: string;
  source: string;
  name: string;
  count24h?: number;
  count?: number;
};

export function NewsSoundSettings({
  variant = "card",
  sources: suppliedSources,
  onClose,
}: {
  variant?: "card" | "terminal";
  sources?: readonly NewsSourceSummary[];
  onClose?: () => void;
}) {
  const { prefs, audioState, prefsSaveFailed } = useNewsSoundState();
  const volumeInputId = useId();
  const [fetchedSources, setFetchedSources] = useState<NewsSourceSummary[]>([]);
  const [sourceQuery, setSourceQuery] = useState("");
  const [testNotice, setTestNotice] = useState<string | null>(null);
  const testNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (testNoticeTimerRef.current !== null) {
        window.clearTimeout(testNoticeTimerRef.current);
        testNoticeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (suppliedSources) return;
    if (typeof fetch !== "function") return;
    const controller = new AbortController();
    void fetch("/api/eqn-news/sources", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok || controller.signal.aborted) return;
        const data = (await response.json()) as { sources?: NewsSourceSummary[] };
        if (!controller.signal.aborted && Array.isArray(data.sources)) {
          setFetchedSources(data.sources);
        }
      })
      .catch(() => {
        /* Sources list remains optional when offline. */
      });
    return () => controller.abort();
  }, [suppliedSources]);

  const effectiveSources = useMemo<SourceOption[]>(() => {
    const raw = suppliedSources ?? fetchedSources;
    const byKey = new Map<string, SourceOption>();
    for (const item of raw) {
      if (item.blocked) continue;
      const key = normalizeNewsSoundSourceKey(item.source);
      if (!key || byKey.has(key)) continue;
      byKey.set(key, {
        key,
        source: item.source,
        name: item.name || item.source,
        count24h: item.count24h,
        count: item.count,
      });
    }
    // Keep any previously saved sources visible so users can always turn them off.
    for (const savedKey of prefs.sources) {
      if (!byKey.has(savedKey)) {
        byKey.set(savedKey, {
          key: savedKey,
          source: savedKey,
          name: savedKey === "apewire" ? "ApeWire" : savedKey,
        });
      }
    }
    // Ensure ApeWire is easy to configure even before its first message arrives.
    if (!byKey.has("apewire")) {
      byKey.set("apewire", {
        key: "apewire",
        source: "apewire",
        name: "ApeWire",
      });
    }
    return [...byKey.values()];
  }, [suppliedSources, fetchedSources, prefs.sources]);

  const filteredSources = useMemo(() => {
    const q = sourceQuery.trim().toLowerCase();
    if (!q) return effectiveSources;
    return effectiveSources.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.source.toLowerCase().includes(q),
    );
  }, [effectiveSources, sourceQuery]);

  const selectedCount = countSelectedNewsSoundRules(prefs);
  const active = hasActiveNewsSoundRules(prefs);

  const handleTest = async () => {
    const ok = await testPlayNewsSound();
    if (prefs.volume <= 0) {
      setTestNotice("当前音量为 0%（静音），调高滑块即可试听");
    } else {
      setTestNotice(ok ? `已按 ${prefs.volume}% 音量播放提示音` : "当前浏览器未能播放提示音");
    }
    if (testNoticeTimerRef.current !== null) {
      window.clearTimeout(testNoticeTimerRef.current);
    }
    testNoticeTimerRef.current = window.setTimeout(() => {
      testNoticeTimerRef.current = null;
      setTestNotice(null);
    }, 2_000);
  };

  const containerClass =
    variant === "card"
      ? "rounded-xl border border-workspace-line-strong bg-workspace-surface p-4 sm:p-5"
      : "border-b border-workspace-line-strong bg-workspace-toolbar px-3.5 py-3 text-xs";

  return (
    <section
      data-news-sound-settings={variant}
      aria-label="新闻提示音设置"
      className={containerClass}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
            {active ? (
              <Volume2 aria-hidden className="h-4 w-4 text-accent" />
            ) : (
              <VolumeX aria-hidden className="h-4 w-4 text-muted" />
            )}
            新闻提示音
          </span>
          <span className="rounded-md bg-workspace-surface-raised px-2 py-0.5 text-[11px] font-medium text-muted">
            {!prefs.enabled
              ? `总开关已静音（已选 ${selectedCount} 项）`
              : selectedCount > 0
                ? `已开启 ${selectedCount} 项 · 全站生效`
                : "默认全部关闭"}
          </span>
          {active && audioState === "locked" ? (
            <button
              type="button"
              onClick={() => void unlockNewsSoundAudio()}
              className="rounded-md border border-accent/45 bg-accent-soft px-2 py-0.5 text-[11px] font-semibold text-accent transition-colors hover:bg-accent/20"
            >
              点此解锁浏览器声音
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-workspace-line-strong bg-workspace-surface-raised px-2.5 py-1 text-xs font-medium text-foreground">
            <input
              type="checkbox"
              aria-label="新闻提示音总开关"
              checked={prefs.enabled}
              onChange={(event) => setNewsSoundEnabled(event.target.checked)}
              className="accent-accent"
            />
            <span>总开关</span>
          </label>
          <button
            type="button"
            onClick={() => void handleTest()}
            className="inline-flex items-center gap-1 rounded-lg border border-workspace-line-strong bg-workspace-surface-raised px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-accent/40 hover:text-accent"
          >
            <Volume2 aria-hidden className="h-3.5 w-3.5" />
            试听提示音
          </button>
          {onClose ? (
            <button
              type="button"
              aria-label="关闭提示音设置"
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-workspace-surface-raised hover:text-foreground"
            >
              <X aria-hidden className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      <p className="mt-1.5 text-xs leading-5 text-muted">
        按频道或来源勾选是否响铃，默认全部不响。开启后在网站任意页面（含后台标签页）收到新消息时响一次，多标签页自动去重不重复响。
        {testNotice ? (
          <span role="status" className="ml-2 font-medium text-accent">
            {testNotice}
          </span>
        ) : null}
      </p>

      <div
        data-news-sound-volume-control
        className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-workspace-line-strong bg-workspace-surface-raised px-3 py-2"
      >
        <label
          htmlFor={volumeInputId}
          className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground"
        >
          {prefs.volume <= 0 ? (
            <VolumeX aria-hidden className="h-3.5 w-3.5 text-muted" />
          ) : prefs.volume < 50 ? (
            <Volume1 aria-hidden className="h-3.5 w-3.5 text-accent" />
          ) : (
            <Volume2 aria-hidden className="h-3.5 w-3.5 text-accent" />
          )}
          <span>提示音音量</span>
        </label>
        <div className="flex min-w-[10rem] flex-1 items-center gap-2.5">
          <input
            id={volumeInputId}
            type="range"
            min={NEWS_SOUND_MIN_VOLUME}
            max={NEWS_SOUND_MAX_VOLUME}
            step={1}
            value={prefs.volume}
            aria-valuemin={NEWS_SOUND_MIN_VOLUME}
            aria-valuemax={NEWS_SOUND_MAX_VOLUME}
            aria-valuenow={prefs.volume}
            aria-valuetext={`${prefs.volume}%`}
            onChange={(event) => setNewsSoundVolumeSetting(Number(event.target.value))}
            style={{ "--volume-pct": `${prefs.volume}%` } as CSSProperties}
            className="news-sound-volume-slider w-full min-w-0 flex-1"
          />
          <output
            htmlFor={volumeInputId}
            data-news-sound-volume-value
            className={[
              "w-10 shrink-0 text-right font-mono text-xs font-semibold tabular-nums",
              prefs.volume <= 0 ? "text-muted" : "text-foreground",
            ].join(" ")}
          >
            {prefs.volume}%
          </output>
        </div>
        {prefsSaveFailed ? (
          <p
            role="alert"
            data-news-sound-save-warning
            className="w-full text-[11px] font-medium text-warning"
          >
            保存失败，仅本次有效
          </p>
        ) : null}
      </div>

      <div className="mt-3 space-y-3">
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-muted">
              频道提示音（{prefs.channels.length} / {NEWS_SOUND_PRIMARY_CHANNELS.length + NEWS_SOUND_MORE_CHANNELS.length}）
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {[...NEWS_SOUND_PRIMARY_CHANNELS, ...NEWS_SOUND_MORE_CHANNELS].map((channel) => {
              const checked = isNewsSoundChannelEnabled(prefs, channel.key);
              return (
                <button
                  key={channel.key}
                  type="button"
                  aria-pressed={checked}
                  aria-label={`频道 ${channel.label} 提示音`}
                  onClick={() => toggleNewsSoundChannelSetting(channel.key)}
                  className={[
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                    checked
                      ? "border-accent/50 bg-accent-soft text-accent"
                      : "border-workspace-line-strong bg-workspace-surface-raised text-muted hover:text-foreground",
                  ].join(" ")}
                >
                  {checked ? (
                    <Bell aria-hidden className="h-3 w-3 shrink-0" />
                  ) : (
                    <BellOff aria-hidden className="h-3 w-3 shrink-0 opacity-65" />
                  )}
                  <span>{channel.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="border-t border-workspace-line-strong pt-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-muted">
              来源提示音（含 ApeWire 等，已开 {prefs.sources.length} 项）
            </span>
            {effectiveSources.length > 6 ? (
              <label className="flex items-center gap-1.5 rounded-lg border border-workspace-line-strong bg-workspace-surface-raised px-2 py-1 text-xs text-muted">
                <Search aria-hidden className="h-3 w-3 shrink-0" />
                <input
                  type="text"
                  aria-label="筛选提示音来源"
                  placeholder="筛选来源"
                  value={sourceQuery}
                  onChange={(event) => setSourceQuery(event.target.value)}
                  className="w-32 bg-transparent text-xs text-foreground outline-none placeholder:text-muted"
                />
              </label>
            ) : null}
          </div>
          <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
            {filteredSources.map((item) => {
              const checked = isNewsSoundSourceEnabled(prefs, item.source);
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={checked}
                  aria-label={`来源 ${item.name} 提示音`}
                  onClick={() => toggleNewsSoundSourceSetting(item.source)}
                  className={[
                    "flex min-h-8 items-center justify-between gap-2 rounded-lg border px-2.5 py-1 text-left text-xs transition-colors",
                    checked
                      ? "border-accent/50 bg-accent-soft text-accent"
                      : "border-workspace-line-strong bg-workspace-surface-raised text-foreground/85 hover:border-accent/25 hover:text-foreground",
                  ].join(" ")}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {checked ? (
                      <Bell aria-hidden className="h-3 w-3 shrink-0" />
                    ) : (
                      <BellOff aria-hidden className="h-3 w-3 shrink-0 text-muted opacity-65" />
                    )}
                    <span className="truncate font-medium">{item.name}</span>
                  </span>
                  {item.count24h !== undefined && item.count !== undefined ? (
                    <small className="shrink-0 font-mono text-[10px] text-muted">
                      {item.count24h}/{item.count}
                    </small>
                  ) : null}
                </button>
              );
            })}
            {!filteredSources.length ? (
              <span className="text-xs text-muted">暂无匹配来源</span>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
