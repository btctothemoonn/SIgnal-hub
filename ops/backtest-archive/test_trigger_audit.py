"""Exercise the actual Node trigger generator and the SQLite -> status.json path."""
import contextlib
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

import archive
import check
import export


class TriggerAuditTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.remote = self.root / "hk"
        self.path = "market-alerts/alerts.sqlite"
        self.db = sqlite3.connect(self.root / "history.sqlite")
        self.addCleanup(self.db.close)
        for path, entries in archive.TABLES.items():
            file = self.remote / path
            file.parent.mkdir(parents=True, exist_ok=True)
            with contextlib.closing(sqlite3.connect(file)) as db:
                for name, clock in entries.items():
                    extra = f", {clock} INTEGER" if clock else ""
                    db.execute(f"CREATE TABLE {name}(id TEXT PRIMARY KEY, price REAL{extra})")
        self.pull()

    def pull(self):
        code = archive.EXPORT.read_text().split("if __name__ ==")[0]
        code += f"\nROOT = Path({str(self.remote)!r})\nmain()\n"
        with contextlib.redirect_stdout(io.StringIO()):
            archive.sync(self.db, [sys.executable, "-c", code])

    def deploy(self):
        code = """
            import { DatabaseSync } from "node:sqlite";
            import { captureArchiveChanges } from "./src/lib/backtest-archive.ts";
            for (const [path, names] of Object.entries(JSON.parse(process.argv[2]))) {
                const db = new DatabaseSync(process.argv[1] + "/" + path);
                captureArchiveChanges(db, names);
                db.close();
            }
        """
        subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e", code,
                        str(self.remote), json.dumps(export.VERSION_TABLES)],
                       cwd=archive.EXPORT.parents[2], check=True)

    def publish(self, live=True):
        probe = (lambda: export.inspect_sources(self.remote)) if live else None
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            ok = check.publish(self.root, probe=probe)
        state = json.loads((self.root / "status.json").read_text())
        self.assertEqual(ok, state["ok"])
        self.journal = err.getvalue()
        return state

    def test_not_deployed_then_all_sources_disappear(self):
        state = check.health(self.db, int(time.time()*1000), {})
        self.assertTrue(state["ok"])
        self.assertEqual(state["trigger_audit"]["state"], "not_deployed")
        self.deploy()
        self.assertTrue(self.publish()["ok"])
        for path in export.VERSION_TABLES:
            with contextlib.closing(sqlite3.connect(self.remote / path)) as db:
                db.executescript("DROP TABLE archive_source; DROP TABLE archive_changes;")
        self.assertFalse(self.publish()["ok"])
        self.assertIn("archive_source", self.journal)

    def test_drop_update_revert_and_repair(self):
        self.deploy()
        self.pull()
        state = self.publish(False)
        self.assertTrue(state["ok"])
        self.assertEqual(state["trigger_audit"]["verified"], 60)
        self.assertEqual(state["version_sources"], 9)
        with contextlib.closing(sqlite3.connect(self.remote / self.path)) as db:
            db.executescript("""
                INSERT INTO market_alert_tickers VALUES('BTC',10,1);
                DROP TRIGGER archive_market_alert_tickers_UPDATE;
                UPDATE market_alert_tickers SET price=99;
                UPDATE market_alert_tickers SET price=10;
            """)
        self.assertFalse(self.publish()["ok"])  # live check before the next pull
        self.pull()
        state = self.publish(False)
        self.assertFalse(state["ok"])
        self.assertEqual(state["trigger_audit"]["verified"], 59)
        self.assertIn("archive_market_alert_tickers_UPDATE", self.journal)
        self.assertIn(self.path, self.journal)
        self.deploy()
        self.assertTrue(self.publish()["ok"])

    def test_missing_insert_and_changed_trim_and_business_body(self):
        self.deploy()
        with contextlib.closing(sqlite3.connect(self.remote / self.path)) as db:
            db.executescript("""
                DROP TRIGGER archive_market_alert_tickers_INSERT;
                DROP TRIGGER archive_trim;
                CREATE TRIGGER archive_trim AFTER INSERT ON archive_changes BEGIN SELECT 1; END;
                DROP TRIGGER archive_important_push_market_scans_UPDATE;
                CREATE TRIGGER archive_important_push_market_scans_UPDATE
                  AFTER UPDATE ON important_push_market_scans BEGIN SELECT 1; END;
            """)
        state = self.publish()
        self.assertFalse(state["ok"])
        self.assertIn("archive_market_alert_tickers_INSERT", self.journal)
        self.assertIn("archive_trim", self.journal)
        self.assertIn("archive_important_push_market_scans_UPDATE", self.journal)
        self.assertEqual(state["trigger_audit"]["verified"], 57)


if __name__ == "__main__":
    unittest.main()
