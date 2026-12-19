"""Offline. No root, real scheduler, installed paths, credentials or SDK."""
from contextlib import redirect_stdout
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
NODE = sys.argv.pop()
spec = importlib.util.spec_from_file_location("once", ROOT / "scripts/x-reader-la-once.py")
once = importlib.util.module_from_spec(spec)
spec.loader.exec_module(once)

FAKE = r"""
import json, os, signal, subprocess, sys, time
from pathlib import Path
from datetime import datetime, timedelta
scenario = Path("scenario").read_text()
task = json.load(sys.stdin)
with open("calls", "a") as out:
    out.write(json.dumps([task, dict(os.environ)]) + "\n")
print("SECRET_SESSION /private Cookie: HIDDEN", file=sys.stderr)
def emit(kind, **fields):
    print(json.dumps(dict(version=1, runId=task["runId"], type=kind, **fields)), flush=True)
if task.get("mode") == "doctor":
    emit("doctor", protocolVersion=1, sdkVersion="0.20.1", sessionAvailable=scenario != "inactive",
         coolingDown=scenario == "cooldown", nextRetryAt=None)
    emit("cycle_complete", requests=0, completedAccounts=0)
    sys.exit(0)
if scenario in ("interrupt", "timeout"):
    assert os.getpid() == os.getpgrp() == os.getsid(0)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    sub = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(15)"])
    Path("group").write_text(str(os.getpid()))
    if scenario == "interrupt":
        os.kill(os.getppid(), signal.SIGINT)
    time.sleep(15)
if scenario in ("login_or_access_challenge", "rate_limited"):
    emit("paused", reason=scenario, nextRetryAt=None if scenario.startswith("login") else "2099-01-01T00:00:00Z")
    emit("cycle_complete", requests=1, completedAccounts=0, reason=scenario)
    sys.exit(0)
if scenario == "garbage":
    print("SECRET_SESSION /private Cookie: HIDDEN")
    sys.exit(0)
account = dict(username="elonmusk", userId="44196397")
when = datetime.fromisoformat(task["accounts"][0]["throughAt"]) - timedelta(hours=1)
i = str((int(when.timestamp()) * 1000 - 1288834974657) << 22) if scenario != "other" else "123"
feed = dict(id=i, username="elonmusk", text="SECRET_SESSION🚀", displayName="SECRET_NAME",
            createdAt=when.strftime("%Y-%m-%dT%H:%M:%SZ"), profileUrl="https://x.com/elonmusk",
            tweetUrl=f"https://x.com/elonmusk/status/{i}", userAvatar="", hashtags=[], likes=0,
            retweets=0, replies=0, quotes=0, views=0, media=[], quotedTweet=None,
            origin="watch", contentComplete=True, contentSource="owned-reader", queryLabel="owned-reader / full")
if scenario == "reply": feed["eventType"] = "NEW_TWEET_REPLY"
if scenario == "wrong_time": feed["createdAt"] = (when - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
if scenario == "wrong_author": feed["userId"] = "7"
if scenario == "older_mismatch": feed["createdAt"] = (when + timedelta(seconds=61)).strftime("%Y-%m-%dT%H:%M:%SZ")
if scenario != "empty":
    emit("tweet", account=account, feedItem=feed,
         evidence=dict(entryId="tweet-"+i, entryType="TimelineTimelineItem", selection="standalone",
                       tweetId=i, userId="44196397", pinned=False))
multiple = scenario in ("multiple", "older_mismatch", "latest_mismatch")
if multiple:
    later = when + timedelta(minutes=1)
    newer = str((int(later.timestamp()) * 1000 - 1288834974657) << 22)
    reported = when - timedelta(seconds=1) if scenario == "latest_mismatch" else later
    emit("tweet", account=account, feedItem=dict(feed, id=newer, createdAt=reported.strftime("%Y-%m-%dT%H:%M:%SZ"),
         tweetUrl=f"https://x.com/elonmusk/status/{newer}"),
         evidence=dict(entryId="tweet-"+newer, entryType="TimelineTimelineItem", selection="standalone",
                       tweetId=newer, userId="44196397", pinned=False))
emit("account_complete", **account, throughAt=task["accounts"][0]["throughAt"],
     checkedAt=task["accounts"][0]["throughAt"], complete=True, pages=1,
     accepted=2 if multiple else int(scenario != "empty"), quarantined=0, reason=None, coverageKind="posts-and-quotes",
     replyCoverageComplete=False, replyReason="reply_page_budget_unavailable")
emit("cycle_complete", requests=81 if scenario == "budget" else 2, completedAccounts=1)
if scenario == "trailing": emit("error", reason="SECRET_SESSION")
if scenario == "crash": sys.exit(2)
"""


def iso(timestamp):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(timestamp))


