#!/usr/bin/env python3
"""Pull selected expiring Signal Hub tables to private append-only SQLite history."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import time
import zlib

HOME = Path.home()
ROOT = HOME / "signal-hub-archive"
EXPORT = Path(__file__).with_name("export.py")
SCAN = "important_push_market_scans"
IMMUTABLE = {SCAN, "market_card_minutes", "market_liquidation_coverage"}
# File relative to .signal-hub -> table and time column for local range queries.
TABLES = {
    "market-alerts/alerts.sqlite": {
        "market_card_minutes": "at", "market_alert_tickers": "updated_at",
        "market_volatility_state": "updated_at", "market_squeeze_delivery_guard": "created_at",
        "market_alert_events": "occurred_at", "market_opportunity_ai_runs": "created_at",
        "market_opportunity_diagnostics": "created_at", SCAN: "scanned_at",
        "market_liquidation_minutes": "minute_at", "market_liquidation_coverage": "minute_at",
    },
    "market-alerts/altcoin-probe.sqlite": {
        "probe_headers": "at_ms", "onchain_scan_batches": "received_ms",
        "onchain_scan_events": "updated_ms", "onchain_scan_status": "updated_ms",
    },
    "daily-investment-brief.sqlite": {
        "daily_brief_intraday_candidate": "published_ms", "daily_brief_cache": "date_key",
        "important_news_push_identity": None, "important_news_push_alias": None,
        "important_news_push_edition": "generated_at",
    },
    "market-alerts/signals.sqlite": {
        "market_equity_hourly": "hour_ms", "market_positioning_hourly": "hour_ms",
        "market_runner_events": "at", "market_alert_outcomes": "occurred_at",
    },
    "market-alerts/watch-coin.sqlite": {
        "wc_points": "at_ms", "wc_reserves": "at_ms",
        "wc_transfers": "at_ms", "wc_flow_hourly": "hour_ms",
    },
    "holding-monitor.sqlite": {
        "holding_monitor_events": "at", "holding_monitor_outbox": None,
        "holding_monitor_cooldowns": "at",
    },
    "ai-usage.sqlite": {"ai_usage_events": "at_ms"},
    "x-pipeline.sqlite": {"x_985_post_rechecks": "created_at"},
    "market-alerts/rpc-local-usage.sqlite": {"rpc_local_usage": "day"},
    "eqn-news/news.sqlite": {
        "eqn_news": "published", "eqn_news_channels": None, "eqn_news_coins": None,
        "eqn_news_alias": None, "eqn_news_state": None,
    },
}
SHORT = {"market_card_minutes", "market_alert_tickers", "market_volatility_state",
         "market_squeeze_delivery_guard", "probe_headers", "daily_brief_intraday_candidate"}


def prepare(db, table, schema, clock):
    definitions, columns, pk = [], [], []
    for name, kind, rank in schema:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name) or kind not in ("TEXT", "INTEGER", "REAL"):
            raise ValueError(f"unsupported schema for {table}")
        definitions.append(f'"{name}" {kind}')
        columns.append(name)
        if rank:
            pk.append(name)
    if not pk or (clock and clock not in columns):
        raise ValueError(f"missing primary key or clock for {table}")
    definitions.append("_archived_ms INTEGER NOT NULL")
    if table not in IMMUTABLE:
        definitions.append("_version BLOB NOT NULL")
        pk.append("_version")
    if clock in pk:
        pk.remove(clock)
        pk.insert(0, clock)
    keys = ",".join(f'"{k}"' for k in pk)
    db.execute(f"CREATE TABLE IF NOT EXISTS {table} ({','.join(definitions)}, "
               f"PRIMARY KEY ({keys})) WITHOUT ROWID")
    if clock and clock not in pk:
        db.execute(f'CREATE INDEX IF NOT EXISTS idx_{table}_time ON {table}("{clock}")')
    return f"INSERT INTO {table} VALUES ({','.join('?' for _ in definitions)}) ON CONFLICT DO NOTHING"


def values(table, rows, now):
    for row in rows:
        row = tuple(row)
        if table in IMMUTABLE:
            yield (*row, now)
        else:
            version = hashlib.sha256(repr(row).encode()).digest()[:16]
            yield (*row, now, version)


def read_header(stream, tag):
    line = stream.readline()
    if not line:
        raise EOFError(f"SSH export interrupted, expected {tag}")
    record = json.loads(line)
    if record[0] != tag:
        raise ValueError(f"expected {tag}, received {record[0]}")
    return record[1:]


def receive(db, stream, table, clock, previous):
    name, schema = read_header(stream, "begin")
    if name != table or (previous and previous[0] != json.dumps(schema)):
        raise ValueError(f"unexpected table or changed schema for {table}")
    now = time.time_ns() // 1_000_000
    received = size = 0
    before = db.total_changes
    with db:
        db.execute("BEGIN")
        sql = prepare(db, table, schema, clock)
        while True:
            line = stream.readline()
            if not line:
                raise EOFError(f"SSH interrupted during {table}")
            tag, count, extra = json.loads(line)
            if tag == "end":
                break
            if tag != "page":
                raise ValueError(f"bad page for {table}")
            rows = json.loads(zlib.decompress(stream.read(count)))
            if len(rows) != extra:
                raise ValueError(f"short page for {table}")
            db.executemany(sql, values(table, rows, now))
            received += len(rows)
            size += count
        inserted = db.total_changes - before
        if received > count or (not previous and (received != count or inserted != count)):
            raise ValueError(f"{table} count mismatch {count=} {received=} {inserted=}")
        db.execute("INSERT INTO _runs VALUES (?,?,?,?,?,?,?)",
                   (table, now, count, received, inserted, size, json.dumps(schema)))
        db.execute("INSERT INTO _cursor VALUES (?,?) ON CONFLICT(name) DO UPDATE SET state=excluded.state",
                   (table, json.dumps(extra)))
    print(f"{table} scanned={count} transferred={received} new={inserted} bytes={size}", flush=True)


def sync(db, command, short=False, tables=TABLES):
    db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA cache_size=-32768;
        CREATE TABLE IF NOT EXISTS _runs(
            name TEXT, at_ms INTEGER, scanned INTEGER, transferred INTEGER,
            added INTEGER, packed_bytes INTEGER, schema_json TEXT, PRIMARY KEY(name,at_ms));
        CREATE TABLE IF NOT EXISTS _cursor(name TEXT PRIMARY KEY, state TEXT);
    """)
    request, previous = {}, {}
    for path, entries in tables.items():
        for table in entries:
            if short and table not in SHORT:
                continue
            previous[table] = db.execute("SELECT schema_json FROM _runs WHERE name=? "
                                         "ORDER BY at_ms DESC LIMIT 1", (table,)).fetchone()
            row = db.execute("SELECT state FROM _cursor WHERE name=?", (table,)).fetchone()
            request.setdefault(path, {})[table] = json.loads(row[0]) if row else {}
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            proc.stdin.write(json.dumps(request).encode())
            proc.stdin.close()
            for path, entries in request.items():
                for table in entries:
                    receive(db, proc.stdout, table, tables[path][table], previous[table])
            read_header(proc.stdout, "done")
            if proc.wait(timeout=30):
                raise RuntimeError(f"export exited {proc.returncode}")
        finally:
            if proc.poll() is None:
                proc.kill()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--short", action="store_true", help="sub-day windows and hourly samples")
    args = parser.parse_args()
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, exist_ok=True)
    command = ["ssh", "-T", "-F", str(HOME / ".ssh/signal-hub-orca/ssh_config"),
               "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=15",
               "-oServerAliveInterval=15", "-oServerAliveCountMax=3", "signal-hub-vps",
               "nice -n 19 ionice -c 3 python3 -c " + shlex.quote(EXPORT.read_text())]
    with (ROOT / "pull.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        db = sqlite3.connect(ROOT / "history.sqlite", timeout=30)
        try:
            sync(db, command, args.short)
        finally:
            db.close()


if __name__ == "__main__":
    main()
