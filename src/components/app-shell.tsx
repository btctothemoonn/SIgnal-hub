"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  ChartNoAxesCombined,
  ClipboardCheck,
  Crosshair,
  Ellipsis,
  LogOut,
  Newspaper,
  Radar,
  Settings,
  Sparkles,
  WalletCards,
} from "lucide-react";
import { ThemeToggle } from "@/components/theme-toggle";
import { DeploymentUpdateNotice } from "@/components/deployment-update-notice";
import { SignalLogo, SignalWordmark } from "@/components/signal-logo";
import { overflowMobileNavItems, primaryMobileNavItems } from "@/lib/app-shell-navigation";
import { getPushLogoutFields } from "@/lib/web-push-client";

export type AppShellNavKey =
  | "signals"
  | "alerts"
  | "news"
  | "intel"
  | "holding"
  | "stocks"
  | "review"
  | "watch"
  | "settings";

export type AppShellStatusPill = {
  label: string;
  children: ReactNode;
  status: string;
  tone?: string;
};

type ShellNavItemConfig = {
  key: AppShellNavKey;
  label: string;
  mobileLabel?: string;
  href: string;
  icon: typeof Activity;
};

const shellNavItems: readonly ShellNavItemConfig[] = [
  { key: "signals", label: "信号", href: "/", icon: Activity },
  { key: "alerts", label: "异动", href: "/alerts", icon: Radar },
  { key: "news", label: "新闻交易", mobileLabel: "新闻", href: "/news", icon: Newspaper },
  {
    key: "intel",
    label: "AI+币圈情报站",
    mobileLabel: "AI情报",
    href: "/intel",
    icon: Sparkles,
  },
  { key: "holding", label: "Holding", href: "/holding", icon: WalletCards },
  { key: "stocks", label: "STOCKS", href: "/stocks", icon: ChartNoAxesCombined },
  { key: "watch", label: "重点币", href: "/watch", icon: Crosshair },
  { key: "review", label: "复盘", href: "/review", icon: ClipboardCheck },
  { key: "settings", label: "设置", href: "/settings", icon: Settings },
] as const;

const primaryShellNavItems = shellNavItems.filter(
  (item) => item.key !== "settings",
);
const settingsShellNavItem = shellNavItems.find(
  (item) => item.key === "settings",
);
const mobileShellNavItems = primaryMobileNavItems(shellNavItems);
const mobileOverflowNavItems = overflowMobileNavItems(shellNavItems);
const NAV_PENDING_TIMEOUT_MS = 1_500;

const shellIconButtonClassName =
  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-workspace-line-strong bg-workspace-surface text-muted transition-colors";

function ShellNavItem({
  item,
  active,
  iconOnly = false,
  onActivate,
  onWarm,
}: {
  item: ShellNavItemConfig;
  active: boolean;
  iconOnly?: boolean;
  onActivate: (key: AppShellNavKey) => void;
  onWarm?: (item: ShellNavItemConfig) => void;
}) {
  const Icon = item.icon;

  return (
    <Link
      href={item.href}
      title={item.label}
      aria-label={item.label}
      aria-current={active ? "page" : undefined}
      onClick={() => onActivate(item.key)}
      onFocus={() => {
        onActivate(item.key);
        onWarm?.(item);
      }}
      onPointerDown={() => {
        onActivate(item.key);
        onWarm?.(item);
      }}
      onPointerEnter={() => onWarm?.(item)}
      className={[
        "group inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-full text-[13.5px] font-semibold transition-all duration-75 active:scale-[0.98]",
        iconOnly ? "w-9" : "px-3.5",
        active
          ? "bg-brand text-brand-contrast shadow-[0_6px_18px_-10px_var(--brand)]"
          : "text-muted hover:bg-workspace-surface hover:text-foreground",
      ].join(" ")}
    >
      <Icon
        aria-hidden
        className={[
          "h-4 w-4 shrink-0 transition-colors",
          active
            ? "text-brand-contrast"
            : "text-muted group-hover:text-foreground",
          iconOnly ? "" : "hidden xl:block",
        ].join(" ")}
      />
      {iconOnly ? null : <span className="whitespace-nowrap">{item.label}</span>}
    </Link>
  );
}

function StatusPill({
  label,
  children,
  status,
  tone = "text-success",
}: AppShellStatusPill) {
  return (
    <div className="hidden h-9 items-center gap-2 rounded-full border border-workspace-line-strong bg-workspace-surface px-3.5 text-xs text-muted sm:inline-flex">
      <span className="font-semibold text-foreground">{label}</span>
      <span>{children}</span>
      <span className="h-1 w-1 rounded-full bg-line" />
      <span className={tone}>{status}</span>
    </div>
  );
}

