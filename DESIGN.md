---
name: SignalHub
description: Modular graphite-and-lime trading command center for crypto & equities monitoring
colors:
  canvas-dark: "#14161a"
  surface-dark: "#1d2026"
  surface-raised-dark: "#252931"
  foreground-dark: "#eef0f3"
  muted-dark: "#8b929e"
  canvas-light: "#f2f3ef"
  surface-light: "#ffffff"
  surface-raised-light: "#f1f2ee"
  foreground-light: "#15171b"
  muted-light: "#5a6069"
  brand-lime: "#c6f432"
  brand-ink: "#111317"
  accent-olive: "#3f660c"
  success-dark: "#4ade80"
  success-light: "#15803d"
  warning-dark: "#facc15"
  warning-light: "#b45309"
  danger-dark: "#f87171"
  danger-light: "#b91c1c"
  info-dark: "#67e8f9"
  info-light: "#0e7490"
typography:
  title:
    fontFamily: "Manrope, PingFang SC, HarmonyOS Sans SC, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Manrope, PingFang SC, HarmonyOS Sans SC, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "-0.003em"
  label:
    fontFamily: "Manrope, PingFang SC, HarmonyOS Sans SC, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  mono-data:
    fontFamily: "JetBrains Mono, Cascadia Mono, IBM Plex Mono, Consolas, ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
rounded:
  sm: "6px"
  chip: "8px"
  md: "12px"
  lg: "16px"
  xl: "18px"
  pill: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  gutter: "16px"
  section: "20px"
components:
  button-primary:
    backgroundColor: "{colors.brand-lime}"
    textColor: "{colors.brand-ink}"
    rounded: "{rounded.md}"
    padding: "8px 14px"
  button-secondary:
    backgroundColor: "{colors.surface-raised-dark}"
    textColor: "{colors.foreground-dark}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
  card-module:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.foreground-dark}"
    rounded: "{rounded.lg}"
    padding: "16px"
  chip-active:
    backgroundColor: "{colors.brand-lime}"
    textColor: "{colors.brand-ink}"
    rounded: "{rounded.pill}"
    padding: "4px 10px"
  input-field:
    backgroundColor: "{colors.surface-raised-dark}"
    textColor: "{colors.foreground-dark}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
---

# Design System: SignalHub

## Overview

**Creative North Star: "The Graphite Trading Cockpit"**

SignalHub is a calm, high-density Operate-mode workstation built for rapid intraday triage across desktop and mobile. A deep graphite canvas (`#14161a` in dark mode, warm stone `#f2f3ef` in light mode) holds lifted, softly rounded modular panels separated by 1px hairline borders rather than heavy drop shadows. One electric signal-lime accent (`#c6f432`) carries active state and primary actions so incoming market signals and directional PnL colors never fight decorative chrome.

**Key Characteristics:**
- Modular graphite-and-lime surface hierarchy with zero decorative gradients or glass noise.
- Global `tabular-nums` alignment for prices, percentages, spreads, and timestamps.
- Semantic status discipline: green/red reserved for market direction and health/risk states; never overloaded for decorative tags.
- Progressive disclosure for backtest notes, single-asset monitors, and operator diagnostics so live feeds stay above the fold.

## Colors

Low-glare neutral surfaces paired with one signal-lime brand fill and strict WCAG AA semantic pairs across dark and light modes.

### Primary
- **Signal Lime** (`#c6f432`, `--brand`) paired with **Graphite Ink** (`#111317`, `--brand-contrast`): Filled primary CTAs, active navigation pills, and key selected filter chips in both themes.
- **Olive Signal** (`#3f660c` light / `#c6f432` dark, `--accent`): Accent text, links, focus outlines, and subtle tinted highlights (`--accent-soft`).

### Semantic Status
- **Bullish / Healthy** (`#4ade80` dark / `#15803d` light, `--success`) paired with `--success-contrast` (`#051b13` dark / `#ffffff` light).
- **Caution / Pending** (`#facc15` dark / `#b45309` light, `--warning`).
- **Bearish / Alert** (`#f87171` dark / `#b91c1c` light, `--danger`) paired with `--danger-contrast` (`#24070c` dark / `#ffffff` light). Light-mode danger is deepened to `#b91c1c` to guarantee ≥4.5:1 contrast on white and tinted surfaces.
- **Informational** (`#67e8f9` dark / `#0e7490` light, `--info`): Informational badges and neutral telemetry text/icons—never paired with white text in dark mode.

### Neutral
- **Canvas** (`#14161a` dark / `#f2f3ef` light, `--workspace-canvas`): Page backdrop.
- **Module Surface** (`#1d2026` dark / `#ffffff` light, `--workspace-surface`): Primary cards and panels.
- **Raised Surface** (`#252931` dark / `#f1f2ee` light, `--workspace-surface-raised`): Inputs, secondary buttons, nested stat trays.
- **Foreground & Muted** (`#eef0f3` / `#8b929e` dark; `#15171b` / `#5a6069` light): Primary copy and secondary metadata.

