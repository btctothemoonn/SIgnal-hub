#!/usr/bin/python3.12 -ISB
"""PM #80. Start only from the approved root console, with env -i and -I -S."""
import ctypes
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import resource
import select
import signal
import sqlite3
import stat
import subprocess
import sys
import time
from contextlib import closing
from datetime import datetime
from urllib.parse import urlsplit
from uuid import uuid4

BASE = Path("/usr/local/libexec/x-reader-la")
CONTROL = Path("/etc/x-reader-la")
PRIVATE = Path("/var/lib/xreader-la")
USER = "xreader-la"
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "LC_ALL": "C", "TZ": "UTC"}
TARGET = dict(username="elonmusk", userId="44196397",
              fromAt="2026-12-15T22:00:00Z", throughAt="2026-12-16T00:00:00Z")
INTERRUPTED = False


class Stop(Exception):
    """Only literal reason codes from this module."""


def require(ok, reason="preflight"):
    if not ok:
        raise Stop(reason)


def on_signal(*_):
    global INTERRUPTED
    INTERRUPTED = True


def check_time(end, reserve):
    require(not INTERRUPTED, "interrupted")
    require(end - 600 <= time.time() <= end - reserve, "outside_slot")


def present(path):
    # A dangling link counts as present. Permission and I/O errors must abort.
    try:
        Path(path).lstat()
        return True
    except FileNotFoundError:
        return False


def secure(path, uid, mode, directory=False):
    info = path.lstat()
    require(info.st_uid == uid and stat.S_IMODE(info.st_mode) == mode, "permissions")
    require(stat.S_ISDIR(info.st_mode) if directory else
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "permissions")
    require(not any(key.startswith("system.posix_acl") for key in os.listxattr(path)), "permissions")


def configuration():
    secure(CONTROL, 0, 0o700, directory=True)
    path = CONTROL / "once.json"
    secure(path, 0, 0o600)
    data = json.loads(path.read_text())
    require(set(data) <= {"startUtc", "proxy"}, "configuration")
    start = datetime.fromisoformat(data["startUtc"])
    require(start.strftime("%Y-%m-%dT%H:%M:%SZ") == data["startUtc"], "configuration")
    require(start >= datetime.fromisoformat(TARGET["throughAt"]), "configuration")
    env = ENV.copy()
    if "proxy" in data:
        value = data["proxy"]
        require(re.fullmatch(r"[!-~]{1,2048}", value) and "\\" not in value, "configuration")
        url = urlsplit(value)
        require(url.scheme in ("http", "https") and url.hostname and url.port
                and not (url.path or url.query or url.fragment), "configuration")
        # twscrape supplies a custom httpx transport, so HTTPS_PROXY alone is insufficient.
        env.update(TWS_PROXY=value, HTTPS_PROXY=value, HTTP_PROXY=value)
    return start.timestamp() + 600, env


def command(*args, allow_absent=False):
    result = subprocess.run(args, env=ENV, stdin=subprocess.DEVNULL, capture_output=True,
                            timeout=8, text=True)
    if allow_absent and result.returncode == 1:
        return None, result.stderr.strip()
    require(result.returncode == 0, "scheduler_unknown")
    return result.stdout, result.stderr


def idle(own=False):
    pids, err = command("/usr/bin/pgrep", "-u", USER, allow_absent=True)
    if own:
        require(not err and pids is not None and pids.split() == [str(os.getpid())], "in_progress")
    else:
        require(not err and pids is None, "in_progress")


def systemctl(*args):
    output, err = command("/usr/bin/systemctl", "--no-pager", "--no-legend", "--plain", *args)
    require(not err, "scheduler_unknown")
    return output


def check_schedules(uid):
    cron, err = command("/usr/bin/crontab", "-u", USER, "-l", allow_absent=True)
    require(cron is None and err == f"no crontab for {USER}", "cron")
    # Include system cron entries, beyond the user's own spool.
    for file in [Path("/etc/crontab"), *Path("/etc/cron.d").iterdir()]:
        if file.is_file():
            require(USER not in file.read_text(), "cron")
    require(not present(f"/var/lib/systemd/linger/{USER}"), "timer")
    timers = set()
    for verb in ("list-unit-files", "list-units"):
        for line in systemctl(verb, "--type=timer", "--all").splitlines():
            name = line.split()[0]
            require(name.endswith(".timer") and not name.startswith("-"), "scheduler_unknown")
            require(USER not in name, "timer")
            if not name.endswith("@.timer"):  # templates cannot run without an instance
                timers.add(name)
    for timer in sorted(timers):
        triggers = systemctl("show", "-p", "Triggers", "--value", timer).split()
        require(triggers, "scheduler_unknown")
        for unit in triggers:
            require(unit.endswith(".service") and not unit.startswith("-"), "scheduler_unknown")
            props = systemctl("show", "-p", "User,LoadState,ExecStart,ExecStartPre,ExecStartPost", unit)
            require("LoadState=loaded" in props.splitlines(), "scheduler_unknown")
            require(USER not in unit + props and f"User={uid}" not in props.splitlines(), "timer")


