#!/usr/bin/env python3
"""Restore an exact encrypted backup in a self-expiring PostgreSQL sandbox."""

import contextlib
import datetime as dt
import fcntl
import json
import os
import re
import resource
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path


CONFIG_PATH = Path("/etc/nhweb-backups/postgres-recovery.json")
SNAPSHOT = re.compile(r"[0-9a-f]{64}\Z")
ALIAS = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
ARCHIVES = {"staging": "/dzdistro_staging.dump", "production": "/dzdistro_production.dump"}
TABLES = ("migrations", "users", "tenants", "documents", "products",
          "stock_movements", "cash_ledger_entries", "debt_ledger_entries")
DOCKER = ["docker", "-H", "unix:///var/run/docker.sock"]
COMMAND = "nhws-postgres-recovery"


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def unique_fields(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "invalid_request")
    return obj


def private_file(path):
    path = Path(path)
    require(path.is_absolute(), "invalid_configuration")
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
            "invalid_configuration")
    return path


def load_config(path):
    with private_file(path).open("rb") as source:
        cfg = json.loads(source.read(16 << 10), object_pairs_hook=unique_fields)
    require(set(cfg) == {"version", "stateDir", "repositories"} and cfg["version"] == 1,
            "invalid_configuration")
    state_dir = Path(cfg["stateDir"])
    info = state_dir.lstat()
    require(state_dir.is_absolute() and stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
            and not info.st_mode & 0o077, "invalid_configuration")
    seen = set()
    for environment, repo in cfg["repositories"].items():
        require(environment in ARCHIVES and SNAPSHOT.fullmatch(repo["repositoryId"]) is not None
                and repo["repositoryId"] not in seen and repo["host"] and repo["tag"]
                and re.fullmatch(r"sha256:[0-9a-f]{64}", repo["postgresImage"]),
                "invalid_configuration")
        seen.add(repo["repositoryId"])
        private_file(repo["passwordFile"])
        if repo["repository"].startswith("sftp:"):
            ssh_path = private_file(repo["sshConfig"])
            require(re.fullmatch(r"/[A-Za-z0-9._/-]+", str(ssh_path))
                    and ALIAS.fullmatch(repo["sshAlias"]) is not None
                    and repo["repository"].startswith("sftp:" + repo["sshAlias"] + ":"),
                    "invalid_configuration")
        else:
            require(Path(repo["repository"]).is_absolute(), "invalid_configuration")
    return cfg


def run_to_file(command, output, max_bytes, timeout, env=None):
    def limit_file():
        resource.setrlimit(resource.RLIMIT_FSIZE, (max_bytes, max_bytes))

    subprocess.run(command, stdout=output, stderr=subprocess.DEVNULL, env=env,
                   timeout=timeout, check=True, preexec_fn=limit_file)
    require(output.tell() < max_bytes, "output_limit")
    output.seek(0)


class Repository:
    def __init__(self, config, environment, workdir):
        self.config = config
        self.environment = environment
        self.workdir = workdir
        self.archive = ARCHIVES[environment]
        self.command = ["restic", "--no-cache", "--no-lock", "-r", config["repository"],
                        "--password-file", config["passwordFile"]]
        if config["repository"].startswith("sftp:"):
            self.command += ["-o", "sftp.command=ssh"
                             " -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes"
                             " -o ClearAllForwardings=yes -o ForwardAgent=no -o ConnectTimeout=10"
                             f" -F {config['sshConfig']} -s {config['sshAlias']} sftp"]
        self.env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}

    def metadata(self, *args):
        with tempfile.TemporaryFile(dir=self.workdir) as output:
            run_to_file(self.command + list(args), output, 8 << 20, 15, self.env)
            return json.load(output)

    def snapshots(self, snapshot_id=None):
        require(self.metadata("cat", "config")["id"] == self.config["repositoryId"],
                "repository_mismatch")
        args = ["snapshots", "--json", "--host", self.config["host"], "--tag", self.config["tag"]]
        if snapshot_id:
            args += [snapshot_id]
        items = []
        for item in self.metadata(*args):
            if (item["hostname"] != self.config["host"] or self.config["tag"] not in item.get("tags", [])
                    or item["paths"] not in ([self.archive], [self.archive.lstrip("/")])
                    or not SNAPSHOT.fullmatch(item["id"])
                    or snapshot_id is not None and snapshot_id != item["id"]):
                continue
            captured = dt.datetime.fromisoformat(item["time"])
            require(captured.tzinfo is not None, "repository_metadata_invalid")
            items.append((captured, item["id"], item["time"]))
        items.sort(reverse=True)
        return [{"id": snapshot, "time": original} for _, snapshot, original in items[:100]]

    def dump(self, snapshot, archive):
        run_to_file(self.command + ["dump", snapshot, self.archive], archive, 256 << 20, 300, self.env)
        require(archive.read(5) == b"PGDMP", "archive_invalid")
        archive.seek(0)


def docker(args, *, timeout=15, **kwargs):
    return subprocess.run(DOCKER + args, stderr=subprocess.DEVNULL, timeout=timeout, **kwargs)