### Named Rules
- **The One Brand Fill Rule.** Filled primary buttons and active pills use `bg-brand text-brand-contrast` in both themes; `text-accent` is strictly for text, icons, and hairline borders so light mode never splits between neon lime and dark olive buttons.
- **The Semantic Token Rule.** Never hardcode raw Tailwind palette hues (`blue-500`, `orange-400`, `emerald-500`) or arbitrary hex colors in live UI components; map every state to `--accent`, `--success`, `--warning`, `--danger`, or `--info`.

## Typography

**Display & Body Font:** `Manrope` paired with system CJK sans (`PingFang SC`, `HarmonyOS Sans SC`, `Microsoft YaHei UI`).  
**Data & Mono Font:** `JetBrains Mono` fallback stack for prices, percentages, timestamps, and ticker codes, with `font-variant-numeric: tabular-nums` enforced globally.

### Hierarchy
- **Title** (`700`, `18px`, `1.3`, `-0.02em`): Route headings and primary card headers.
- **Body** (`400`, `14px`, `1.55`, `-0.003em`): Signal feed bodies, summaries, and panel prose.
- **Label / Control** (`600`, `12px–13px`, `1.4`): Tabs, buttons, KPI labels, and filter controls.
- **Caption / Metadata** (`500`, `11px` hard floor, `1.4`): Timestamps, badges, and secondary telemetry. Never drop below `11px`.
- **Mobile Form Input** (`16px` on `<768px`): Prevents iOS Safari auto-zoom on focus.

## Layout

- Max-width fluid workspace container (`max-w-[1680px]` on wide boards, `16px` gutter `--workspace-gutter`), sticky top navigation (`56px`), and safe-area-aware mobile bottom navigation (`env(safe-area-inset-bottom)` with `viewport-fit=cover`).
- Breakpoints: mobile `<640px`, tablet `640px–1023px`, desktop `≥1024px` (`lg`), wide `≥1280px` (`xl`).
- Use `100dvh` / `min-h-dvh` instead of `100vh` so mobile browser chrome never clips bottom bars.

## Elevation & Depth

SignalHub is **tonally layered with hairline borders** (`1px solid var(--workspace-line-strong)`), reserving subtle ambient shadow strictly for floating overlays (modals, bottom sheets, floating nav controls). Never stack a 1px border under a wide heavy drop shadow on static cards, and never apply `backdrop-blur` to opaque backgrounds.

## Shapes

- **Cards & Modules:** `14px–18px` (`rounded-lg` / `rounded-xl`) with full 4-side hairline borders.
- **Controls & Inputs:** `8px–12px` (`rounded` / `rounded-md`).
- **Status Pills & Nav Tabs:** Full capsule (`9999px`) for compact pills, or `10px–12px` rounded tiles for mobile bottom navigation.
- **The Clean Corner Rule.** Never draw a thick one-sided accent border (`border-t-2`, `border-l-4`) onto a rounded card; convey category color with a leading semantic dot, badge, or full-perimeter tinted border.

## Components

- **Primary Button:** Signal Lime fill (`#c6f432`) with dark ink (`#111317`), `12px` radius, `8px 14px` padding, hover brightness shift, clear `2px solid var(--accent)` `:focus-visible` ring.
- **Secondary / Ghost Button:** Raised surface with `1px` hairline border, muted-to-foreground hover transition (`transition-colors`, never `transition-all`).
- **Module Card:** `--workspace-surface` fill, `1px` `--workspace-line-strong` border, `16px` radius, `16px` padding.
- **Navigation Shell:** 8 top-level destinations in desktop pill bar; on mobile (`<1024px`), 4 primary bottom tabs (`信号`, `异动`, `新闻`, `Holding`) + `更多` sheet housing the remaining 4 (`AI情报`, `重点币`, `复盘`, `设置`), all ≥`44px` tall with `≥11px` labels.
- **Disclosure / Collapsible Strip:** Compact 1-line summary header with metric pill and chevron; used for the Home SK Hynix monitor and `/alerts` backtest methodology.
- **Accessible Modal (`<dialog>` / ARIA dialog):** `role="dialog"`, `aria-modal="true"`, `Escape` dismiss, backdrop click dismiss, high-contrast primary CTA.

## Do's and Don'ts

### Do:
- **Do** keep body text selectable so traders can copy tickers, contract addresses, and numbers (apply `select-none` only to buttons and nav chrome).
- **Do** enforce `≥16px` font size on mobile text inputs and `≥44px` height on primary touch targets.
- **Do** guard hover-only styles with `@media (hover: hover)` and respect `prefers-reduced-motion: reduce`.
- **Do** map backend/network failures to concise, actionable Chinese status messages and separate unconfigured setup states (`待配置`) from faults (`异常`).

### Don't:
- **Don't** put `border-t-2` or `border-l-4` accent strips on rounded cards.
- **Don't** use `transition-all`, animate `width`/`height`, or apply `backdrop-blur` to opaque `bg-panel` surfaces.
- **Don't** trigger navigation active state (`onActivate`) inside `onFocus`—keep keyboard focus distinct from `aria-current="page"`.
- **Don't** ship raw English backend strings (`fetch failed`, `Venue metadata unavailable`) or server file paths to trader-facing UI.
