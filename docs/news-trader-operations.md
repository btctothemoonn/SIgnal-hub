# Manual Trader Operations

## Isolation And Setup

Python 3.11+; one trader process and one Next.js worker per account set. No exchange
keys in the web environment, repository, browser, chat, or command-line arguments.
Use a dedicated Linux `signal-hub-trader` user. Give it read/traverse access to the
repository/venv (and `/home/ubuntu`), but not the web `.env` files. Do not run as
the web user. Root owns `/etc/signal-hub/trader.env`, mode 600; systemd reads it.

```sh
python3 -m venv trader/.venv
trader/.venv/bin/pip install -r trader/requirements.txt
node scripts/trader-pin-hash.mjs
```

The PIN tool prompts without echo; store its output literally, not shell-expanded.
Generate two independent random secrets of 32+ characters for the internal token
and unlock signing secret. Existing website login must also be configured.

Trader-only environment (`/etc/signal-hub/trader.env`):

```ini
TRADER_INTERNAL_TOKEN=<random token shared with web>
TRADING_ENABLED=false
TRADING_MODE=readonly
BINANCE_TRADE_TESTNET=true
HL_TRADE_TESTNET=true
# Add only when available; incomplete pairs stay unconfigured:
BINANCE_TRADE_API_KEY=
BINANCE_TRADE_API_SECRET=
HL_ACCOUNT_ADDRESS=
HL_AGENT_PRIVATE_KEY=
```

Web-only environment: `TRADER_URL=http://127.0.0.1:8766`,
`TRADER_INTERNAL_TOKEN` (same token), `TRADER_PUBLIC_ORIGIN=https://your-host`,
`TRADER_SESSION_SECRET` (different from the login signing secret),
`TRADER_PIN_HASH=scrypt$<salt>$<hex>`. Never use `NEXT_PUBLIC_` for these values.
Install `deploy/systemd/signal-hub-trader.service` into `/etc/systemd/system/`,
then `systemctl daemon-reload && systemctl enable --now signal-hub-trader`.
Create the virtual environment under the stable checkout at
`/home/ubuntu/signal-hub/trader/.venv`. The systemd unit imports the code from
`/home/ubuntu/signal-hub-current`. Restart the optional service after activating
a release containing trader changes.
Production (2026-12-12): release dirs are mode 700, so the unit runs a root-owned copy
at `/opt/signal-hub-trader/trader` with system `python3` (Binance needs no SDK) via
`/etc/systemd/system/signal-hub-trader.service.d/override.conf`. After a release that
changes `trader/*.py`, reinstall the copy and restart the service.
It binds only 127.0.0.1:8766; do not expose/forward this port. For local inspection,
run `python -m trader.server` with only the trader environment in that process.

## Accounts And Release Gate

Binance: dedicated USDM subaccount, USDT collateral, one-way mode, IP allowlist,
read/futures only. No withdrawals/transfers/spot. Existing cross positions are
rejected for opening; the service sets and verifies isolated leverage.
Binance Portfolio Margin (unified) account: set `BINANCE_TRADE_ACCOUNT=portfolio` (mainnet only).
Signed UM calls go to `papi.binance.com` (`/papi/v1/um/*`, SL/TP via `/papi/v1/um/algo/*`);
market data stays on fapi. PM positions are always cross-margined, so the isolated step is
skipped; one-way mode, leverage and every engine limit still apply. Equity/daily loss use
the unified account equity, so keep only USDT/USDC in that account. Cross margin on PM is an
accepted pre-existing exception (isolated margin is enforced on fapi and Hyperliquid only).
Hyperliquid: authorized API/agent wallet private key plus the **trading account**
address, not the agent address. Mainnet/testnet authorizations are separate.
Only native perpetual symbols are supported (e.g. `1000PEPE` on Binance, `kPEPE`
on HL); no speculative symbol/quantity conversion or spot routing. The one HIP-3 dex
supported is Hyperliquid `xyz` (US equities, commodities, indices), addressed explicitly as
`xyz:NVDA`, `xyz:GOLD`, `xyz:CL`; a bare `NVDA` is never routed to it, and other HIP-3
dexes are refused. The SDK maps xyz names to asset ids `100000 + dex_index*10000 + index`
(Hyperliquid asset-id docs; xyz is dex 1). Orders are isolated with the asset's `maxLeverage`
under the 10x ceiling. Status/risk read both clearinghouses (`dex=""` and `dex="xyz"`):
positions, open orders, mids, equity and withdrawable are summed; fills/funding are per
user and include `xyz:` coins.

