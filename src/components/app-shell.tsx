"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  ClipboardCheck,
  Crosshair,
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
import { primaryMobileNavItems } from "@/lib/app-shell-navigation";
import { getPushLogoutFields } from "@/lib/web-push-client";

export type AppShellNavKey =
  | "signals"
  | "alerts"
  | "news"
  | "intel"
  | "holding"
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

  // Compact mobile bottom bar link renderer keeping pending-state, prefetch,
  // and intel full-reload behaviour consistent across all destinations.
  const renderMobileLink = (item: ShellNavItemConfig) => {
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
        className={[
          "group flex h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] font-semibold leading-tight transition-all duration-75 active:scale-[0.98]",
          active ? "text-foreground" : "text-muted hover:text-foreground",
        ].join(" ")}
      >
        <span
          className={[
            "flex h-6 w-8 items-center justify-center rounded-full transition-colors",
            active ? "bg-brand text-brand-contrast" : "group-hover:bg-workspace-surface-raised",
          ].join(" ")}
        >
          <item.icon aria-hidden className="h-[18px] w-[18px]" />
        </span>
        <span className="max-w-full truncate whitespace-nowrap px-[1px] leading-[15px]">{mobileLabel}</span>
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

      <nav
        aria-label="Mobile primary navigation"
        className="fixed bottom-0 left-0 right-0 z-50 border-t border-workspace-line-strong bg-workspace-surface/95 px-1 pb-[calc(env(safe-area-inset-bottom)+0.25rem)] pt-1 backdrop-blur-xl lg:hidden"
      >
        <div className="mx-auto grid max-w-xl grid-cols-8 gap-0.5">
          {mobileShellNavItems.map((item) => (
            <Fragment key={item.key}>{renderMobileLink(item)}</Fragment>
          ))}
        </div>
      </nav>
    </div>
  );
}
