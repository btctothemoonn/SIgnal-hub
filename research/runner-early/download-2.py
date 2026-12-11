"""Fetch the phase's BTC hourly closes and prior-day OI used by step two."""

import csv
import io
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from zipfile import ZipFile

BASE = "https://data.binance.vision/data/futures/um"
HOUR = 3_600_000


def archive(url, path):
    if path.is_file():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    result = subprocess.run(
        ["curl", "-sS", "--retry", "3", "--max-time", "60",
         "-o", str(temp), "-w", "%{http_code}", f"{BASE}/{url}"],
        check=True, capture_output=True, text=True,
    )
    if result.stdout == "200":
        temp.replace(path)
        return path
    temp.unlink(missing_ok=True)
    if result.stdout != "404":
        raise RuntimeError(f"HTTP {result.stdout}: {url}")
    return None


def csv_rows(path):
    with ZipFile(path) as zipped, zipped.open(zipped.namelist()[0]) as member:
        yield from csv.reader(io.TextIOWrapper(member))


def btc_closes(root, months):
    closes = {}
    for month in months:
        stem = f"BTCUSDT-1h-{month}"
        path = archive(f"monthly/klines/BTCUSDT/1h/{stem}.zip", root / f"{stem}.zip")
        if path is None:
            raise RuntimeError(f"Missing BTCUSDT monthly klines: {month}")
        for row in csv_rows(path):
            if row and row[0].isdigit():
                closes[int(row[0]) + HOUR] = float(row[4])
    if any(later - earlier != HOUR for earlier, later in zip(sorted(closes), sorted(closes)[1:])):
        raise RuntimeError("Gap in BTCUSDT hourly klines")
    return closes


def prior_oi(root, cache, rows):
    days = {}
    for row in rows:
        when = row["time"] - 24 * HOUR
        stamp = datetime.fromtimestamp(when / 1000, timezone.utc)
        key = (row["symbol"], stamp.date().isoformat())
        days.setdefault(key, {})[stamp.strftime("%Y-%m-%d %H:%M:%S")] = when

    def get(job):
        (symbol, day), stamps = job
        path = root / "data" / "metrics" / symbol / f"{day}.zip"
        if not path.is_file():
            path = archive(f"daily/metrics/{symbol}/{symbol}-metrics-{day}.zip",
                           cache / "metrics" / symbol / f"{day}.zip")
        if path is None:
            return symbol, None
        return symbol, {stamps[row[0]]: float(row[2]) for row in csv_rows(path)
                        if row and row[0] in stamps and row[2]}

    values = {}
    missing_days = 0
    with ThreadPoolExecutor(24) as pool:
        for symbol, selected in pool.map(get, sorted(days.items())):
            if selected is None:
                missing_days += 1
            else:
                values.setdefault(symbol, {}).update(selected)
    return values, len(days), missing_days


def main():
    root, phase = Path(sys.argv[1]), sys.argv[2]
    months = {"train": range(5, 9), "validation": range(8, 12)}[phase]
    cache = root / "study-2"
    rows = json.loads((cache / f"{phase}-e0.json").read_text())
    btc = btc_closes(cache, [f"2026-{month:02d}" for month in months])
    oi, days, missing = prior_oi(root, cache, rows)
    for row in rows:
        time = row["time"]
        previous = time - 24 * HOUR
        basis = oi.get(row["symbol"], {}).get(previous)
        now = row.pop("oiNow")
        row["F2"] = now / basis - 1 if now is not None and basis and basis > 0 else None
        row["F8"] = btc[time] / btc[previous] - 1
    payload = {"rows": rows, "oiDays": days, "oiMissingDays": missing}
    (cache / f"{phase}-features.json").write_text(json.dumps(payload, allow_nan=False))


if __name__ == "__main__":
    main()