export function AppShell({
  activeNav,
  children,
  statusPills = [],
  subtitle = "",
  mainClassName = "mx-auto w-full max-w-[1780px] min-h-0 px-3 py-4 sm:px-5",
}: {
  activeNav: AppShellNavKey;
  children: ReactNode;
  statusPills?: AppShellStatusPill[];
  subtitle?: string;
  mainClassName?: string;
}) {
  const router = useRouter();
  const [pendingNav, setPendingNav] = useState<{
    origin: AppShellNavKey;
    target: AppShellNavKey;
  } | null>(null);
  const pendingNavTimerRef = useRef<number | null>(null);
  const displayedActiveNav =
    pendingNav?.origin === activeNav ? pendingNav.target : activeNav;
  const [moreOpen, setMoreOpen] = useState(false);
  const moreActive = mobileOverflowNavItems.some((item) => item.key === displayedActiveNav);

  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  const setPendingNavigation = (target: AppShellNavKey) => {
    if (pendingNavTimerRef.current !== null) {
      window.clearTimeout(pendingNavTimerRef.current);
    }
    setPendingNav({ origin: activeNav, target });
    pendingNavTimerRef.current = window.setTimeout(() => {
      pendingNavTimerRef.current = null;
      setPendingNav(null);
    }, NAV_PENDING_TIMEOUT_MS);
  };

  useEffect(
    () => () => {
      if (pendingNavTimerRef.current !== null) {
        window.clearTimeout(pendingNavTimerRef.current);
      }
    },
    [],
  );

  const warmRoute = (item: ShellNavItemConfig) => {
    router.prefetch(item.href);
    if (item.key === "holding") {
      void import("@/components/holding-panel");
    }
  };

  const warmSettingsRoute = () => {
    router.prefetch("/settings");
  };

  // One link renderer for the bottom bar and the 更多 sheet so both keep the
  // same pending-state, prefetch and intel full-reload behaviour.
  const renderMobileLink = (item: ShellNavItemConfig, variant: "bar" | "sheet") => {
    const active = item.key === displayedActiveNav;
    const mobileLabel = item.mobileLabel ?? item.label;
    return (
      <Link
        href={item.href}
        prefetch={item.key === "intel" ? false : undefined}
        title={item.label}
        aria-label={item.label}
        aria-current={active ? "page" : undefined}
        onClick={(event) => {
          setMoreOpen(false);
          setPendingNavigation(item.key);
          if (item.key === "intel") {
            event.preventDefault();
            window.location.assign(item.href);
          }
        }}
        onFocus={() => {
          if (item.key !== "intel") warmRoute(item);
        }}
        onPointerDown={() => {
          if (item.key !== "intel") warmRoute(item);
        }}
        onPointerEnter={() => {
          if (item.key !== "intel") warmRoute(item);
        }}
        className={variant === "bar" ? [
          "group flex h-12 flex-col items-center justify-center gap-1 rounded-xl text-[10.5px] font-semibold transition-all duration-75 active:scale-[0.98]",
          active ? "text-foreground" : "text-muted hover:text-foreground",
        ].join(" ") : [
          "flex h-12 items-center gap-3 rounded-md px-3 text-sm font-semibold transition-colors duration-75 active:scale-[0.99]",
          active ? "bg-brand text-brand-contrast" : "text-foreground hover:bg-workspace-surface-raised",
        ].join(" ")}
      >
        {variant === "bar" ? (
          <>
            <span
              className={[
                "flex h-6 w-10 items-center justify-center rounded-full transition-colors",
                active ? "bg-brand text-brand-contrast" : "group-hover:bg-workspace-surface-raised",
              ].join(" ")}
            >
              <item.icon aria-hidden className="h-4 w-4" />
            </span>
            <span>{mobileLabel}</span>
          </>
        ) : (
          <>
            <item.icon aria-hidden className="h-4 w-4 shrink-0" />
            <span>{item.label}</span>
          </>
        )}
      </Link>
    );
  };

  return (
    <div
      data-mobile-command-shell
      data-workspace-shell
      className="min-h-screen bg-workspace-canvas pb-[calc(4.25rem+env(safe-area-inset-bottom))] text-foreground lg:pb-0"
    >
      <header
        data-workspace-topbar
        className="sticky top-0 z-40 bg-workspace-toolbar/85 backdrop-blur-xl"
      >
        <div className="mx-auto flex min-h-16 w-full max-w-[1780px] items-center justify-between gap-3 px-3 py-2.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-3 lg:gap-5">
            <Link
              href="/"
              aria-label="Signal Hub"
              className="flex shrink-0 items-center gap-2.5"
            >
              <SignalLogo className="h-8 w-8" />
              <SignalWordmark className="text-[17px]" />
            </Link>
            {subtitle ? (
              <p className="font-medium hidden truncate text-xs text-muted sm:block lg:hidden">
                {subtitle}
              </p>
            ) : null}
            <nav
              aria-label="Primary navigation"
              data-workspace-rail
              className="hidden min-w-0 items-center gap-1 overflow-x-auto rounded-full border border-workspace-line-strong bg-workspace-surface-raised/60 p-1 [scrollbar-width:none] lg:flex [&::-webkit-scrollbar]:hidden"
            >
              {primaryShellNavItems.map((item) => (
                <ShellNavItem
                  key={item.key}
                  item={item}
                  active={item.key === displayedActiveNav}
                  onActivate={setPendingNavigation}
                  onWarm={warmRoute}
                />
              ))}
              {settingsShellNavItem ? (
                <ShellNavItem
                  item={settingsShellNavItem}
                  active={displayedActiveNav === "settings"}
                  iconOnly
                  onActivate={setPendingNavigation}
                  onWarm={warmRoute}
                />
              ) : null}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {subtitle ? (
              <p className="font-medium hidden max-w-[16rem] truncate text-xs text-muted 2xl:block">
                {subtitle}
              </p>
            ) : null}
            {statusPills.map((pill) => (
              <StatusPill key={pill.label} {...pill} />
            ))}
            <ThemeToggle />
            <Link
              href="/settings"
              title="设置"
              aria-label="设置"
              onFocus={warmSettingsRoute}
              onPointerDown={warmSettingsRoute}
              onPointerEnter={warmSettingsRoute}
              className={`${shellIconButtonClassName} hover:border-accent/40 hover:bg-accent-soft hover:text-accent lg:hidden`}
            >
              <Settings aria-hidden className="h-4 w-4" />
            </Link>
            <form action="/api/logout" method="post" className="contents" onSubmit={(event) => {
              const fields = getPushLogoutFields();
              for (const [name, value] of Object.entries(fields)) {
                const field = event.currentTarget.elements.namedItem(name);
                if (field instanceof HTMLInputElement) field.value = value ?? "";
              }
            }}>
              <input type="hidden" name="pushDeviceId" defaultValue="" />
              <input type="hidden" name="pushDeviceKey" defaultValue="" />
              <button
                type="submit"
                title="Sign out"
                aria-label="Sign out"
                className={`${shellIconButtonClassName} hover:border-danger/35 hover:bg-danger-soft hover:text-danger`}
              >
                <LogOut aria-hidden className="h-4 w-4" />
              </button>
            </form>
          </div>
        </div>
        <DeploymentUpdateNotice />
      </header>

      <main className={`relative z-10 ${mainClassName}`}>{children}</main>

      {moreOpen ? (
        <>
          <button
            type="button"
            aria-label="关闭更多菜单"
            onClick={() => setMoreOpen(false)}
            className="fixed inset-0 z-50 bg-black/30 backdrop-blur-[2px] lg:hidden"
          />
          <nav
            id="mobile-more-sheet"
            aria-label="更多页面"
            className="fixed inset-x-2 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-50 rounded-xl border border-workspace-line-strong bg-workspace-surface p-2 shadow-[0_24px_60px_-24px_rgba(0,0,0,0.55)] lg:hidden"
          >
            <ul className="grid gap-1">
              {mobileOverflowNavItems.map((item) => (
                <li key={item.key}>{renderMobileLink(item, "sheet")}</li>
              ))}
            </ul>
          </nav>
        </>
      ) : null}

      <nav
        aria-label="Mobile primary navigation"
        className="fixed bottom-0 left-0 right-0 z-50 border-t border-workspace-line-strong bg-workspace-surface/95 px-2 pb-[calc(env(safe-area-inset-bottom)+0.35rem)] pt-1.5 backdrop-blur-xl lg:hidden"
      >
        <div className="mx-auto grid max-w-xl grid-cols-5 gap-1">
          {mobileShellNavItems.map((item) => (
            <Fragment key={item.key}>{renderMobileLink(item, "bar")}</Fragment>
          ))}
          <button
            type="button"
            aria-label="更多"
            aria-expanded={moreOpen}
            aria-controls="mobile-more-sheet"
            onClick={() => setMoreOpen((open) => !open)}
            className={[
              "group flex h-12 flex-col items-center justify-center gap-1 rounded-xl text-[10.5px] font-semibold transition-all duration-75 active:scale-[0.98]",
              moreActive || moreOpen ? "text-foreground" : "text-muted hover:text-foreground",
            ].join(" ")}
          >
            <span
              className={[
                "flex h-6 w-10 items-center justify-center rounded-full transition-colors",
                moreActive ? "bg-brand text-brand-contrast" : moreOpen ? "bg-workspace-surface-raised" : "group-hover:bg-workspace-surface-raised",
              ].join(" ")}
            >
              <Ellipsis aria-hidden className="h-4 w-4" />
            </span>
            <span>更多</span>
          </button>
        </div>
      </nav>
    </div>
  );
}
