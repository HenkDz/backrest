#!/usr/bin/python3 -B
"""Install the recovery engine's bridge change on a host that already runs it.

Without --apply it only prints the diff. It adds the bridge lines to the
installed unit and engine config and installs the bridge helper. It refuses
when the installed limits or build guards differ from the reviewed files in
examples/nhweb/recovery-engine, and it never writes the slice, the candidate
unit or the guards. It does not start, stop or restart any engine.
"""
import argparse
import difflib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
EXAMPLE = REPO / "examples" / "nhweb" / "recovery-engine"
HELPER_SOURCE = REPO / "scripts" / "nhws_recovery_engine_bridge.sh"
HELPER = "usr/local/libexec/nhweb-backups/recovery-engine-bridge"
UNIT = "etc/systemd/system/nhweb-recovery-engine.service"
CONFIG = "etc/nhweb-backups/isolated-docker.json"
BACKUPS = "etc/nhweb-backups/rollback"
# Installed files that hold the limits and build guards: compared, never written.
REVIEWED = {
    "etc/systemd/system/nhweb-recovery.slice": "nhweb-recovery.slice",
    "etc/systemd/system/nhweb-staging-candidate17.service": "nhweb-staging-candidate17.service",
    "usr/local/libexec/nhweb-backups/staging-candidate17-supervisor": "staging-candidate17-supervisor",
    "usr/local/libexec/nhweb-backups/run-recovery": "run-recovery",
    "etc/nhweb-backups/staging-candidate17/start-postgres.sh": "staging-candidate17-start-postgres.sh",
    "etc/nhweb-backups/staging-candidate17/pg_hba.conf": "staging-candidate17-pg_hba.example.conf",
}
BRIDGE_KEYS = ("bridge", "userland-proxy", "ip")
UNITS = ("nhweb-recovery-engine.service", "nhweb-staging-candidate17.service")


class Refusal(Exception):
    pass


def settings(unit):
    """A unit's lines without comments, blank lines and the helper's hooks."""
    return [line.strip() for line in unit.splitlines()
            if line.strip() and not line.startswith("#") and "recovery-engine-bridge" not in line]


def neutral(text):
    # The repository holds placeholders where a host has its tailnet addresses.
    text = re.sub(r"\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b", "TAILNET_IP", text)
    return re.sub(r"\b[A-Z_]+_TAILNET_IP\b", "TAILNET_IP", text).strip() + "\n"


def diff(old, new, name):
    return "".join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), name, name + " (new)"))


def plan(root):
    """Return {relative path: (old text or None, new text, mode)} or raise Refusal."""
    for target, source in REVIEWED.items():
        installed = root / target
        if not installed.is_file():
            raise Refusal(f"/{target} is missing")
        if neutral(installed.read_text()) != neutral((EXAMPLE / source).read_text()):
            raise Refusal(f"/{target} differs from examples/nhweb/recovery-engine/{source}")
    for unit in list(REVIEWED) + [UNIT]:
        if unit.endswith((".service", ".slice")) and (root / (unit + ".d")).exists():
            raise Refusal(f"/{unit}.d holds overrides that were not reviewed")

    wanted_unit = (EXAMPLE / "nhweb-recovery-engine.service").read_text()
    unit = (root / UNIT).read_text()
    if settings(unit) != settings(wanted_unit):
        raise Refusal(f"/{UNIT} differs from the reviewed unit in more than the bridge lines")

    wanted = json.loads((EXAMPLE / "daemon.example.json").read_text())
    config = json.loads((root / CONFIG).read_text())
    for name in set(wanted) | set(config):
        if name not in BRIDGE_KEYS and wanted.get(name) != config.get(name):
            raise Refusal(f"/{CONFIG} differs from the reviewed config in {name!r}")
    if config.get("bridge") not in ("none", wanted["bridge"]):
        raise Refusal(f"/{CONFIG} has an unexpected bridge {config.get('bridge')!r}")
    # Keep the host's own keys and order; only the bridge keys change.
    merged = {}
    for name, value in config.items():
        if name in BRIDGE_KEYS and name != "bridge":
            continue
        merged[name] = value
        if name == "bridge":
            merged.update({key: wanted[key] for key in BRIDGE_KEYS})
    old_config = (root / CONFIG).read_text()
    new_config = old_config
    if config != merged:
        # Rewrite the bridge line in the file's own style so that the diff shows nothing else.
        line = re.compile(r'^([ \t]*)"bridge"(\s*:\s*)"none",[ \t]*$', re.M)
        if len(line.findall(old_config)) != 1 or any(key in config for key in BRIDGE_KEYS[1:]):
            raise Refusal(f"/{CONFIG} does not hold the bridge setting on a line of its own")
        new_config = line.sub(lambda found: "\n".join(
            f'{found[1]}"{key}"{found[2]}{json.dumps(wanted[key])},' for key in BRIDGE_KEYS), old_config)
        if json.loads(new_config) != merged:
            raise Refusal(f"/{CONFIG} could not be changed line by line")

    helper = root / HELPER
    return {
        HELPER: (helper.read_text() if helper.is_file() else None, HELPER_SOURCE.read_text(), 0o755),
        CONFIG: (old_config, new_config, 0o600),
        UNIT: (unit, wanted_unit, 0o644),
    }


def write(path, text, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".new")
    with open(temporary, "w", newline="\n") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temporary, mode)
    os.replace(temporary, path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="write the changes shown by a run without it")
    parser.add_argument("--root", default="/", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    root = Path(args.root)
    live = args.root == "/"
    try:
        changes = {name: change for name, change in plan(root).items() if change[0] != change[1]}
        if live and args.apply:
            for unit in UNITS:
                if subprocess.run(["systemctl", "is-active", "--quiet", unit]).returncode == 0:
                    raise Refusal(f"{unit} is running")
    except Refusal as refusal:
        print(f"refused: {refusal}", file=sys.stderr)
        return 1
    if not changes:
        print("already installed")
        return 0
    for name, (old, new, _) in changes.items():
        sys.stdout.write(diff(old or "", new, "/" + name))
    if not args.apply:
        print("\nnothing written; rerun with --apply to install")
        return 0
    backup = root / BACKUPS / ("engine-bridge-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
    backup.mkdir(parents=True, mode=0o700)
    for name, (old, _, mode) in changes.items():
        if old is not None:
            write(backup / Path(name).name, old, mode)
    for name, (_, new, mode) in changes.items():
        write(root / name, new, mode)
    if live:
        subprocess.run(["systemctl", "daemon-reload"], check=True)
    print(f"\ninstalled; previous files are in {backup}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
