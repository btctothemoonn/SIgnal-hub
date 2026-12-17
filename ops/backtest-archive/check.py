"""Local read-only SQLite audit and private archive status file."""
import argparse
import fcntl
import json
import os
import sys
import time
import sqlite3
import subprocess
from contextlib import closing

from archive import ROOT, SHORT, TABLES, export_command
from export import VERSION_TABLES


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


# Minutes. The last confirmed read is a conservative start for an outage, not
# a claim that the source contains a new row every interval.
DAY = 1440
RETENTION = {
    245: "market_card_minutes",
    720: "daily_brief_intraday_candidate",
    DAY: "probe_headers",
    2 * DAY: "x_985_post_rechecks",
    7 * DAY: "important_push_market_scans market_alert_tickers onchain_scan_batches",
    8 * DAY: "ai_usage_events",
    14 * DAY: "market_opportunity_diagnostics",
    15 * DAY: "holding_monitor_events holding_monitor_outbox holding_monitor_cooldowns",
    30 * DAY: ("market_opportunity_ai_runs market_liquidation_minutes market_liquidation_coverage "
               "market_runner_events eqn_news eqn_news_alias eqn_news_coins eqn_news_channels eqn_news_state"),
    90 * DAY: ("market_alert_events onchain_scan_events onchain_scan_status daily_brief_cache "
               "important_news_push_identity important_news_push_alias important_news_push_edition "
               "market_equity_hourly market_alert_outcomes wc_points wc_reserves"),
    180 * DAY: "market_positioning_hourly",
    400 * DAY: "rpc_local_usage",
    1095 * DAY: "wc_transfers wc_flow_hourly",
    # Before journal deployment these ephemeral guards can only be sampled.
    0: "market_squeeze_delivery_guard market_volatility_state",
}
WINDOW = {name: minutes for minutes, names in RETENTION.items() for name in names.split()}


def probe_triggers():
    # Independent of the pull schedule: a dropped trigger must not wait an hour.
    command = export_command()
    command[-1] += " --triggers"
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, timeout=60)
    except subprocess.TimeoutExpired:
        raise RuntimeError("trigger inspection timed out") from None
    if result.returncode:
        raise RuntimeError(f"trigger inspection failed, SSH exit {result.returncode}")
    reports = json.loads(result.stdout)
    if set(reports) != set(VERSION_TABLES):
        raise RuntimeError("incomplete trigger inspection")
    return reports


def trigger_audit(db, reports, monitored, warnings):
    if reports is None:
        # ExecStopPost reuses metadata captured with each successful pull.
        reports = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='_trigger_audit'").fetchone():
            reports = {path: json.loads(data) for path, data in db.execute("SELECT * FROM _trigger_audit")}
    active = sum(bool(item["source"]) for item in reports.values())
    if not monitored and not active:
        return dict(state="not_deployed", verified=0, sources=0)
    issues = {}
    verified = 0
    for path in VERSION_TABLES:
        report = reports.get(path)
        if not report or not report["source"]:
            issues[path] = {"missing": ["archive_source"]}
            continue
        verified += report["verified"]
        if report["missing"] or report["mismatched"]:
            issues[path] = {kind: report[kind] for kind in ("missing", "mismatched") if report[kind]}
    if issues:
        warnings["archive_triggers"] = issues
    return dict(state="degraded" if issues else "verified", verified=verified, sources=active)


def health(db, now, results, tables=TABLES, *, reports=None, monitored=False):
    warnings, progress = {}, {}
    failures = {key: value for key, value in results.items() if value != "success"}
    sources = db.execute("SELECT path,polled_ms,tables_json FROM _source").fetchall()
    audit = trigger_audit(db, reports, monitored or bool(sources), warnings)
    polls = {table: stamp for _, stamp, names in sources for table in json.loads(names)}
    for entries in tables.values():
        for name in entries:
            last = db.execute("SELECT max(started_ms) FROM _completion WHERE name=? "
                              "AND completed_ms IS NOT NULL", (name,)).fetchone()[0]
            interval = 60 if name in SHORT else DAY
            window = WINDOW[name]
            age = (now - last) // 60000 if last else None
            item = progress[name] = {"last_read_ms": last, "age_min": age, "retention_min": window}
            if last and window:
                item["expiry_risk_ms"] = last + window * 60000
            issues = []
            if last is None:
                issues.append("never archived")
            elif window and age + interval + 15 >= window:
                issues.append(f"expiry risk: {age} min since read, retention {window} min")
            elif name == "market_card_minutes" and age >= 80:
                issues.append(f"late backfill at risk: {age} min since pull, grace 120 min after rollout")
            elif age > interval + 30:
                issues.append(f"overdue: {age} min since read")
            if name in polls:
                age = (now - polls[name]) // 60000
                item["version_age_min"] = age
                if age >= 90:
                    issues.append(f"version expiry risk: {age} min since pull, buffer 180 min")
            if issues:
                warnings[name] = issues
    gaps = [dict(path=path, detected_ms=at, missing=n, reason=reason)
            for path, at, n, reason in db.execute(
                "SELECT * FROM _gaps ORDER BY detected_ms DESC LIMIT 20")]
    if gaps and now - gaps[0]["detected_ms"] < 86400000:
        warnings["version_gaps"] = gaps
    return dict(ok=not (failures or warnings), failures=failures, warnings=warnings,
                version_sources=len(sources), trigger_audit=audit, history_gaps=gaps, tables=progress)


def publish(root, service=None, result=None, *, probe=None):
    """Serialize ExecStopPost and timer reports; never log source payloads."""
    now = time.time_ns() // 1_000_000
    target = root / "status.json"
    with (root / "status.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = json.loads(target.read_text()) if target.exists() else {}
        results = previous.get("results", {})
        last_failure = previous.get("last_failure")
        if service:
            results[service] = result
            if result != "success":
                last_failure = dict(at_ms=now, service=service, result=result)
                print(f"ERROR archive job {service} failed: {result}", file=sys.stderr)
        monitored = previous.get("trigger_monitoring", False) or bool(previous.get("version_sources"))
        try:
            reports = probe() if probe else None
            if reports and any(report["source"] for report in reports.values()):
                monitored = True
            with closing(sqlite3.connect((root / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
                status = health(db, now, results, reports=reports, monitored=monitored)
        except Exception as exc:
            status = dict(ok=False, failures={"check": str(exc)}, warnings={})
        status["trigger_monitoring"] = monitored or bool(status.get("version_sources"))
        status.update(checked_ms=now, results=results, last_failure=last_failure)
        pending = target.with_suffix(".tmp")
        pending.write_text(json.dumps(status, indent=2) + "\n")
        pending.replace(target)
        if not status["ok"]:
            print(f"ERROR archive failures={status['failures']} warnings={status['warnings']}",
                  file=sys.stderr)
        else:
            print(f"archive OK: {len(status['tables'])} tables, {status['version_sources']} version sources")
        return status["ok"]


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--service", choices=["daily", "short"])
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args()
    ok = publish(ROOT, args.service, os.getenv("SERVICE_RESULT", "unknown"),
                 probe=None if args.service else probe_triggers)
    if not args.status and not args.service:
        with closing(sqlite3.connect((ROOT / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            verify(db)
    # The archive unit already carries the real process result. The independent
    # health timer must surface its own alarms even if the pull never started.
    if not args.service and not ok:
        raise SystemExit(1)
