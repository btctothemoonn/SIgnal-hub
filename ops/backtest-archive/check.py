"""Local read-only audit. Run manually, outside the daily transfer."""
import sqlite3
from contextlib import closing

from archive import ROOT, TABLES


def verify(db):
    db.execute("BEGIN")
    result = db.execute("PRAGMA quick_check").fetchone()
    if result != ("ok",):
        raise RuntimeError(f"quick_check failed: {result}")
    total = initial = tables = 0
    for entries in TABLES.values():
        for name in entries:
            first = db.execute("SELECT scanned,transferred,added FROM _runs "
                               "WHERE name=? ORDER BY at_ms LIMIT 1", (name,)).fetchone()
            expected = db.execute("SELECT sum(added) FROM _runs WHERE name=?", (name,)).fetchone()[0]
            rows = db.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
            if not first or len(set(first)) != 1 or rows != expected:
                raise RuntimeError(f"{name}: {first=} {expected=} {rows=}")
            print(f"{name} first={first[0]} archived={rows}")
            initial += first[0]
            total += rows
            tables += 1
    print(f"quick_check ok, {tables=} {initial=} {total=}")


if __name__ == "__main__":
    with closing(sqlite3.connect((ROOT / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        verify(db)
