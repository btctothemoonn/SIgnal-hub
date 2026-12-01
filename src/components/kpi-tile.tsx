import Link from "next/link";
import type { ReactNode } from "react";

// Shared modular-dashboard KPI tiles: one swipeable row on phones, a grid from sm up.
const toneClass = {
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  muted: "text-muted",
} as const;

export type KpiTone = keyof typeof toneClass;

export function KpiStrip({ label, columns = "xl:grid-cols-5", className = "", children, ...data }: {
  label: string; columns?: string; className?: string; children: ReactNode; [key: `data-${string}`]: unknown;
}) {
  return (
    <ul
      {...data}
      aria-label={label}
      className={`-mx-3 flex min-w-0 snap-x gap-2.5 overflow-x-auto px-3 [scrollbar-width:none] sm:mx-0 sm:grid sm:grid-cols-3 sm:gap-3 sm:overflow-visible sm:px-0 ${columns} [&::-webkit-scrollbar]:hidden ${className}`}
    >
      {children}
    </ul>
  );
}

export function KpiTile({ label, value, hint, hintTone = "muted", valueClassName = "text-foreground", href }: {
  label: string; value: ReactNode; hint: ReactNode; hintTone?: KpiTone; valueClassName?: string; href?: string;
}) {
  const body = (
    <>
      <span className="block truncate text-xs font-semibold text-muted">{label}</span>
      <span className={`mt-0.5 block truncate font-extrabold tabular-nums tracking-tight text-xl sm:text-2xl ${valueClassName}`}>{value}</span>
      <span className={`block truncate text-xs font-semibold ${toneClass[hintTone]}`}>{hint}</span>
    </>
  );
  const className = "block w-[9.5rem] shrink-0 snap-start rounded-lg bg-workspace-surface px-3.5 py-2.5 sm:w-auto sm:min-w-0 sm:px-4 sm:py-3";
  return (
    <li className="contents">
      {href ? (
        <Link href={href} prefetch={false} className={`${className} transition-colors hover:bg-workspace-surface-raised`}>{body}</Link>
      ) : <div className={className}>{body}</div>}
    </li>
  );
}

export function signedPct(value: number | null | undefined, digits = 2) {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

export function pctTone(value: number | null | undefined): KpiTone {
  return value == null || !Number.isFinite(value) || value === 0 ? "muted" : value > 0 ? "success" : "danger";
}
