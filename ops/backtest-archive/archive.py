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


def setup_history(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS _completion(
            name TEXT, started_ms INTEGER, completed_ms INTEGER, PRIMARY KEY(name,started_ms));
        CREATE INDEX IF NOT EXISTS _pending ON _completion(completed_ms) WHERE completed_ms IS NULL;
        CREATE TABLE IF NOT EXISTS _trigger_audit(path TEXT PRIMARY KEY, report TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS _source(
            path TEXT PRIMARY KEY, generation TEXT, seq INTEGER, polled_ms INTEGER, tables_json TEXT);
        CREATE TABLE IF NOT EXISTS _pages(
            path TEXT, generation TEXT, first_seq INTEGER, last_seq INTEGER, started_ms INTEGER,
            packed BLOB, PRIMARY KEY(path,generation,first_seq));
        CREATE INDEX IF NOT EXISTS _page_source ON _pages(path);
        CREATE TABLE IF NOT EXISTS _gaps(
            path TEXT, detected_ms INTEGER, missing INTEGER, detail TEXT);
    """)
    # Only post-commit wall time may be used for as-of queries. On upgrade, or after
    # a crash between commit and timestamping, use this first confirmed read conservatively.
    with db:
        if not db.execute("SELECT 1 FROM _completion LIMIT 1").fetchone():
            db.execute("INSERT OR IGNORE INTO _completion SELECT name,at_ms,NULL FROM _runs")
    mark_complete(db)


def mark_complete(db):
    with db:
        db.execute("UPDATE _completion SET completed_ms=? WHERE completed_ms IS NULL",
                   (time.time_ns() // 1_000_000 + 1,))


def scan_view(db, schema):
    columns = ",".join(f'"{name}"' for name, _, _ in schema)
    keys = ",".join(f'"{name}"' for name, _, pk in schema if pk)
    db.execute(f"CREATE TABLE IF NOT EXISTS _scan_fixes AS SELECT {columns}, _archived_ms, CAST(NULL AS TEXT) AS batch FROM {SCAN} LIMIT 0")
    db.execute(f"CREATE UNIQUE INDEX IF NOT EXISTS _fixed_key ON _scan_fixes({keys})")
    db.execute(f"""CREATE VIEW IF NOT EXISTS effective_scans AS
        SELECT s.*,c.completed_ms FROM {SCAN} s JOIN _completion c
        ON c.name='{SCAN}' AND c.started_ms=s._archived_ms
        LEFT JOIN _scan_fixes f USING ({keys})
        WHERE f.scanned_at IS NULL UNION ALL SELECT {columns},f._archived_ms,c.completed_ms
        FROM _scan_fixes f JOIN _completion c ON c.name=f.batch AND c.started_ms=f._archived_ms""")


def fix_scan(db, row, started, batch=SCAN):
    db.execute(f"INSERT OR IGNORE INTO _scan_fixes VALUES ({','.join('?' for _ in row)},?,?)",
               (*row, started, batch))


def receive_versions(db, stream, path, prior, started):
    generation, end, sources, audit = read_header(stream, "versions")
    if not generation and not prior:
        return  # Compatible with the old VPS until the release is authorised.
    if not generation:
        raise RuntimeError(f"version stream disappeared: {path}")
    now = started
    cursor = prior[1] if prior and prior[0] == generation else 0
    if end < cursor:
        raise RuntimeError(f"version sequence went backwards: {path} {cursor} -> {end}")
    total = 0

    def gap(missing, reason):
        print(f"ERROR archive gap {path} {reason}, missing={missing}", flush=True)
        db.execute("INSERT INTO _gaps VALUES(?,?,?,?)", (path, now, missing, reason))

    with db:
        db.execute("BEGIN")
        if prior and prior[0] != generation:
            gap(None, "source generation changed")
        while cursor < end:
            size, expected = read_header(stream, "page")
            packed = stream.read(size)
            rows = json.loads(zlib.decompress(packed))
            if not rows or len(rows) != expected:
                raise ValueError(f"incomplete version page for {path}")
            for seq, _, table, payload in rows:
                if seq <= cursor or seq > end:
                    raise ValueError(f"invalid sequence in {path}")
                if seq != cursor + 1:
                    gap(seq - cursor - 1, f"seq {cursor+1}..{seq-1}")
                cursor = seq
                if table == SCAN:
                    record = json.loads(payload)
                    if record["scanned_at"] is not None:
                        fix_scan(db, [record[c[1]] for c in db.execute(f"PRAGMA table_info({SCAN})")
                                      if c[1] != "_archived_ms"], now, path)
            db.execute("INSERT INTO _pages VALUES(?,?,?,?,?,?)",
                       (path, generation, rows[0][0], cursor, now, packed))
            total += len(rows)
        db.execute("INSERT OR REPLACE INTO _trigger_audit VALUES(?,?)", (path, json.dumps(audit)))
        db.execute("INSERT OR REPLACE INTO _source VALUES(?,?,?,?,?)",
                   (path, generation, cursor, now, json.dumps(sources)))
        db.execute("INSERT INTO _completion VALUES(?,?,NULL)", (path, now))
    mark_complete(db)
    print(f"{path} changes={total} through={cursor}", flush=True)


def read_versions(db, table, as_of_ms=2**63 - 1):
    """Read committed revisions, including repeated states, in source sequence order."""
    path = next(path for path, tables in TABLES.items() if table in tables)
    sql = """SELECT p.generation,p.packed,c.completed_ms FROM _pages p
        JOIN _completion c ON c.name=p.path AND c.started_ms=p.started_ms
        WHERE p.path=? AND c.completed_ms<=? ORDER BY p.rowid"""
    for generation, packed, completed in db.execute(sql, (path, as_of_ms)):
        for seq, at, name, payload in json.loads(zlib.decompress(packed)):
            if name == table:
                yield dict(generation=generation, seq=seq, at_ms=at,
                           completed_ms=completed, row=json.loads(payload))


def read_header(stream, tag):
    line = stream.readline()
    if not line:
        raise EOFError(f"SSH export interrupted, expected {tag}")
    record = json.loads(line)
    if record[0] != tag:
        raise ValueError(f"expected {tag}, received {record[0]}")
    return record[1:]


def receive(db, stream, table, clock, previous, started):
    name, schema = read_header(stream, "begin")
    if name != table or (previous and previous[0] != json.dumps(schema)):
        raise ValueError(f"unexpected table or changed schema for {table}")
    now = started
    received = size = 0
    before = db.total_changes
    with db:
        db.execute("BEGIN")
        sql = prepare(db, table, schema, clock)
        if table == SCAN:
            scan_view(db, schema)
        while True:
            line = stream.readline()
            if not line:
                raise EOFError(f"SSH interrupted during {table}")
            tag, count, extra = json.loads(line)
            if tag == "end":
                break
            if tag == "repair" and table == SCAN:
                changed = db.total_changes
                fix_scan(db, extra, now)
                before += db.total_changes - changed
                continue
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
        db.execute("INSERT INTO _completion VALUES(?,?,NULL)", (table, now))
    mark_complete(db)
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
    setup_history(db)
    started = time.time_ns() // 1_000_000
    request, previous = {}, {}
    for path, entries in tables.items():
        prior = db.execute("SELECT generation,seq FROM _source WHERE path=?", (path,)).fetchone()
        request[path] = {"_prior": prior}
        for table in entries:
            if short and table not in SHORT and not (table == SCAN and not db.execute(
                    "SELECT 1 FROM sqlite_master WHERE name='_scan_fixes'").fetchone()):
                continue
            previous[table] = db.execute("SELECT schema_json FROM _runs WHERE name=? "
                                         "ORDER BY at_ms DESC LIMIT 1", (table,)).fetchone()
            row = db.execute("SELECT state FROM _cursor WHERE name=?", (table,)).fetchone()
            request[path][table] = json.loads(row[0]) if row else {}
            if table == SCAN and previous[table]:
                keys = ",".join(f'"{name}"' for name, _, pk in json.loads(previous[table][0]) if pk)
                request[path][table]["null_keys"] = db.execute(
                    f"SELECT {keys} FROM {SCAN} WHERE scanned_at IS NULL "
                    f"EXCEPT SELECT {keys} FROM _scan_fixes" if db.execute(
                        "SELECT 1 FROM sqlite_master WHERE name='_scan_fixes'").fetchone()
                    else f"SELECT {keys} FROM {SCAN} WHERE scanned_at IS NULL").fetchall()
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            proc.stdin.write(json.dumps(request).encode())
            proc.stdin.close()
            for path, entries in request.items():
                prior = entries.pop("_prior")
                for table in entries:
                    receive(db, proc.stdout, table, tables[path][table], previous[table], started)
                receive_versions(db, proc.stdout, path, prior, started)
            read_header(proc.stdout, "done")
            if proc.wait(timeout=30):
                raise RuntimeError(f"export exited {proc.returncode}")
        finally:
            if proc.poll() is None:
                proc.kill()


def export_command():
    return [
        "ssh", "-T", "-F", str(HOME / ".ssh/signal-hub-orca/ssh_config"),
        "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=15",
        "-oServerAliveInterval=15", "-oServerAliveCountMax=3", "signal-hub-vps",
        "nice -n 19 ionice -c 3 python3 -c " + shlex.quote(EXPORT.read_text()),
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--short", action="store_true", help="sub-day windows and hourly samples")
    args = parser.parse_args()
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, exist_ok=True)
    with (ROOT / "pull.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        db = sqlite3.connect(ROOT / "history.sqlite", timeout=30)
        try:
            sync(db, export_command(), args.short)
        finally:
            db.close()


if __name__ == "__main__":
    main()
