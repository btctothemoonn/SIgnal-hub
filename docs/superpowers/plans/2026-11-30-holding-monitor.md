# Holding Position Monitor Implementation Plan

**Goal:** Follow the Holding Binance account's live futures positions, record market/news developments and send important alerts through existing Web Push. No trading actions.

**Architecture:** A dedicated read-only worker samples holdings every 60 seconds, evaluates personal price candles with existing volatility rules independently of public FDV/volume eligibility, reuses cached market alerts and news, and persists positions/events/outbox in a separate SQLite database. A dedicated push source revalidates fresh holdings before delivery. Holding renders the cached monitor snapshot without waiting for exchange requests.

**Tech Stack:** Existing Next/React, Node SQLite, systemd and Web Push stack; no new dependency.

**Approved scope:** Open joins; confirmed close leaves; failed/partial/stale holdings never imply close. Market/OI/funding use existing qualifying alerts, not new threshold strategies. News uses existing important-news score. Only relevant held symbols generate notices. No account sizes or balances in phone notices. User explicitly authorized Codex to merge and deploy after verification.

## Tasks
- [x] Core: tests first for long/short isolation, two-snapshot close confirmation, account changes, stale/failed readings, deduplication/cooldown, restart, expiry; implement monitor SQLite state + outbox.
- [x] Collector: bounded read-only snapshot, cached market/news matching, per-position metrics, failed scan health; worker/runtime/service integration. No foreground page fetch dependency.
- [x] Delivery: extend push source and device baseline, revalidate current position and health; test delivery/closed-position expiry and legacy compatibility.
- [x] UI: cached API and compact Holding monitor with positions, updated time, status, recent events, and existing phone push controls; mobile accessible.
- [x] Verification: targeted tests, whole suite, lint/typecheck/build, browser check, review; push feature then merge main and deploy with service/version checks. Real phone receipt cannot be claimed without device evidence.

## Decisions
- Two consecutive successful distinct snapshots missing a position confirm close; errors reset the close-confirmation streak.
- First scan establishes baseline and never sends old historical events. Only events after monitoring that position began are eligible.
- Per-position per-kind cooldown is 30 minutes; source IDs deduplicate across restarts. Event TTL is 10 minutes. Stale holdings (>3 minutes) block position alerts; a repeated monitor failure can notify once per outage.
- Monitor remains live independently of whether web push is enabled. Use Holding credentials only, never trader account fallback.
- Funding/OI display their observed timestamps; stale metrics remain unavailable rather than fabricated. Independent news/squeeze outages become visible and notify once after three failed scans.
- Shared Binance cooldowns and HTTP requests are cancellable. Candle IDs and source timestamps use the actual 1m/5m trigger, not the polling minute.

## Verification Before Release
- 328 test files passed after integration, including proxy deadline/cleanup and cooldown cancellation.
- Production build and type checking passed; ESLint has zero errors and two existing unrelated warnings.
- Playwright Holding monitor fixture passed at 1440, 390 and 320 px with no page errors or horizontal panel overflow.
- Independent follow-up review cleared all three deadline/candle identity findings. VPS activation and real device receipt remain separate verification steps.

## Production Acceptance
- GitHub main and live version API: `c7f07b2995132f0bce9ca7e17adde885b5959f4e`; VPS passed all 328 tests and production build.
- Seven relevant services active; public login and authenticated monitor API return 200.
- Two completed scans observed 10 futures positions; second scan was live with complete funding/OI metrics.
- Web Push has two enabled devices; two holding deliveries were accepted at 22:20 China time. Physical phone receipt remains unverified.
- Existing news upstream reports intermittent `cz MCP unavailable`; monitor surfaces source degradation rather than inventing freshness.
- Deployment script reported ready. The outer PowerShell/SSH wrapper returned an exit-code quoting error after completion; independent service, version and API checks confirmed successful activation.
- This acceptance-only documentation update follows the deployed application commit; no further runtime changes.
