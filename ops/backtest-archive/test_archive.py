import contextlib
import io
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

import archive

TABLES = {"alerts.sqlite": {
    "market_card_minutes": "at", "market_alert_tickers": "updated_at",
    archive.SCAN: "scanned_at",
}}


class PullTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "alerts.sqlite"
        self.vps = sqlite3.connect(self.source)
        self.addCleanup(self.vps.close)
        self.vps.executescript("""
            CREATE TABLE market_card_minutes(symbol TEXT, at INTEGER, close REAL,
                PRIMARY KEY(symbol,at)) WITHOUT ROWID;
            CREATE INDEX bars ON market_card_minutes(at);
            INSERT INTO market_card_minutes VALUES ('A',1000,42),('A',600000,43);
            CREATE TABLE market_alert_tickers(symbol TEXT PRIMARY KEY,updated_at TEXT,price REAL);
            INSERT INTO market_alert_tickers VALUES ('A','2026-12-01',42);
            CREATE TABLE important_push_market_scans(symbol TEXT,scan_id TEXT,scanned_at INTEGER,
                PRIMARY KEY(symbol,scan_id));
            INSERT INTO important_push_market_scans VALUES ('A','first',1000);
        """)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.payload = archive.EXPORT.read_text().split('if __name__ ==')[0]
        self.payload += f"\nROOT = Path({tmp.name!r})\n"

    def pull(self, code="main()", short=False):
        with contextlib.redirect_stdout(io.StringIO()):
            archive.sync(self.db, [sys.executable, "-c", self.payload + code], short, TABLES)

    def one(self, sql):
        return self.db.execute(sql).fetchone()[0]

    def test_retry_and_late_rows(self):
        original = self.source.read_bytes()
        self.pull()
        self.pull()
        self.assertEqual(original, self.source.read_bytes())
        self.assertEqual(self.one("SELECT sum(added) FROM _runs"), 4)
        self.assertEqual(self.one("SELECT sum(transferred) FROM _runs"), 4)
        self.vps.executescript("""
            INSERT INTO market_card_minutes VALUES ('B',1000,99);
            UPDATE market_alert_tickers SET price=88;
            INSERT INTO important_push_market_scans VALUES ('B','late',900);
        """)
        self.pull(short=True)
        self.assertEqual(self.one("SELECT count(*) FROM important_push_market_scans"), 1)
        self.pull()
        self.assertEqual(self.one("SELECT sum(added) FROM _runs"), 7)
        self.assertEqual(self.one("SELECT sum(price) FROM market_alert_tickers"), 130)
        self.assertEqual(self.one("SELECT count(*) FROM market_card_minutes"), 3)
        self.vps.executescript("""
            DELETE FROM important_push_market_scans;
            INSERT INTO important_push_market_scans VALUES ('B','new',2000);
            DELETE FROM market_card_minutes;
        """)
        self.pull()
        self.assertEqual(self.one("SELECT count(*) FROM important_push_market_scans"), 3)
        self.assertEqual(self.one("SELECT count(*) FROM market_card_minutes"), 3)

    def test_disconnect_after_page(self):
        self.pull()
        self.vps.executescript("INSERT INTO market_card_minutes VALUES ('C',2000,88);")
        cursor = self.one("SELECT state FROM _cursor WHERE name='market_card_minutes'")
        with self.assertRaises(EOFError):
            self.pull("""
original = page
def page(*args):
    original(*args)
    sys.exit(255)
main()
""")
        self.assertEqual(self.one("SELECT count(*) FROM market_card_minutes"), 2)
        self.assertEqual(cursor, self.one("SELECT state FROM _cursor WHERE name='market_card_minutes'"))
        self.vps.executescript("INSERT INTO market_card_minutes VALUES ('D',2000,13);")
        self.pull()
        self.assertEqual(self.one("SELECT count(*) FROM market_card_minutes"), 4)

    def test_schema_drift_fails_closed(self):
        self.pull()
        self.vps.executescript("ALTER TABLE market_card_minutes ADD COLUMN high REAL;")
        with self.assertRaisesRegex(ValueError, "changed schema"):
            self.pull()
        self.assertEqual(self.one("SELECT count(*) FROM _runs"), 3)


if __name__ == "__main__":
    unittest.main()
