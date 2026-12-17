"""Read-only SSH payload. No installation, local files or long-lived snapshots."""
import hashlib
import json
import sqlite3
import sys
import time
import zlib
from pathlib import Path

ROOT = Path.home() / "signal-hub/.signal-hub"
SCAN = "important_push_market_scans"
# Indexed time columns. Fixed boundaries keep old pages stable across inserts,
# deletes and backfills (e.g. five weeks for a newly covered equity).
HOUR = 3_600_000
BUCKETS = {
    "market_card_minutes": ("at", 5 * 60_000),
    "probe_headers": ("at_ms", HOUR),
    "market_liquidation_minutes": ("minute_at", HOUR),
    "market_liquidation_coverage": ("minute_at", 24 * HOUR),
    "market_positioning_hourly": ("hour_ms", 6 * HOUR),
    "market_equity_hourly": ("hour_ms", 6 * HOUR),
}


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def throttle(start, cpu, size):
    # Between queries only. Target <=20% of one core and <=1 MiB/s compressed.
    time.sleep(max(0, max((time.process_time() - cpu) * 5, size / 1048576)
                   - (time.monotonic() - start)))


def emit(value):
    sys.stdout.buffer.write(encode(value) + b"\n")


def page(rows, previous):
    data = encode(rows)
    digest = hashlib.sha256(data).hexdigest()
    if digest == previous:
        return digest, 0
    packed = zlib.compress(data, 1)
    emit(["page", len(packed), len(rows)])
    sys.stdout.buffer.write(packed)
    return digest, len(packed)


def export_table(db, table, old):
    info = db.execute(f"PRAGMA table_info({table})").fetchall()
    if not info:
        raise RuntimeError(f"missing source table {table}")
    schema = [[col[1], col[2], col[5]] for col in info]
    emit(["begin", table, schema])
    state = {}
    total = 0
    if table == SCAN:
        # Before the VPS upgrade, also revisit old NULLs even behind a valid anchor.
        predicates = " AND ".join(f'"{name}"=?' for name, _, pk in schema if pk)
        for key in old.pop("null_keys", []):
            fixed = db.execute(f"SELECT * FROM {table} WHERE {predicates} AND scanned_at IS NOT NULL",
                               key).fetchone()
            if fixed:
                emit(["repair", 1, fixed])
        # Check the last row in case a DB was restored
        # or the old high water mark expired during a prolonged outage.
        cursor = old.get("rowid", 0)
        anchor = db.execute(f"SELECT * FROM {table} WHERE rowid=?", (cursor,)).fetchone()
        if not anchor or list(anchor) != old.get("anchor"):
            cursor = 0
        end = db.execute(f"SELECT max(rowid) FROM {table}").fetchone()[0] or 0
        state = old if cursor else {}
        while cursor < end:
            start, cpu = time.monotonic(), time.process_time()
            rows = db.execute(f"SELECT rowid,* FROM {table} WHERE rowid>? AND rowid<=? "
                              "ORDER BY rowid LIMIT 4000", (cursor, end)).fetchall()
            if not rows:
                break
            cursor = rows[-1][0]
            state = {"rowid": cursor, "anchor": rows[-1][1:]}
            total += len(rows)
            _, size = page([r[1:] for r in rows], None)
            throttle(start, cpu, size)
    else:
        # Other tables have mutable values, non-monotonic keys or late inserts.
        # Compare bounded indexed ranges. Send only changed ranges. fetchall()
        # releases each SQLite read lock before compression, SSH or sleep.
        key, width = BUCKETS.get(table, ("rowid", 512))
        if table == "rpc_local_usage":  # WITHOUT ROWID, primary key starts with day
            key, width = "day", None
        first = db.execute(f"SELECT min({key}) FROM {table}").fetchone()[0]
        last = db.execute(f"SELECT max({key}) FROM {table}").fetchone()[0]
        while first is not None and first <= last:
            start, cpu = time.monotonic(), time.process_time()
            lo = first // width * width if width else first
            hi = min(last, lo + width - 1) if width else first
            rows = db.execute(f"SELECT * FROM {table} WHERE {key} BETWEEN ? AND ? "
                              f"ORDER BY {key}", (lo, hi)).fetchall()
            total += len(rows)
            state[str(lo)], size = page(rows, old.get(str(lo)))
            throttle(start, cpu, size)
            first = db.execute(f"SELECT min({key}) FROM {table} WHERE {key}>?", (hi,)).fetchone()[0]
    emit(["end", total, state])


def export_versions(db, prior):
    """Fetch bounded seq ranges after snapshots, including on hourly runs."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='archive_source'").fetchone():
        emit(["versions", None, 0, []])
        return
    generation = db.execute("SELECT generation FROM archive_source").fetchone()[0]
    cursor = prior[1] if prior and prior[0] == generation else 0
    end = db.execute("SELECT coalesce(max(seq),0) FROM archive_changes").fetchone()[0]
    sources = [r[0] for r in db.execute(
        "SELECT DISTINCT tbl_name FROM sqlite_master WHERE type='trigger' AND name GLOB 'archive_*_UPDATE'")]
    emit(["versions", generation, end, sources])
    while cursor < end:
        start, cpu = time.monotonic(), time.process_time()
        rows = db.execute("SELECT seq,at_ms,source_table,payload FROM archive_changes "
                          "WHERE seq>? AND seq<=? ORDER BY seq LIMIT 512", (cursor, end)).fetchall()
        if not rows:
            raise RuntimeError("archive_changes expired during export")
        cursor = rows[-1][0]
        _, size = page(rows, None)
        throttle(start, cpu, size)


def main():
    for path, entries in json.load(sys.stdin).items():
        db = sqlite3.connect((ROOT / path).as_uri() + "?mode=ro", uri=True, timeout=4)
        try:
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA temp_store=MEMORY")
            prior = entries.pop("_prior")
            for table, old in entries.items():
                export_table(db, table, old)
            export_versions(db, prior)
        finally:
            db.close()
    emit(["done"])


if __name__ == "__main__":
    main()