@contextlib.contextmanager
def postgres(image, workdir):
    # An owned name is useful for cleanup even if the Docker client lost the run response.
    name = "nhws-postgres-rehearsal-" + uuid.uuid4().hex
    try:
        docker(["run", "-d", "--rm", "--pull=never", "--name", name,
                "--label", "nhws.postgres-rehearsal=true", "--network", "none",
                "--log-driver", "none", "--memory", "2g", "--cpus", "1", "--pids-limit", "128",
                "--security-opt", "no-new-privileges:true",
                "--tmpfs", "/var/lib/postgresql:rw,nosuid,nodev,size=1400m",
                "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,nodev,size=1400m",
                "--env", "PGDATA=/var/lib/postgresql/data/pgdata",
                "--env", "POSTGRES_HOST_AUTH_METHOD=trust", "--entrypoint", "timeout", image,
                "-k", "10", "600", "docker-entrypoint.sh", "postgres"],
               stdout=subprocess.DEVNULL, check=True)
        for _ in range(60):
            if docker(["exec", name, "pg_isready", "-q", "-h", "127.0.0.1",
                       "-U", "postgres"], timeout=3, stdout=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(1)
        else:
            raise Refusal("postgres_unavailable")
        docker(["exec", name, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1",
                "-c", "CREATE ROLE nhws_import LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
                "-c", "CREATE DATABASE nhws_rehearsal OWNER nhws_import TEMPLATE template0"],
               stdout=subprocess.DEVNULL, check=True)
        yield name
    finally:
        removal = docker(["rm", "-f", "-v", name], stdout=subprocess.DEVNULL)
        if removal.returncode != 0:
            # The container may have self-expired or failed to start. Verify Docker is reachable.
            with tempfile.TemporaryFile(dir=workdir) as remaining:
                docker(["ps", "-aq", "--filter", "name=^/" + name + "$"], stdout=remaining, check=True)
                require(remaining.tell() == 0, "cleanup_failed")


def rehearsal(repo, snapshot_id):
    require(len(repo.snapshots(snapshot_id)) == 1, "snapshot_unavailable")
    started = time.monotonic()
    # Docker inherits the file descriptor, so Python's read of the magic bytes must not read ahead.
    with tempfile.TemporaryFile(dir=repo.workdir, buffering=0) as archive:
        repo.dump(snapshot_id, archive)
        with postgres(repo.config["postgresImage"], repo.workdir) as name:
            options = "PGOPTIONS=-c search_path=pg_catalog -c statement_timeout=180000 -c lock_timeout=2000"
            docker(["exec", "-i", "-e", options, name, "pg_restore", "--exit-on-error", "--single-transaction",
                    "--no-owner", "--no-privileges", "--no-publications", "--no-subscriptions",
                    "--no-security-labels", "-U", "nhws_import", "-d", "nhws_rehearsal"],
                   stdin=archive, stdout=subprocess.DEVNULL, timeout=300, check=True)
            counts = {}
            for table in TABLES:
                # Require a physical table before running a count. Validation retains the restricted role.
                sql = ("SELECT relkind FROM pg_catalog.pg_class WHERE oid = "
                       f"pg_catalog.to_regclass('public.{table}');")
                verify = ["exec", "-e", options, name, "psql", "-XAt", "-U", "nhws_import",
                          "-d", "nhws_rehearsal", "-v", "ON_ERROR_STOP=1", "-c"]
                require(docker(verify + [sql], stdout=subprocess.PIPE, check=True).stdout == b"r\n",
                        "schema_incompatible")
                with tempfile.TemporaryFile(dir=repo.workdir) as output:
                    run_to_file(DOCKER + verify + [f"SELECT pg_catalog.count(*) FROM public.{table}"],
                                output, 64, 20)
                    count = output.read().decode().strip()
                require(re.fullmatch(r"0|[1-9][0-9]{0,18}", count), "schema_incompatible")
                counts[table] = count
    return {"snapshotId": snapshot_id, "verifiedAt": dt.datetime.now(dt.UTC).isoformat(),
            "durationMs": int((time.monotonic() - started) * 1000), "rowCounts": counts}


def handle(cfg, request):
    required = {"version", "environment", "actor", "action"}
    action = request.get("action")
    snapshot_id = request.get("snapshotId")
    allowed = required | ({"snapshotId"} if action == "rehearse" or snapshot_id is not None else set())
    require(set(request) == allowed and request["version"] == 1
            and action in ("snapshots", "rehearse") and isinstance(request["actor"], str)
            and 0 < len(request["actor"]) <= 128, "invalid_request")
    environment = request["environment"]
    require(environment in cfg["repositories"], "environment_unavailable")
    if action == "rehearse" or snapshot_id is not None:
        require(isinstance(snapshot_id, str) and SNAPSHOT.fullmatch(snapshot_id) is not None, "invalid_request")
    repo = Repository(cfg["repositories"][environment], environment, cfg["stateDir"])
    if action == "snapshots":
        return {"snapshots": repo.snapshots(snapshot_id)}
    with (Path(cfg["stateDir"]) / "rehearsal.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refusal("rehearsal_busy") from None
        return {"rehearsal": rehearsal(repo, snapshot_id)}


def main():
    environment = ""
    try:
        require(os.environ.get("SSH_ORIGINAL_COMMAND") == COMMAND, "invalid_request")
        raw = sys.stdin.buffer.read((16 << 10) + 1)
        require(len(raw) <= 16 << 10, "invalid_request")
        request = json.loads(raw, object_pairs_hook=unique_fields)
        if request.get("environment") in ARCHIVES:
            environment = request["environment"]
        report = handle(load_config(CONFIG_PATH), request)
        print(json.dumps({"version": 1, "environment": environment, "ok": True, **report}))
    except Refusal as refusal:
        print(json.dumps({"version": 1, "environment": environment, "ok": False, "code": str(refusal)}))
        sys.exit(1)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        print(json.dumps({"version": 1, "environment": environment, "ok": False, "code": "rehearsal_failed"}))
        sys.exit(1)


if __name__ == "__main__":
    os.umask(0o077)
    main()