Exposure keys carry the asset class: crypto (Binance `PERPETUAL`, HL native) or TradFi
(Binance `TRADIFI_PERPETUAL`, HL `xyz:`). `xyz:STX` (a stock) never shares a limit with crypto
`STX`; a symbol whose class cannot be read counts under both. TradFi names map to one
underlying across venues (`TRADFI_UNDERLYING` in trader/core.py, checked against the
trade.xyz specification index and Binance listings): `xyz:SKHX`↔`SKHYNIX`, `xyz:SMSN`↔`SAMSUNG`,
`xyz:TSM`↔`TSM`/`TSMC`, `xyz:ANT`↔`ANT`/`ANTHROPIC`, `xyz:GOLD`/`SILVER`/`PLATINUM`/`PALLADIUM`/
`BRENTOIL`↔`XAU`/`XAG`/`XPT`/`XPD`/`BZ`; equal names map to themselves. The same key drives the
10s same-direction guard. Indices/ETFs (`xyz:SP500` vs `SPY`, `xyz:KR200` vs `KODEX200`) are
different instruments and are not merged. An own resting order is counted once: an intent
whose exchange order id or reported client id (HL: hashed `0x` cloid) appears in the venue's
open orders is taken at the exchange's remaining size; an unlisted active intent reserves its
unfilled remainder; an uncertain intent still blocks openings. Positions and open orders are
separate reads, so a fill can land between them (position read without it, order already
smaller): when the listed remaining size is below the remainder last confirmed by reconcile,
the difference is reserved too. That can count a fill twice until the next reconcile, never
zero times. This applies to every venue, Binance-only setups included: a fill that lands after
reconcile and before the position read is briefly double-counted, so an opening right at a limit
can be refused once and pass after the next reconcile. This is intended (conservative).
Hyperliquid account modes: the service reads `userAbstraction` and opens positions only in
Standard mode (`disabled`, separate perp and per-dex balances). Unified account, Portfolio
Margin, `default` (never set), the discontinued `dexAbstraction`, unknown values or an
unreadable mode refuse openings with a Chinese reason shown on the panel; cancels and closes
still work. The mode is read before and again after the balance reads; equity counts only when
both reads say Standard. Outside Standard mode (or with the mode unreadable or changing mid-read) the perp-dex account values are
not the account's equity, so no daily baseline or drawdown is written from them: both venues
refuse openings with 「风控数据不可用」 while it lasts (the panel shows it on each account), and
cancels and closes stay available; nothing is latched, so switching back to Standard resumes
normally. Without Hyperliquid configured there is no mode check and the daily-loss path is as
before. The trader never transfers funds or switches the mode. In Standard mode xyz has
its own USDC margin: the panel shows and checks the target dex's withdrawable, and an xyz
margin rejection names the xyz balance and asks the owner to move USDC to xyz first.
An xyz market
listed after the service started is refused until the service restarts (the SDK asset map is
built at startup). The service lists HIP-3 dexes at startup and uses only xyz when it exists
(testnet may have none).
Binance TradFi perpetuals (`contractType=TRADIFI_PERPETUAL`: US equities such as `NVDA`,
commodities such as `XAU`, `XAG`, `CL`, `BZ`, `NATGAS`) trade through the same USDⓈ-M
paths (fapi and papi) with the same limits, isolation (fapi), leverage ceiling and
protections as crypto perpetuals. Only USDT-margined contracts in `TRADING` status are
accepted; there is no trading-session logic, so a weekend commodity rejection is shown
as the exchange's reason. Before the first TradFi order the account owner must sign the
TradFi-Perps agreement in the Binance App (`POST /fapi/v1/stock/contract`,
`POST /papi/v1/um/stock/contract`); the trader never signs it and maps the rejection to
「需先在币安 App 签署美股合约（TradFi）协议」. Daily realized PnL (fapi and papi) reads
every income row since Beijing midnight without an `incomeType` filter (no enum value is
forced on either endpoint), walks `startTime` because neither endpoint pages, dedupes by
`(incomeType, tranId)`, and counts only `REALIZED_PNL`, `COMMISSION`, `FUNDING_FEE`,
`SPECIAL_FUNDING_FEE` (TradFi dividend funding), `INSURANCE_CLEAR` and `DELIVERED_SETTELMENT`.
Transfers, bonuses and rebates are excluded, so they cannot offset a loss. Exchange rejections are shown in Chinese
with the code, translated from the official USDⓈ-M / Portfolio Margin error-code pages (e.g.
-2028 = margin balance too low for the leverage, -4141 = symbol closed, -4003 = negative
quantity). Unknown codes show the code and the exchange's own reason (Chinese kept), with
control characters removed and key/signature/address-like runs masked. -1006/-1007 timeouts
stay uncertain and are never resubmitted.
Han-named Binance perpetuals (e.g. `龙虾USDT`, `币安人生USDT`) are accepted on Binance only. Signed
requests UTF-8 percent-encode the query once and sign exactly that string (Binance change log
2025-10-09: Chinese `symbol` must be URL-encoded).

1. `python -m unittest discover -s trader/tests -v` and `node --experimental-strip-types --experimental-transform-types src/lib/trade-auth.test.mjs`;
   also run `src/lib/trade-proxy.test.mjs` with those Node flags and `node scripts/trader-tools.test.mjs`.
2. `node scripts/trader-public-check.mjs` checks public **testnet metadata only**.
   It never signs or submits orders. Proxies may require Node's `--use-env-proxy`.
3. When credentials exist, manually validate testnet partial fills, stops, limits,
   fraction closes, cancellation and selected-venue close-all. No such orders are
   run by the automated tests or public probe.
