"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Clipboard,
  ClipboardCheck,
  ListPlus,
  Pencil,
  Plus,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SystemHealthPanel } from "@/components/system-health-panel";
import { AiUsagePanel } from "@/components/ai-usage-panel";
import { ImportantPushSettings } from "@/components/important-push-settings";
import { NewsSoundSettings } from "@/components/news-sound-settings";
import { FetchTimeoutError, fetchWithTimeout, friendlyFetchError } from "@/lib/friendly-fetch-error";

type WatchItem = { ref: string; tags: string[] };

type RuntimeConfig = {
  telegramChannels: WatchItem[];
  twitterAccounts: WatchItem[];
};

type ConfigurationStatus = {
  summaryConfigured: boolean;
  translationConfigured: boolean;
  adminAccessConfigured: boolean;
};

type SyncResult = { username: string; warning: string | null };

type ApiResponse = {
  success: boolean;
  config?: RuntimeConfig;
  configuration?: ConfigurationStatus;
  error?: string;
  warning?: string | null;
  syncResults?: SyncResult[];
};

const emptyConfig: RuntimeConfig = {
  telegramChannels: [],
  twitterAccounts: [],
};

const emptyConfiguration: ConfigurationStatus = {
  summaryConfigured: false,
  translationConfigured: false,
  adminAccessConfigured: false,
};

async function callSettings(body: unknown): Promise<ApiResponse> {
  const response = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  let payload: ApiResponse | null = null;
  try {
    payload = (await response.json()) as ApiResponse;
  } catch {
    payload = null;
  }
  if (!response.ok || !payload) {
    return {
      success: false,
      error: friendlyFetchError(payload?.error, "操作失败，请稍后重试"),
    };
  }
  return payload;
}

const SETTINGS_FETCH_TIMEOUT_MS = 12_000;

async function fetchSettings(signal?: AbortSignal): Promise<ApiResponse> {
  try {
    const response = await fetchWithTimeout("/api/settings", {
      method: "GET",
      cache: "no-store",
      signal,
      timeoutMs: SETTINGS_FETCH_TIMEOUT_MS,
      timeoutMessage: "设置读取超时，请检查网络后重试",
    });
    let payload: ApiResponse | null = null;
    try {
      payload = (await response.json()) as ApiResponse;
    } catch {
      payload = null;
    }
    if (!response.ok || !payload) {
      return {
        success: false,
        error: friendlyFetchError(
          payload?.error,
          "设置读取失败，请检查网络后重试",
        ),
      };
    }
    return payload;
  } catch (err) {
    if (err instanceof FetchTimeoutError) {
      return {
        success: false,
        error: err.message,
      };
    }
    return {
      success: false,
      error: friendlyFetchError(err, "设置读取失败，请检查网络后重试"),
    };
  }
}

function splitInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(/[,\n\s]+/)) {
    const trimmed = piece.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function stripAt(name: string): string {
  return name.replace(/^@+/, "").trim();
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea fallback below.
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();

  try {
    return document.execCommand("copy");
  } finally {
    document.body.removeChild(textarea);
  }
}

type Kind = "telegram" | "twitter" | "ai" | "health" | "general" | "notifications";
type WatchKind = Exclude<Kind, "ai" | "health" | "general" | "notifications">;

export default function SettingsPage() {
  const [config, setConfig] = useState<RuntimeConfig>(emptyConfig);
  const [configuration, setConfiguration] =
    useState<ConfigurationStatus>(emptyConfiguration);
  const [activeKind, setActiveKind] = useState<Kind>("telegram");
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [syncResults, setSyncResults] = useState<SyncResult[] | null>(null);

  const applySettingsResult = useCallback((result: ApiResponse) => {
    if (result.success && result.config) {
      setConfig(result.config);
      if (result.configuration) setConfiguration(result.configuration);
      setLoaded(true);
      setLoadError(null);
      setError(null);
    } else {
      setLoadError(
        friendlyFetchError(result.error, "设置读取失败，请检查网络后重试"),
      );
    }
  }, []);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      applySettingsResult(await fetchSettings());
    } catch (err) {
      setLoadError(friendlyFetchError(err, "设置读取失败，请检查网络后重试"));
    } finally {
      setLoading(false);
    }
  }, [applySettingsResult]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetchSettings(controller.signal)
      .then((result) => {
        if (!active) return;
        applySettingsResult(result);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(friendlyFetchError(err, "设置读取失败，请检查网络后重试"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applySettingsResult]);

  const handleAction = useCallback(
    async (body: unknown): Promise<ApiResponse> => {
      setBusy(true);
      setError(null);
      setWarning(null);
      setSyncResults(null);
      try {
        const result = await callSettings(body);
        if (result.success && result.config) {
          setConfig(result.config);
          setLoaded(true);
          setLoadError(null);
          if (result.warning) setWarning(result.warning);
          if (result.syncResults) setSyncResults(result.syncResults);
        } else {
          setError(friendlyFetchError(result.error, "操作失败，请稍后重试"));
        }
        return result;
      } catch (err) {
        const message = friendlyFetchError(err, "网络异常，操作失败，请稍后重试");
        setError(message);
        return { success: false, error: message };
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const telegramItems = config.telegramChannels;
  const twitterItems = config.twitterAccounts;

  const sections: Array<{ kind: Kind; title: string; count?: number }> = [
    { kind: "telegram", title: "Telegram 频道", count: loaded ? telegramItems.length : undefined },
    { kind: "twitter", title: "X 博主", count: loaded ? twitterItems.length : undefined },
    { kind: "ai", title: "AI 配置" },
    { kind: "health", title: "信息健康" },
    { kind: "notifications", title: "重要通知" },
    { kind: "general", title: "通用" },
  ];

  return (
    <AppShell
      activeNav="settings"
      subtitle="监控源 / AI 配置 / 系统健康"
      mainClassName="mx-auto min-h-0 w-full max-w-[1180px] overflow-x-hidden px-4 py-5 sm:px-6 lg:py-7"
    >
      <div data-settings-workspace className="flex w-full flex-col gap-4 text-foreground">
        <header className="flex items-center justify-between gap-4 border-b border-line/70 pb-4">
          <div className="flex items-baseline gap-3">
            <h1 className="text-2xl font-semibold text-foreground">
              监控设置
            </h1>
          </div>
          <p className="hidden text-xs text-muted sm:block">
            配置实时生效并自动持久化
          </p>
        </header>

        <div className="grid min-w-0 gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
          <nav
            data-settings-category-tabs
            aria-label="设置分类"
            className="flex min-w-0 gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden lg:flex-col lg:gap-1 lg:overflow-visible lg:pb-0"
          >
            {sections.map((section) => {
              const isActive = section.kind === activeKind;
              return (
                <button
                  key={section.kind}
                  onClick={() => setActiveKind(section.kind)}
                  className={
                    "flex shrink-0 items-center justify-between rounded-lg border px-3 py-2 text-sm transition-colors lg:w-full " +
                    (isActive
                      ? "border-accent/45 bg-accent-soft text-foreground shadow-sm"
                      : "border-line/70 bg-panel-strong/90 text-muted hover:border-accent/30 hover:bg-accent-soft/70 hover:text-foreground")
                  }
                >
                  <span className="font-medium">{section.title}</span>
                  {section.count === undefined ? null : (
                    <span
                      className={
                        "ml-2 rounded-md px-2 py-0.5 text-[11px] " +
                        (isActive
                          ? "bg-accent/15 text-accent"
                          : "bg-line/60 text-muted")
                      }
                    >
                      {section.count}
                    </span>
                  )}
                </button>
              );
            })}
            <Link
              href="/settings/rpc"
              className="flex shrink-0 items-center justify-between rounded-lg border border-line/70 bg-panel-strong/90 px-3 py-2 text-sm text-muted transition-colors hover:border-accent/30 hover:bg-accent-soft/70 hover:text-foreground lg:w-full"
            >
              <span className="font-medium">RPC 额度与用量</span>
              <ArrowUpRight aria-hidden="true" size={14} className="ml-2 shrink-0 text-muted" />
            </Link>
          </nav>

          <section data-settings-editor className="min-w-0">
            {activeKind === "notifications" ? (
              <div className="space-y-4">
                <NewsSoundSettings variant="card" />
                <ImportantPushSettings />
                <AiUsagePanel />
              </div>
            ) : activeKind === "health" ? (
              <SystemHealthPanel />
            ) : loading && !loaded ? (
              <div
                role="status"
                className="rounded-lg border border-line/70 bg-panel-strong p-6 text-sm text-muted shadow-sm"
              >
                正在加载设置...
              </div>
            ) : !loaded && loadError ? (
              <div
                role="alert"
                data-settings-load-error
                className="space-y-3 rounded-lg border border-danger/35 bg-panel-strong p-6 text-sm shadow-sm"
              >
                <p className="font-semibold text-danger">设置读取失败</p>
                <p className="text-xs leading-5 text-muted">
                  {loadError}。读取成功前不显示空白名单，以免误判现有配置。
                </p>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void loadSettings()}
                  className="inline-flex h-9 items-center justify-center rounded-md border border-line bg-workspace-surface-raised px-3.5 text-xs font-semibold text-foreground transition-colors hover:border-accent/60 hover:text-accent disabled:opacity-60"
                >
                  {loading ? "读取中..." : "重试读取"}
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {loadError && loaded ? (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft px-3.5 py-2.5 text-xs text-danger"
                  >
                    <span>刷新设置失败，当前显示上次读取的配置：{loadError}</span>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void loadSettings()}
                      className="rounded-md border border-danger/40 bg-panel px-2.5 py-1 text-xs font-semibold text-danger transition-colors hover:bg-panel-strong disabled:opacity-60"
                    >
                      {loading ? "读取中..." : "重试读取"}
                    </button>
                  </div>
                ) : null}
                {activeKind === "ai" ? (
                  <ConfigurationStatusPanel
                    title="AI 配置"
                    description="凭据状态由服务器环境读取，不会向浏览器返回密钥。"
                    items={[
                      {
                        label: "摘要生成",
                        configured: configuration.summaryConfigured,
                      },
                      {
                        label: "内容翻译",
                        configured: configuration.translationConfigured,
                      },
                    ]}
                  />
                ) : activeKind === "general" ? (
                  <ConfigurationStatusPanel
                    title="通用"
                    description="环境变量由 VPS 管理，需在服务器上修改，无法在浏览器中编辑。"
                    items={[
                      {
                        label: "管理员密码与访问",
                        configured: configuration.adminAccessConfigured,
                      },
                    ]}
                  />
                ) : activeKind === "telegram" ? (
                  <WatchListPanel
                    key="telegram"
                    kind="telegram"
                    items={telegramItems}
                    busy={busy}
                    error={error}
                    warning={warning}
                    syncResults={null}
                    handleAction={handleAction}
                  />
                ) : (
                  <WatchListPanel
                    key="twitter"
                    kind="twitter"
                    items={twitterItems}
                    busy={busy}
                    error={error}
                    warning={warning}
                    syncResults={syncResults}
                    handleAction={handleAction}
                  />
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </AppShell>
  );
}

type ConfigurationStatusPanelProps = {
  title: string;
  description: string;
  items: Array<{ label: string; configured: boolean }>;
};

function ConfigurationStatusPanel({
  title,
  description,
  items,
}: ConfigurationStatusPanelProps) {
  return (
    <div className="rounded-lg border border-line/70 bg-panel-strong p-4 shadow-sm sm:p-5">
      <div className="border-b border-line/70 pb-4">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <p className="mt-1 text-xs leading-5 text-muted">{description}</p>
      </div>
      <div className="mt-4 divide-y divide-line/70 rounded-md border border-line/70 bg-panel">
        {items.map((item) => (
          <div
            key={item.label}
            className="flex items-center justify-between gap-3 px-3 py-3"
          >
            <span className="text-sm font-medium text-foreground">{item.label}</span>
            <span
              className={
                "shrink-0 rounded-md border px-2 py-1 text-xs font-semibold " +
                (item.configured
                  ? "border-success/35 bg-success-soft text-success"
                  : "border-line/70 bg-background text-muted")
              }
            >
              {item.configured ? "已配置" : "未配置"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

type WatchListPanelProps = {
  kind: WatchKind;
  items: WatchItem[];
  busy: boolean;
  error: string | null;
  warning: string | null;
  syncResults: SyncResult[] | null;
  handleAction: (body: unknown) => Promise<ApiResponse>;
};

function WatchListPanel({
  kind,
  items,
  busy,
  error,
  warning,
  syncResults,
  handleAction,
}: WatchListPanelProps) {
  const [query, setQuery] = useState("");
  const [singleInput, setSingleInput] = useState("");
  const [batchInput, setBatchInput] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);

  const label = kind === "telegram" ? "Telegram 频道" : "X 博主";
  const placeholder = kind === "telegram" ? "@channel 或 t.me/..." : "elonmusk";
  const displayName = (ref: string) => (kind === "twitter" ? `@${ref}` : ref);
  const copyAllLabel =
    kind === "telegram"
      ? "\u590d\u5236\u9891\u9053\u6e05\u5355"
      : "\u590d\u5236 X \u6e05\u5355";

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.ref.toLowerCase().includes(q) ||
        item.tags.some((tag) => tag.toLowerCase().includes(q)),
    );
  }, [items, query]);

  async function addSingle() {
    const value = singleInput.trim();
    if (!value) return;
    const cleaned = kind === "twitter" ? stripAt(value) : value;
    if (!cleaned) return;
    const body =
      kind === "telegram"
        ? { action: "telegram.add", ref: cleaned }
        : { action: "twitter.add", username: cleaned };
    const result = await handleAction(body);
    if (result.success) setSingleInput("");
  }

  async function addBatch() {
    const rawList = splitInput(batchInput);
    const cleaned =
      kind === "twitter" ? rawList.map(stripAt).filter(Boolean) : rawList;
    if (cleaned.length === 0) return;
    const body =
      kind === "telegram"
        ? { action: "telegram.batchAdd", refs: cleaned }
        : { action: "twitter.batchAdd", usernames: cleaned };
    const result = await handleAction(body);
    if (result.success) {
      setBatchInput("");
      setBatchOpen(false);
    }
  }

  async function remove(ref: string) {
    const body =
      kind === "telegram"
        ? { action: "telegram.remove", ref }
        : { action: "twitter.remove", username: ref };
    await handleAction(body);
  }

  async function saveTags(ref: string, tags: string[]) {
    const body =
      kind === "telegram"
        ? { action: "telegram.setTags", ref, tags }
        : { action: "twitter.setTags", username: ref, tags };
    await handleAction(body);
  }

  const failedSyncs =
    kind === "twitter" && syncResults
      ? syncResults.filter((r) => r.warning)
      : [];
  const previewBatch =
    kind === "twitter"
      ? splitInput(batchInput).map(stripAt).filter(Boolean)
      : splitInput(batchInput);

  return (
    <div className="rounded-lg border border-line/70 bg-panel-strong p-4 shadow-sm sm:p-5">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <h2 className="shrink-0 whitespace-nowrap text-base font-semibold text-foreground">
          {label}
          <span className="ml-2 text-xs font-normal text-muted">
            {items.length} 条
          </span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <CopyWatchListButton
            disabled={filtered.length === 0}
            label={copyAllLabel}
            text={filtered.map((item) => displayName(item.ref)).join("\n")}
          />
          <input
            type="text"
            aria-label={`搜索${label}`}
            placeholder="搜索 名称 / tag"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full rounded-md border border-line/70 bg-background/55 px-3 py-1.5 text-base text-foreground placeholder:text-muted focus:border-accent focus:outline-none sm:w-48 sm:text-xs"
          />
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <input
          type="text"
          aria-label={`添加${label}`}
          placeholder={placeholder}
          value={singleInput}
          onChange={(e) => setSingleInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void addSingle();
          }}
          disabled={busy}
          className="min-w-0 flex-1 rounded-md border border-line/70 bg-background/55 px-4 py-2 text-base text-foreground placeholder:text-muted focus:border-accent focus:outline-none sm:text-sm"
        />
        <button
          onClick={addSingle}
          disabled={busy || !singleInput.trim()}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-contrast shadow-sm transition-colors hover:bg-accent/90 disabled:opacity-40"
        >
          <Plus aria-hidden="true" size={15} />
          添加
        </button>
        <button
          onClick={() => setBatchOpen((v) => !v)}
          className="inline-flex items-center justify-center gap-1.5 rounded-md border border-line/70 bg-panel px-4 py-2 text-sm font-medium text-foreground transition-colors hover:border-accent/35 hover:bg-accent-soft hover:text-accent"
        >
          <ListPlus aria-hidden="true" size={15} />
          {batchOpen ? "收起批量" : "批量粘贴"}
        </button>
      </div>

      {batchOpen ? (
        <div className="mt-3 rounded-md border border-line/70 bg-panel p-3">
          <textarea
            value={batchInput}
            onChange={(e) => setBatchInput(e.target.value)}
            disabled={busy}
            rows={4}
            placeholder={
              kind === "telegram"
                ? "多个频道用逗号/换行分隔\n@channel1, @channel2\n@channel3"
                : "多个账号用逗号/换行分隔\nelonmusk, VitalikButerin\ncz_binance"
            }
            className="w-full resize-y rounded-md border border-line/70 bg-background/60 px-3 py-2 text-sm text-foreground focus:border-accent focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <p className="text-xs text-muted">
              解析到 {previewBatch.length} 条
              {previewBatch.length > 0 ? ":" + previewBatch.slice(0, 3).join(", ") : ""}
              {previewBatch.length > 3 ? ` 等 ${previewBatch.length} 条` : ""}
            </p>
            <button
              onClick={addBatch}
              disabled={busy || previewBatch.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-contrast shadow-sm transition-colors hover:bg-accent/90 disabled:opacity-40"
            >
              <Plus aria-hidden="true" size={15} />
              添加 {previewBatch.length} 条
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="mt-3 rounded-md bg-danger-soft px-3 py-2 text-xs text-danger">
          {error}
        </p>
      ) : null}
      {warning ? (
        <p className="mt-3 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
          {warning}
        </p>
      ) : null}
      {failedSyncs.length > 0 ? (
        <details className="mt-3 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
          <summary className="cursor-pointer font-medium">
            {failedSyncs.length} 条已保存但采集同步失败,点开查看
          </summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {failedSyncs.map((r) => (
              <li key={r.username}>
                <span className="font-mono">@{r.username}</span> — {r.warning}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <div className="mt-4 flex flex-col gap-2">
        {filtered.length === 0 ? (
          <p className="rounded-md border border-dashed border-line/70 bg-panel px-3 py-6 text-center text-xs text-muted">
            {items.length === 0
              ? `还没添加 ${label}。`
              : "没有匹配的条目。"}
          </p>
        ) : (
          filtered.map((item) => (
            <WatchItemRow
              key={item.ref}
              displayName={displayName(item.ref)}
              item={item}
              busy={busy}
              copyText={displayName(item.ref)}
              onRemove={() => remove(item.ref)}
              onSaveTags={(tags) => saveTags(item.ref, tags)}
            />
          ))
        )}
      </div>

      <p className="mt-5 text-xs leading-5 text-muted">
        {kind === "telegram"
          ? "Telegram 频道保存后立即热更新下一次抓取。"
          : "X 账号保存后同步到 985 监控名单；发现公开新帖漏收时，后台会将对应博主转入 VPS 采集。"}
      </p>
    </div>
  );
}

function CopyWatchListButton({
  disabled = false,
  label = "\u590d\u5236",
  text,
}: {
  disabled?: boolean;
  label?: string;
  text: string;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const buttonText =
    status === "copied"
      ? "\u5df2\u590d\u5236"
      : status === "failed"
        ? "\u590d\u5236\u5931\u8d25"
        : label;

  return (
    <button
      type="button"
      onClick={() => {
        if (!text.trim()) return;
        void copyToClipboard(text).then((ok) => {
          setStatus(ok ? "copied" : "failed");
          window.setTimeout(() => setStatus("idle"), 1500);
        });
      }}
      disabled={disabled || !text.trim()}
      className="inline-flex items-center gap-1.5 rounded-md border border-line/70 bg-panel px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-accent/35 hover:bg-accent-soft hover:text-accent disabled:opacity-40"
    >
      {status === "copied" ? (
        <ClipboardCheck aria-hidden="true" size={14} />
      ) : (
        <Clipboard aria-hidden="true" size={14} />
      )}
      {buttonText}
    </button>
  );
}

type WatchItemRowProps = {
  displayName: string;
  item: WatchItem;
  busy: boolean;
  copyText: string;
  onRemove: () => void | Promise<void>;
  onSaveTags: (tags: string[]) => void | Promise<void>;
};

function WatchItemRow({
  displayName,
  item,
  busy,
  copyText,
  onRemove,
  onSaveTags,
}: WatchItemRowProps) {
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState(item.tags.join(", "));

  async function save() {
    const tags = input
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    await onSaveTags(tags);
    setEditing(false);
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-line/70 bg-panel px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm text-foreground">{displayName}</span>
        {editing ? null : item.tags.length === 0 ? (
          <span className="text-xs text-muted">无标签</span>
        ) : (
          item.tags.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center rounded-md bg-accent-soft px-2 py-0.5 text-[11px] text-accent"
            >
              {tag}
            </span>
          ))
        )}
      </div>
      <div
        data-settings-item-actions
        className="flex min-w-0 flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center"
      >
        {editing ? (
          <div
            data-settings-edit-controls
            className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void save();
                if (e.key === "Escape") {
                  setInput(item.tags.join(", "));
                  setEditing(false);
                }
              }}
              placeholder="多个 tag 用逗号分隔"
              className="min-w-0 w-full rounded-md border border-line/70 bg-background/60 px-3 py-1.5 text-xs text-foreground focus:border-accent focus:outline-none sm:w-48"
              autoFocus
            />
            <button
              onClick={save}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-contrast shadow-sm transition-colors hover:bg-accent/90 disabled:opacity-40"
            >
              <Save aria-hidden="true" size={14} />
              保存
            </button>
            <button
              onClick={() => {
                setInput(item.tags.join(", "));
                setEditing(false);
              }}
              className="inline-flex items-center gap-1 text-xs text-muted hover:text-foreground"
            >
              <X aria-hidden="true" size={14} />
              取消
            </button>
          </div>
        ) : (
          <>
            <CopyWatchListButton text={copyText} />
            <button
              onClick={() => {
                setInput(item.tags.join(", "));
                setEditing(true);
              }}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-md border border-line/70 bg-panel-strong px-3 py-1.5 text-xs text-muted hover:border-accent/35 hover:bg-accent-soft hover:text-accent"
            >
              <Pencil aria-hidden="true" size={14} />
              编辑 tag
            </button>
            <button
              onClick={() => void onRemove()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-md border border-line/70 bg-panel-strong px-3 py-1.5 text-xs text-muted hover:bg-danger-soft hover:text-danger"
            >
              <Trash2 aria-hidden="true" size={14} />
              删除
            </button>
          </>
        )}
      </div>
    </div>
  );
}
