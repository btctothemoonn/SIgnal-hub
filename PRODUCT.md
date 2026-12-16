# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary user:** Active personal crypto and US-equities trader operating on both desktop (multi-panel monitoring) and iPhone/mobile web (commute and rapid check-ins).
- **Job to be done:** Monitor real-time X, Telegram, and Truth Social signal feeds; spot crypto/equity market runners and on-chain altcoin probe events; react quickly on breaking news; review live holdings and historical scorecard accuracy; and keep ingestion/RPC pipelines healthy.

## Product Purpose

Signal Hub consolidates fragmented social alpha, market volatility scanners, on-chain altcoin due-diligence probes, breaking news trading, holdings monitoring, and system/RPC observability into a single private, self-hosted trading command center. Success means zero missed high-signal alerts, fast scanability without noise, honest data boundaries, and reliable mobile usability.

## Positioning

Unlike generic SaaS crypto trackers or social aggregators, Signal Hub is tailored to one operator's live workflow: unified X (6551 WSS + 985 + VPS owned reader) and Telegram ingestion, SGT (UTC+8) daily reset boundaries, live-vs-backtest signal scorecards, and explicit data-freshness / methodology transparency.

## Operating Context

- **Cadence:** Continuous intraday monitoring and rapid mobile triage (high-frequency check-ins on iOS Safari / PWA and desktop Chrome).
- **Time boundary:** Daily counters and summaries follow Singapore Time (SGT, UTC+8) midnight boundaries.
- **Deployment:** Private admin-authenticated Next.js application (`next 16`, `react 19`, `tailwindcss 4`) deployed on a personal Linux VPS with background worker processes.

## Capabilities and Constraints

- **8-destination navigation structure (confirmed):** Preserve all 8 top-level destinations (`信号`, `异动`, `新闻交易`, `AI+币圈情报站`, `Holding`, `重点币`, `复盘`, `设置`) across desktop and mobile; on mobile, organize them cleanly without cramped 8-column labels (4 primary bottom tabs + "更多" sheet for the remaining 4).
- **Home `/` Hynix premium monitor (confirmed):** Keep the Binance SK Hynix premium curve widget on `/`, defaulted to a single-line collapsed status strip so live Signal Flow appears above the fold on mobile and desktop.
- **Language:** Primary interface language is Simplified Chinese (`zh-CN`), preserving standard trading/ticker abbreviations (`BTC`, `ETH`, `OI`, `FDV`, `SGT`, `24h`, `RPC`).
- **Retired integrations:** Do not re-enable WeCom sync, Douyin ingestion, or the retired standalone STOCKS research page (US equities live under `/alerts/equities`).
- **Data honesty:** Always distinguish unconfigured states, empty states, stale data, and live errors; never fabricate market claims or hide sample-size caveats.

## Brand Commitments

- **Name:** SignalHub
- **Voice:** Direct, calm, analytical, trader-native Chinese; plain-language actionable errors instead of raw backend stack traces or internal collector codenames on trader surfaces.

## Product Principles

1. **Signal over chrome:** Live feeds, prices, and alerts own the viewport; controls, methodology prose, and secondary monitors stay compact or progressively disclosed.
2. **Operate-mode precision:** Prioritize scanability, tabular numeric alignment, instant state clarity, and copyable data over decorative flourish.
3. **Mobile-first ergonomics on the go:** Every phone screen must deliver live content above the fold, comfortable touch targets, no iOS input auto-zoom, and safe-area awareness.
4. **Radical data honesty:** Surface freshness, sample sizes, live-vs-backtest gaps, and data boundaries transparently.
5. **Safe defaults on high-stakes actions:** Destructive or leveraged actions require unmistakable state cues and clean escape hatches.

## Accessibility & Inclusion

- Target WCAG 2.2 AA contrast (≥4.5:1 for normal text and placeholders, ≥3:1 for large text) across both dark and light themes.
- Full keyboard operability with visible `:focus-visible` indicators, proper modal semantics (`Escape` dismiss, focus management), and `prefers-reduced-motion` support.