4. Mainnet remains readonly for at least a day; compare balances/positions with
   each exchange. Only the owner enables `TRADING_ENABLED=true`, `TRADING_MODE=live`
   and changes the corresponding testnet flags to `false`. Start with a 20 USD
   order limit. Use separate database paths for testnet and mainnet.

## Risk And Recovery

Defaults (USD nominal, USDT/USDC treated 1:1): 500/order, 1000/asset across venues,
3000 total; 5x maximum leverage; 200 daily loss; 1% market IOC price bound;
10s same-asset/direction duplicate guard; 10 opening requests/minute. Override
via trader-only `TRADER_MAX_ORDER_NOTIONAL`, `TRADER_MAX_SYMBOL_NOTIONAL`,
`TRADER_MAX_TOTAL_NOTIONAL`, `TRADER_MAX_LEVERAGE`, `TRADER_MAX_DAILY_LOSS`,
`TRADER_SLIPPAGE_PCT`. Leverage/slippage cannot exceed 10x/1% (`MAX_LEVERAGE_CEILING` in trader/core.py).
Positions and pending opening orders on **both** accounts reserve exposure.
Status snapshots cache for 10s, invalidated on writes/day rollover; execution uses
fresh account data. Reductions/close-all do not depend on income-history reads.
Disconnected configured accounts block openings, not reductions on a healthy venue.
Reduce-only quantity always comes from current position times `closeFraction`.

Beijing midnight resets the day. Daily loss latches the worst of first-observed
equity drawdown and per-account realized losses (including fees/funding) plus
negative unrealized PnL; gains on another account/position never offset losses.
The baseline/latch survive restart. Withdrawals can conservatively trip the latch;
deposits cannot erase it. Midday startup uses full available daily realized history,
but cannot reconstruct unseen historical unrealized losses. Incomplete history
blocks openings. Use only supported USD collateral/fee currencies.

Every client ID is unique in SQLite. Repost the **identical** order with the same
ID to query/reconcile; never change IDs to retry uncertain execution. Unknown/not
found is not proof of rejection and is never automatically resubmitted. Preserve
the database/WAL and lock file across releases; do not delete them to unblock.
After an unresolved exchange timeout, reconcile manually with exchange history.
No automatic recovery converts an unknown intent into a new order.

Protection attaches only to confirmed filled quantity, including partial/delayed
limit fills. A 10s reconciliation poll and status reads drive updates (no SSE).
Receipts expose `warning`, `protectionError`, `protectionStatus`; status exposes
prominent protection errors, the last 100 journaled `fills`, and cancellation
events. A protection timeout is queried, **never resubmitted**, including after
restart. Failed/uncertain protection requires immediate exchange inspection;
there is no automatic emergency close, and stops do not guarantee fill prices.
SL/TP are independent reduce-only orders, not OCO; cancel stale siblings before
reopening a symbol. Close-all cancels current-venue orders, verifies cancellation,
attempts one bounded reduce-only close per current position, then checks again.
Partial/uncertain results require fresh position/order checks, never blind retry.

## Trade panel unlock

After website login, enter the PIN once for a fixed **48 hours**. The panel shows
the expiry in Beijing time (UTC+8). Status reads never extend it. Closing a tab,
restarting the browser with cookies intact, restarting the web worker or
switching releases preserves the unlock. The first upgrade from the old
process-bound 8-hour tokens requires one new PIN entry.

Use the same HTTPS host and browser profile. Both trade cookies are host-only,
HttpOnly, SameSite=Strict, Secure in production, scoped to `/api/trade`, and set
with Max-Age 172800 on unlock. A push or external link opens the news page, which
checks status via a same-origin request. The service worker does not cache
private pages or APIs. Writes still require login, a matching origin and CSRF
header/cookie. A different device, browser, private window, in-app browser or
installed web app with separate cookie storage may require its own login and PIN.
Clearing site data or automatic cookie deletion also ends browser access.

Lock and logout revoke the current login's grants, including pending PIN checks.
A new login cannot reuse a previous unlock, even within the same second. Login
expiry (30 days from login), PIN hash changes and signing-secret rotation
invalidate access even before the displayed deadline. Rotate the trade signing
secret to invalidate all trade unlocks or the admin signing secret to expire
website sessions. Keep keys stable across routine releases.

The web worker uses `$SIGNAL_HUB_RUNTIME_DIR/trade-auth.sqlite` (default
`.signal-hub/trade-auth.sqlite` on the VPS, mode 0600). Keep the same local
runtime directory across releases and rollbacks. The file stores active nonces,
login digests, expiry and PIN attempt metadata. It contains no PIN, signed cookie
or signing key. Missing or unreadable grant state cannot authorize a trade.
Do not delete or roll back the file. Restoring an old copy can undo a lock, so
rotate the signing secret before resuming after a restore.

Five global PIN attempts per rolling 15 minutes are reserved transactionally
before PIN verification. Successful verification clears prior failures. The
limit survives restarts. Diagnostics are sanitized. Do not enable SDK/HTTP
debug logging.