def consume():
    # An exclusive, durable root receipt survives crashes, uninstall and reinstall.
    with (CONTROL / "pm80.used").open("xb") as receipt:
        os.fsync(receipt.fileno())
    fd = os.open(CONTROL, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def session(account):
    idle(own=True)
    uid = account.pw_uid
    secure(PRIVATE, uid, 0o700, directory=True)
    for root in (Path(account.pw_dir) / ".config", Path(account.pw_dir) / ".local/share",
                 Path(f"/run/user/{uid}")):
        # No private user units or overrides, even when its manager is currently down.
        require(not present(root / "systemd/user"), "timer")
    db = PRIVATE / "accounts.db"
    secure(db, uid, 0o600)
    for name in ("accounts.db.reader.lock", "cooldown.json", "cooldown.json.tmp",
                 "owned-reader-pause-diagnostics.jsonl"):
        if present(PRIVATE / name):
            secure(PRIVATE / name, uid, 0o600)
    with (PRIVATE / "accounts.db.reader.lock").open("ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=1)) as conn:
            # Never fetch proxy values or cookie columns. Fail closed on unknown schema.
            count, = conn.execute("SELECT count(*) FROM accounts WHERE coalesce(proxy,'') != ''").fetchone()
            require(count == 0, "account_proxy")


def make_task(doctor):
    task = dict(version=1, runId=str(uuid4()), sessionDbPath=str(PRIVATE / "accounts.db"),
                cooldownFilePath=str(PRIVATE / "cooldown.json"), minIntervalMs=2000)
    if doctor:
        task.update(mode="doctor", accounts=[], maxPages=0, maxRequests=0, deadlineMs=10000)
    else:
        task.update(accounts=[TARGET], maxPages=5, maxRequests=80, deadlineMs=180000)
    return task


def reap(child):
    # The supervisor is a Linux subreaper. A grandchild may outlive the group leader.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            pass
        until = time.monotonic() + 2
        while time.monotonic() < until:
            if child.poll() is not None:
                try:
                    if os.waitpid(-child.pid, os.WNOHANG)[0]:
                        continue
                except ChildProcessError:
                    return
            time.sleep(0.03)
    raise Stop("cleanup_failed")


def bridge(payload, env, timeout):
    require(not INTERRUPTED, "interrupted")
    deadline = time.monotonic() + timeout
    output = bytearray()
    child = subprocess.Popen([BASE / "venv/bin/python3.12", "-I", "-B",
                              BASE / "scripts/x-owned-reader-bridge.py"],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             env=env, cwd=BASE, start_new_session=True)
    try:
        with child.stdin:
            child.stdin.write(payload)  # one fixed task, well below PIPE_BUF
        while True:
            require(not INTERRUPTED, "interrupted")
            require(time.monotonic() < deadline, "bridge_timeout")
            if not select.select([child.stdout], [], [], 0.1)[0]:
                continue
            chunk = os.read(child.stdout.fileno(), 65536)
            if not chunk:
                try:
                    child.wait(0.1)
                    break
                except subprocess.TimeoutExpired:
                    continue
            output.extend(chunk)
            require(len(output) <= 16 * 1024 * 1024, "bridge_output_limit")
        require(child.returncode == 0, "bridge_failed")
        return output
    finally:
        child.stdout.close()
        reap(child)


def execute(account, end, env):
    # PR_SET_CHILD_SUBREAPER, also reap orphaned descendants of the detached bridge.
    require(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0)
    for doctor in (True, False):
        session(account)
        reserve = 230 if doctor else 200
        check_time(end, reserve)
        task = make_task(doctor)
        payload = json.dumps(task).encode() + b"\n"
        events = bridge(payload, env, task["deadlineMs"] / 1000 + 5)
        check_time(end, 6)
        result = subprocess.run([BASE / "node", BASE / "scripts/x-reader-la-once.mjs"],
                                input=payload + events, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=5, env=ENV, cwd=BASE)
        check_time(end, 0)
        expected = b"DOCTOR_OK " if doctor else b"READ_OK "
        if result.returncode == 1 and result.stdout.startswith(b"STOP "):
            print(result.stdout.decode().strip(), flush=True)
            return 1
        require(result.returncode == 0 and result.stdout.startswith(expected), "validator")
        print(result.stdout.decode().strip(), flush=True)
    return 0


def main():
    require(len(sys.argv) == 1 and os.getuid() == os.geteuid() == 0, "identity")
    os.umask(0o077)
    os.chdir("/")
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(sig, on_signal)
    account = pwd.getpwnam(USER)
    operator = pwd.getpwnam("orca")
    require(account.pw_uid not in (0, operator.pw_uid) and account.pw_gid not in (0, operator.pw_gid),
            "identity")
    end, env = configuration()
    check_time(end, 260)
    idle()
    check_schedules(account.pw_uid)
    idle()
    check_time(end, 235)
    consume()
    os.setgroups([])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    require(os.getresuid() == (account.pw_uid,) * 3 and os.getresgid() == (account.pw_gid,) * 3
            and os.getgroups() == [], "identity")
    return execute(account, end, env)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Stop as exc:
        reason = str(exc)
    except FileExistsError:
        reason = "already_used"
    except BlockingIOError:
        reason = "in_progress"
    except Exception:
        reason = "preflight_or_runtime"
    print(f"STOP reason={reason} requests=unknown nextRetryAt=unknown")
    sys.exit(1)
