"""One-shot export by the collector user. Never import collector code."""
import datetime
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
from contextlib import closing

DAY = 86400


def number(value):
    if type(value) is not int or not 0 <= value < 2**53:
        raise ValueError()
    return value


def snapshot(home, now):
    ledger = home / ".hermes/btw-shadow/muse-gap/bsc.sqlite3"
    today = now // DAY
    first = today - datetime.datetime.fromtimestamp(now, datetime.timezone.utc).day + 1
    with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True, timeout=0.15)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        since, daily, monthly, spent = db.execute("""
            SELECT min(day), sum(CASE WHEN day=? THEN units ELSE 0 END),
                   sum(CASE WHEN day>=? THEN units ELSE 0 END), sum(units)
            FROM meter WHERE provider='BLOCKPI' AND day<=?
        """, (today, first, today)).fetchone()
        sample = db.execute("""SELECT checked, remaining, accounted, ceiling
            FROM package_sample ORDER BY checked DESC LIMIT 1""").fetchone()
        grant = db.execute("SELECT checked, accounted, ceiling, until_s FROM grant_pi WHERE id=1").fetchone()

    data = dict(at=now*1000, since=number(since)*DAY*1000,
                today=number(daily), month=number(monthly), spent=number(spent))
    if sample:
        checked, remaining, accounted, ceiling = map(number, sample)
        if checked > now or accounted > spent or remaining > 50_000_000:
            raise ValueError()
        data.update(checked=checked*1000, remaining=remaining)
        if grant and grant[:3] == (checked, accounted, ceiling):
            data.update(ceiling=ceiling, until=number(grant[3])*1000)
        # Publish only reviewed package numbers associated with this sample.
        policy = home / ".config/btw-shadow/bsc-package-policy.json"
        try:
            with policy.open("rb") as stream:
                p = json.loads(stream.read(4097))
            total, expiry = number(p["total"]), number(p["expires_ms"])
            if (all(p[k] is True for k in ("free_only", "pay_as_you_go_off", "auto_buy_off", "auto_renew_off"))
                    and number(p["reviewed"]) <= checked < number(p["valid_to"]) <= expiry//1000
                    and remaining <= total <= 50_000_000 and total > 0):
                data.update(total=total, expires=expiry)
        except (OSError, KeyError, TypeError, ValueError):
            pass  # An unavailable policy cannot invalidate the independent meter.
    return data


def export(directory):
    data = snapshot(Path.home(), int(time.time()))
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
        name = Path(tmp.name)
        try:
            tmp.write(json.dumps(data, allow_nan=False).encode())
            tmp.flush()
            os.fsync(tmp.fileno())
            tmp.close()
            os.replace(name, directory / "rpc-blockpi.json")
        finally:
            name.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        export(Path(sys.argv[1]))
    except Exception:
        sys.exit("RPC snapshot unavailable")
