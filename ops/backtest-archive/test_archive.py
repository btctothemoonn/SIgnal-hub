import contextlib
import io
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

import archive

TABLES = {"market-alerts/alerts.sqlite": {
    "market_card_minutes": "at", "market_alert_tickers": "updated_at",
    archive.SCAN: "scanned_at",
}}


class PullTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "market-alerts/alerts.sqlite"
        self.source.parent.mkdir()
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

    def test_versions_complete_time_retry_and_prune_gap(self):
        self.vps.executescript("""
            CREATE TABLE archive_source(generation TEXT);
            INSERT INTO archive_source VALUES ('g1');
            CREATE TABLE archive_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER,
                source_table TEXT,payload TEXT);
            INSERT INTO archive_changes(at_ms,source_table,payload) VALUES
                (1,'market_alert_tickers','{"price":10}'),
                (1,'market_alert_tickers','{"price":12}'),
                (1,'market_alert_tickers','{"price":10}');
        """)
        self.pull()
        self.pull(short=True)
        rows = list(archive.read_versions(self.db, "market_alert_tickers"))
        self.assertEqual([r["row"]["price"] for r in rows], [10, 12, 10])
        cutoff = rows[0]["completed_ms"] - 1
        self.assertEqual(list(archive.read_versions(self.db, "market_alert_tickers", cutoff)), [])
        self.assertGreater(rows[0]["completed_ms"], rows[0]["at_ms"])
        self.vps.executescript("""
            DELETE FROM archive_changes;
            INSERT INTO archive_changes VALUES(6,2,'market_alert_tickers','{"price":15}');
        """)
        self.pull()
        self.assertEqual(self.one("SELECT missing FROM _gaps"), 2)
        self.assertEqual(len(list(archive.read_versions(self.db, "market_alert_tickers"))), 4)

    def test_scan_timestamp_fix_behind_cursor(self):
        self.vps.executescript("""
            INSERT INTO important_push_market_scans VALUES ('B','unknown',NULL);
            INSERT INTO important_push_market_scans VALUES ('C','anchor',1200);
        """)
        self.pull()
        self.vps.executescript("UPDATE important_push_market_scans SET scanned_at=1111 WHERE symbol='B';")
        self.pull()
        self.pull()
        self.assertEqual(self.one("SELECT scanned_at FROM effective_scans WHERE symbol='B'"), 1111)
        self.assertEqual(self.one("SELECT count(*) FROM effective_scans"), 3)
        self.assertIsNone(self.one("SELECT scanned_at FROM important_push_market_scans WHERE symbol='B'"))

    def test_health_warns_before_expiry_and_remembers_failure(self):
        import check
        self.pull()
        now = self.one("SELECT max(at_ms) FROM _runs") + 210 * 60000
        status = check.health(self.db, now, {"daily": "exit-code"}, TABLES)
        self.assertIn("market_card_minutes", status["warnings"])
        self.assertNotIn("important_push_market_scans", status["warnings"])
        self.assertIn("daily", status["failures"])
        self.assertFalse(status["ok"])

    def test_correction_survives_same_pass_delete_and_incomplete_transfer(self):
        self.pull()
        self.vps.executescript("""
            CREATE TABLE archive_source(generation TEXT);
            INSERT INTO archive_source VALUES ('g2');
            CREATE TABLE archive_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER,
                source_table TEXT,payload TEXT);
            INSERT INTO archive_changes VALUES
                (1,2,'important_push_market_scans','{"symbol":"B","scan_id":"old","scanned_at":800}'),
                (2,3,'market_alert_tickers','{"price":11}');
        """)
        with self.assertRaises(EOFError):
            self.pull("""
original = page
def page(rows, previous):
    if rows and rows[0][2] == 'important_push_market_scans':
        original(rows[:1], previous)
        sys.exit(255)
    return original(rows, previous)
main()
""", short=True)
        self.assertEqual(self.one("SELECT count(*) FROM _source"), 0)
        self.assertEqual(self.one("SELECT count(*) FROM _pages"), 0)
        self.assertEqual(self.one("SELECT count(*) FROM _scan_fixes"), 0)
        self.pull(short=True)
        self.assertEqual(self.one("SELECT scanned_at FROM effective_scans WHERE symbol='B'"), 800)
        self.assertEqual(self.one("SELECT count(*) FROM _pages"), 1)
        self.assertEqual(self.one("SELECT seq FROM _source"), 2)

    def test_failure_file_survives_recovery(self):
        import check
        import json
        self.pull()
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stderr(io.StringIO()) as err:
            root = Path(tmp)
            with sqlite3.connect(root / "history.sqlite") as target:
                self.db.backup(target)
            self.assertFalse(check.publish(root, "short", "timeout"))
            self.assertIn("ERROR archive job short failed", err.getvalue())
            state = json.loads((root / "status.json").read_text())
            self.assertEqual(state["failures"]["short"], "timeout")
            check.publish(root, "short", "success")
            state = json.loads((root / "status.json").read_text())
            self.assertNotIn("short", state["failures"])
            self.assertEqual(state["last_failure"]["result"], "timeout")

    def test_schema_drift_fails_closed(self):
        self.pull()
        self.vps.executescript("ALTER TABLE market_card_minutes ADD COLUMN high REAL;")
        with self.assertRaisesRegex(ValueError, "changed schema"):
            self.pull()
        self.assertEqual(self.one("SELECT count(*) FROM _runs"), 3)


if __name__ == "__main__":
    unittest.main()