class TestOnce(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.account = SimpleNamespace(pw_uid=os.getuid(), pw_dir=tmp.name)
        for name in ("BASE", "PRIVATE", "CONTROL"):
            self.enterContext(patch.object(once, name, self.base))
        self.enterContext(patch.object(once, "INTERRUPTED", False))
        (self.base / "scripts").mkdir()
        (self.base / "scripts/x-owned-reader-bridge.py").write_text(FAKE)
        # Resolve imports against just the allowlisted files, without app modules or node_modules.
        (self.base / "src/lib").mkdir(parents=True)
        for relative in ("scripts/x-reader-la-once.mjs", "src/lib/x-owned-reader-config.ts",
                         "src/lib/x-owned-reader-protocol.ts", "src/lib/x-owned-reader-reasons.ts"):
            shutil.copyfile(ROOT / relative, self.base / relative)
        (self.base / "node").symlink_to(NODE)
        (self.base / "venv/bin").mkdir(parents=True)
        (self.base / "venv/bin/python3.12").symlink_to(sys.executable)
        self.db = sqlite3.connect(self.base / "accounts.db")
        self.addCleanup(self.db.close)
        self.db.execute("create table accounts(proxy text)")
        self.enterContext(patch.object(once, "command", side_effect=lambda *a, **kw: (str(os.getpid()), "")))
        self.start = int(time.time()) - 10
        self.end = self.start + 600
        self.window = dict(fromAt=iso(self.start - 7200), throughAt=iso(self.start))
        present = once.present
        self.enterContext(patch.object(once, "present", side_effect=lambda path:
                                      str(path).startswith(tmp.name) and present(path)))

    def run_case(self, scenario, plan=None, *, claimed=True):
        (self.base / "scenario").write_text(scenario)
        plan = plan or self.config()
        control = Path(tempfile.mkdtemp(dir=self.base))
        original_idle = once.idle
        # Exercise the real fork/wait, doctor, receipt and read. Never change identity.
        with tempfile.TemporaryFile(mode="w+") as out, redirect_stdout(out), \
             patch.object(once, "CONTROL", control), patch.object(once, "drop"), \
             patch.object(once, "idle", side_effect=lambda own=False: original_idle(True) if own else None), \
             patch.object(once, "check_schedules"):
            status = once.execute(self.account, *plan)
            out.seek(0)
            result = out.read()
        self.assertEqual((control / "pm80.used").exists(), claimed, result)
        self.assertNotRegex(result, "SECRET|Cookie|HIDDEN|private|accounts.db|https?://")
        self.assertEqual(status, int(scenario not in ("ok", "multiple", "older_mismatch") or not claimed))
        return result

    def config(self, **data):
        (self.base / "once.json").write_text(json.dumps({"startUtc": iso(self.start), **self.window, **data}))
        original = once.secure
        def secure(path, uid, *args, **kwargs):
            self.assertEqual(uid, 0)
            original(path, os.getuid(), *args, **kwargs)
        with patch.object(once, "secure", secure):
            return once.configuration()

    def test_plan_budget_and_privacy(self):
        with patch.dict(os.environ, {"TWS_PROXY": "SECRET", "NODE_OPTIONS": "SECRET", "HTTPS_PROXY": "SECRET"}):
            summary = self.run_case("ok", self.config())
        stamp = self.start - 3600
        sample = (stamp * 1000 - 1288834974657) << 22
        self.assertIn(f"READ_OK author=@elonmusk tweetId={sample} createdAt={iso(stamp)[:-1]}.000Z textLength=15 requests=2", summary)
        (doctor, env), (read, env2) = map(json.loads, (self.base / "calls").read_text().splitlines())
        self.assertEqual(env, env2)
        self.assertFalse({"TWS_PROXY", "HTTPS_PROXY", "NODE_OPTIONS", "PYTHONPATH"} & env.keys())
        self.assertNotEqual(doctor["runId"], read["runId"])
        self.assertEqual(doctor["maxRequests"], 0)
        self.assertEqual(read["accounts"], [dict(username="elonmusk", userId="44196397", **self.window)])
        self.assertEqual([read[k] for k in ("maxRequests", "deadlineMs", "minIntervalMs", "maxPages")],
                         [80, 180000, 2000, 5])

    def test_most_recent_main_post_in_window(self):
        summary = self.run_case("multiple")
        self.assertIn(f"createdAt={iso(self.start - 3540)[:-1]}.000Z", summary)
        self.assertEqual(summary.count("tweetId="), 1)

    def test_older_mismatch_does_not_veto_latest_sample(self):
        summary = self.run_case("older_mismatch")
        latest = ((self.start - 3540) * 1000 - 1288834974657) << 22
        self.assertIn(f"READ_OK author=@elonmusk tweetId={latest} ", summary)
        self.assertEqual(summary.count("tweetId="), 1)

    def test_latest_mismatch_cannot_fall_back_to_older_post(self):
        summary = self.run_case("latest_mismatch")
        self.assertIn("STOP reason=protocol_invalid", summary)
        self.assertNotIn("READ_OK", summary)

    def test_config_and_proxy(self):
        proxy = "http://dedicated:SECRET@proxy.invalid:8080"
        self.run_case("ok", self.config(proxy=proxy))
        for line in (self.base / "calls").read_text().splitlines():
            task, env = json.loads(line)
            for key in ("TWS_PROXY", "HTTPS_PROXY", "HTTP_PROXY"):
                self.assertEqual(env.get(key), None if task.get("mode") == "doctor" else proxy)
        for data in ({"path": "/private"}, {"command": "false"}, {"proxy": "file:///bad"},
                     {"proxy": "http://host:80\nX"}, {"startUtc": "invalid"}):
            with self.assertRaises(once.Stop):
                self.config(**data)
        (self.base / "once.json").chmod(0o644)
        with self.assertRaisesRegex(once.Stop, "permissions"):
            self.config()

    def test_window_and_expiry(self):
        with patch.object(time, "time", return_value=self.start):
            self.config(fromAt=iso(self.start - 86400))
            for seconds in (0, -1, 86401):
                with self.assertRaisesRegex(once.Stop, "window"):
                    self.config(fromAt=iso(self.start - seconds))
            with self.assertRaisesRegex(once.Stop, "outside_slot"):
                self.config(startUtc=iso(self.start + 1))
            with self.assertRaisesRegex(once.Stop, "outside_slot"):
                self.config(throughAt=iso(self.start + 1))
            with self.assertRaisesRegex(once.Stop, "expired"):
                self.config(fromAt=iso(self.start - 30000), throughAt=iso(self.start - 21601))
        with patch.object(time, "time", return_value=self.start + 21600):
            self.config()
        with patch.object(time, "time", return_value=self.start + 21601):
            with self.assertRaisesRegex(once.Stop, "expired"):
                self.config()
        self.assertFalse((self.base / "pm80.used").exists())
        self.assertFalse((self.base / "calls").exists())

    def test_preflight_failure_never_claims_or_reads(self):
        db = self.base / "accounts.db"
        db.chmod(0o644)
        self.assertIn("permissions", self.run_case("ok", claimed=False))
        db.chmod(0o600)
        self.db.execute("insert into accounts values ('SECRET')")
        self.db.commit()
        self.assertIn("account_proxy", self.run_case("ok", claimed=False))
        self.db.execute("delete from accounts")
        self.db.commit()
        self.assertFalse((self.base / "calls").exists())
        self.assertIn("session_unavailable", self.run_case("inactive", claimed=False))
        self.assertIn("session_cooldown", self.run_case("cooldown", claimed=False))
        calls = [json.loads(line)[0] for line in (self.base / "calls").read_text().splitlines()]
        self.assertEqual([t["mode"] for t in calls], ["doctor", "doctor"])
        self.assertFalse((self.base / "accounts.db.reader.lock").exists())
        self.assertFalse((self.base / "cooldown.json").exists())

    def test_read_only_preflight_does_not_create_wal_sidecars(self):
        self.assertEqual(self.db.execute("PRAGMA journal_mode=WAL").fetchone(), ("wal",))
        self.db.close()
        self.assertIn("session_format", self.run_case("ok", claimed=False))
        self.assertFalse(list(self.base.glob("accounts.db-*")))
        self.assertFalse((self.base / "calls").exists())

    def test_guard(self):
        with patch.object(sys, "argv", ["once", "--path"]):
            with self.assertRaisesRegex(once.Stop, "identity"):
                once.main()
        once.consume()
        with self.assertRaises(FileExistsError):
            once.consume()
        for end in (time.time() - 1, time.time() + 199, time.time() + 601):
            with self.assertRaisesRegex(once.Stop, "outside_slot"):
                once.check_time(end, 200)

    def test_handoff_order_without_privileges(self):
        order = []
        reader = SimpleNamespace(pw_uid=1111, pw_gid=2222)
        operator = SimpleNamespace(pw_uid=3333, pw_gid=4444)
        self.enterContext(patch.object(sys, "argv", ["once"]))
        self.enterContext(patch.object(once.pwd, "getpwnam", side_effect=[reader, operator]))
        self.enterContext(patch.object(once.resource, "setrlimit"))
        self.enterContext(patch.object(signal, "signal"))
        target = dict(username="elonmusk", userId="44196397", **self.window)
        self.enterContext(patch.object(once, "configuration", return_value=(self.end, {}, target)))
        self.enterContext(patch.object(os, "fork", return_value=555))
        self.enterContext(patch.object(os, "waitpid", side_effect=lambda *_: (order.append(("wait",)) or (555, 0))))
        self.enterContext(patch.multiple(os, getuid=lambda: 0, geteuid=lambda: 0,
                                        getresgid=lambda: (2222,) * 3, getresuid=lambda: (1111,) * 3,
                                        getgroups=lambda: [], chdir=lambda _: None))
        def track(obj, fn):
            self.enterContext(patch.object(obj, fn, side_effect=lambda *a: order.append((fn, *a))))
        for name in ("idle", "check_schedules", "consume", "phase"):
            track(once, name)
        for name in ("setgroups", "setgid", "setuid"):
            track(os, name)
        once.main()
        self.assertEqual(order, [("idle",), ("check_schedules", 1111), ("wait",), ("idle",), ("consume",),
                                 ("setgroups", []), ("setgid", 2222), ("setuid", 1111),
                                 ("phase", False, self.end, {}, target)])

    def test_process_and_cron_veto_before_fork_or_claim(self):
        plan = self.config()
        with patch.object(os, "fork") as fork:
            for outputs, reason in (([("123", "")], "in_progress"), ([(None, ""), ("job", "")], "cron")):
                with patch.object(once, "command", side_effect=outputs), self.assertRaisesRegex(once.Stop, reason):
                    once.execute(self.account, *plan)
                self.assertFalse((self.base / "pm80.used").exists())
            fork.assert_not_called()

    def test_scheduler(self):
        with self.assertRaisesRegex(once.Stop, "in_progress"):
            once.idle()
        with patch.object(once, "command", return_value=(None, "")):
            once.idle()
        with self.assertRaisesRegex(once.Stop, "cron"):
            once.check_schedules(123)
        with patch.object(once, "command", return_value=(None, "no crontab for xreader-la")), \
             patch.object(Path, "iterdir", return_value=[]), patch.object(Path, "is_file", return_value=False), \
             patch.object(once, "present", return_value=False):
            for service in ("User=xreader-la", "User=123", "ExecStart=/bin/runuser -u xreader-la"):
                with patch.object(once, "systemctl", side_effect=["other.timer enabled", "", "job.service",
                                                                "LoadState=loaded\n" + service]):
                    with self.assertRaisesRegex(once.Stop, "timer"):
                        once.check_schedules(123)

    def test_user_timer_directory(self):
        (self.base / ".config/systemd/user").mkdir(parents=True)
        self.assertIn("timer", self.run_case("ok", claimed=False))
        self.assertFalse((self.base / "calls").exists())

    def test_session_rechecks(self):
        with patch.object(once, "command", side_effect=lambda *a, **kw:
                          ("77 78" if (self.base / "calls").exists() else str(os.getpid()), "")):
            self.assertIn("in_progress", self.run_case("ok", claimed=False))
        self.assertEqual(len((self.base / "calls").read_text().splitlines()), 1)
        with (self.base / "accounts.db.reader.lock").open("ab") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertIn("in_progress", self.run_case("ok", claimed=False))
        self.db.execute("insert into accounts values ('SECRET')")
        self.db.commit()
        with self.assertRaisesRegex(once.Stop, "account_proxy"):
            once.session(self.account)

    def test_pauses(self):
        self.assertIn("session_cooldown", self.run_case("cooldown", claimed=False))
        self.assertEqual(len((self.base / "calls").read_text().splitlines()), 1)
        self.assertIn("login_or_access_challenge requests=1 nextRetryAt=null",
                      self.run_case("login_or_access_challenge"))
        self.assertIn("rate_limited requests=1 nextRetryAt=2099-01-01T00:00:00Z", self.run_case("rate_limited"))

    def test_fail_closed(self):
        for scenario in ("empty", "other", "garbage", "trailing", "wrong_time", "wrong_author", "reply", "budget"):
            with self.subTest(scenario=scenario):
                self.assertIn("STOP ", self.run_case(scenario))
        with self.assertRaisesRegex(once.Stop, "bridge_failed"):
            self.run_case("crash")

    def test_group(self):
        original = once.bridge
        for scenario, reason in (("timeout", "bridge_timeout"), ("interrupt", "interrupted")):
            with self.subTest(scenario=scenario), patch.object(once, "bridge",
                    side_effect=lambda data, env, _: original(data, env, 2)):
                previous = signal.signal(signal.SIGINT, once.on_signal)
                try:
                    with self.assertRaisesRegex(once.Stop, reason):
                        self.run_case(scenario)
                finally:
                    signal.signal(signal.SIGINT, previous)
                with self.assertRaises(ProcessLookupError):
                    os.killpg(int((self.base / "group").read_text()), 0)


if __name__ == "__main__":
    unittest.main()
