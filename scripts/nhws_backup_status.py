#!/usr/bin/env python3
"""Read-only forced command for the hosted DZDistro backup dashboard."""

import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path


SNAPSHOT = re.compile(r"[0-9a-f]{64}\Z")
CONFIG = Path("/etc/dzdistro-backups")
STATE = Path("/var/lib")
PROOF = "dzdistro-prod-backup-proof"


def record(path):
    try:
        with path.open() as source:
            return json.loads(source.read(64 << 10))
    except FileNotFoundError:
        return None


def systemd_state():
    names = ["dzdistro-staging-backup.timer", "dzdistro-prod-backup.timer",
             PROOF + ".timer", PROOF + ".service"]
    output = subprocess.check_output(
        ["/usr/bin/systemctl", "show", "-p", "Id,LoadState,ActiveState,NextElapseUSecRealtime,Result", *names],
        text=True, env={"PATH": "/usr/bin:/bin", "TZ": "UTC", "LC_ALL": "C"},
        stderr=subprocess.DEVNULL, timeout=8,
    )
    units = {}
    for block in output.strip().split("\n\n"):
        properties = dict(line.split("=", 1) for line in block.splitlines())
        units[properties["Id"]] = properties
    return units


def point(timestamp, snapshot):
    value = dt.datetime.fromisoformat(timestamp)
    if value.tzinfo is None or not SNAPSHOT.fullmatch(snapshot):
        raise ValueError("Invalid backup state")
    return {"time": value.astimezone(dt.UTC).isoformat(), "snapshot": snapshot}


def environment_status(environment, units):
    prefix = "dzdistro-" + environment + "-backup"
    status = record(STATE / prefix / "status.json")
    proof_path = CONFIG / (environment + "-accepted")
    proof = record(proof_path)
    latest = point(status["last_success"], status["snapshot_id"]) if status is not None else None
    daily = units.get(prefix + ".timer", {})
    initial = units.get(PROOF + ".timer", {}) if environment == "prod" else {}
    service = units.get(PROOF + ".service", {}) if environment == "prod" else {}
    next_run = None
    for timer, kind in ((daily, "daily"), (initial, "first")):
        scheduled = timer.get("NextElapseUSecRealtime")
        if timer.get("ActiveState") == "active" and scheduled not in (None, "", "n/a"):
            timestamp = dt.datetime.strptime(scheduled, "%a %Y-%m-%d %H:%M:%S UTC").replace(tzinfo=dt.UTC)
            next_run = {"time": timestamp.isoformat(), "kind": kind}
            break

    if proof is not None:
        accepted = (dt.datetime.fromtimestamp(proof_path.stat().st_mtime, dt.UTC).isoformat()
                    if environment == "staging" else proof["accepted_at"])
        restore = {"state": "verified", **point(accepted, proof["restore_snapshot"])}
    elif service.get("ActiveState") in {"active", "activating"}:
        restore = {"state": "running"}
    elif service.get("Result") not in {None, "", "success"}:
        restore = {"state": "failed"}
    elif initial.get("ActiveState") == "active":
        restore = {"state": "scheduled"}
    else:
        restore = {"state": "pending"}
    return {"latest": latest, "next": next_run, "restore": restore}


def status():
    units = systemd_state()
    environments = {}
    for label, environment in (("staging", "staging"), ("production", "prod")):
        try:
            environments[label] = environment_status(environment, units)
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            environments[label] = {"unavailable": True}
    return {"readAt": dt.datetime.now(dt.UTC).isoformat(), "environments": environments}


if __name__ == "__main__":
    try:
        if os.environ.get("SSH_ORIGINAL_COMMAND") != "nhws-backup-status":
            raise ValueError("Unsupported command")
        request = json.loads(sys.stdin.buffer.read(256))
        if request != {"version": 1}:
            raise ValueError("Unsupported request")
        print(json.dumps(status()))
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(1)
