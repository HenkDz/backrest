"""Run inside the network-isolated recovery fixture with local Docker access."""

import datetime as dt
import json
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

import nhws_backup_status as status
import nhws_postgres_recovery as recovery


class BackupStatus(unittest.TestCase):
    def test_status_is_independent_and_exact(self):
        captured = "2026-12-10T02:45:00+00:00"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            instance = root / "dzdistro-prod-backup"
            instance.mkdir()
            (instance / "status.json").write_text(
                json.dumps({"last_success": captured, "snapshot_id": "a" * 64, "private": "ignored"}))
            (root / "prod-accepted").write_text(
                json.dumps({"restore_snapshot": "b" * 64, "accepted_at": captured}))
            (root / "staging-accepted").write_text("{}")
            timer = {"dzdistro-prod-backup.timer": {
                "ActiveState": "active", "NextElapseUSecRealtime": "Fri 2026-12-11 02:45:00 UTC"}}
            with mock.patch.multiple(status, STATE=root, CONFIG=root), mock.patch.object(
                    status, "systemd_state", return_value=timer):
                result = status.status()["environments"]
            self.assertEqual(result["staging"], {"unavailable": True})
            self.assertEqual(result["production"], {
                "latest": {"time": captured, "snapshot": "a" * 64},
                "next": {"time": "2026-12-11T02:45:00+00:00", "kind": "daily"},
                "restore": {"state": "verified", "time": captured, "snapshot": "b" * 64},
            })


class IndependentPostgres(unittest.TestCase):
    def exercise(self, root, environment, image):
        image_id = recovery.docker(
            ["image", "inspect", "--format", "{{.Id}}", image], stdout=subprocess.PIPE, check=True
        ).stdout.decode().strip()
        archive_name = recovery.ARCHIVES[environment]
        password = root / "fixture-password"
        password.write_text("disposable synthetic restic password")
        password.chmod(0o600)
        repo_path = root / "repo"
        restic = ["restic", "-r", str(repo_path), "--password-file", str(password)]
        subprocess.run(restic + ["init"], capture_output=True, check=True)
        config = json.loads(subprocess.check_output(restic + ["cat", "config"]))
        host = "fixture-" + environment
        tag = "fixture-postgres"

        source_name = "nhws-postgres-source-fixture-" + uuid.uuid4().hex
        archive = root / "seed.dump"
        try:
            recovery.docker(["run", "-d", "--rm", "--pull=never", "--name", source_name, "--network", "none",
                             "--log-driver", "none", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", image_id],
                            stdout=subprocess.DEVNULL, check=True)
            for _ in range(60):
                if recovery.docker(["exec", source_name, "pg_isready", "-q", "-h", "127.0.0.1"],
                                   stdout=subprocess.DEVNULL).returncode == 0:
                    break
                recovery.time.sleep(1)
            tables = "".join(f"CREATE TABLE public.{name} (id bigint PRIMARY KEY); "
                             f"INSERT INTO public.{name} VALUES (1), (2); " for name in recovery.TABLES)
            recovery.docker(["exec", source_name, "psql", "-X", "-U", "postgres", "-v", "ON_ERROR_STOP=1",
                             "-c", tables], stdout=subprocess.DEVNULL, check=True)
            with archive.open("wb") as destination:
                recovery.docker(["exec", source_name, "pg_dump", "-Fc", "-U", "postgres", "postgres"],
                                stdout=destination, check=True)
        finally:
            recovery.docker(["rm", "-f", "-v", source_name], stdout=subprocess.DEVNULL)

        for used_tag in (tag, "wrong-tag"):
            with archive.open("rb") as source:
                subprocess.run(restic + ["backup", "--stdin", "--stdin-filename", archive_name.lstrip("/"),
                                         "--host", host, "--tag", used_tag],
                               stdin=source, capture_output=True, check=True)
        archive.unlink()
        # The recovery worker receives no source database, dump or network access.
        settings = {"version": 1, "stateDir": str(root), "repositories": {environment: {
            "repository": str(repo_path), "repositoryId": config["id"], "passwordFile": str(password),
            "host": host, "tag": tag, "postgresImage": image_id,
        }}}
        cfg_path = root / "worker.json"
        cfg_path.write_text(json.dumps(settings))
        cfg_path.chmod(0o600)
        cfg = recovery.load_config(cfg_path)
        request = {"version": 1, "environment": environment, "actor": "fixture-operator"}
        snapshots = recovery.handle(cfg, {**request, "action": "snapshots"})["snapshots"]
        self.assertEqual(len(snapshots), 1)
        snapshot_id = snapshots[0]["id"]
        expected = {table: "2" for table in recovery.TABLES}
        def fixture_docker(args, *, timeout=15, **kwargs):
            # All rows and credentials in this test are synthetic.
            try:
                return subprocess.run(recovery.DOCKER + args, stderr=subprocess.PIPE, timeout=timeout, **kwargs)
            except subprocess.CalledProcessError as failure:
                self.fail(failure.stderr.decode(errors="replace"))

        with mock.patch.object(recovery, "docker", fixture_docker):
            report = recovery.handle(cfg, {**request, "action": "rehearse", "snapshotId": snapshot_id})["rehearsal"]
        self.assertEqual(report["snapshotId"], snapshot_id)
        self.assertEqual(report["rowCounts"], expected)
        self.assertIsNotNone(dt.datetime.fromisoformat(report["verifiedAt"]).tzinfo)
        with self.assertRaisesRegex(recovery.Refusal, "invalid_request"):
            recovery.handle(cfg, {**request, "action": "apply", "snapshotId": snapshot_id})
        wrong_id = json.loads(subprocess.check_output(restic + ["snapshots", "--json", "--tag", "wrong-tag"]))[0]["id"]
        repository = recovery.Repository(cfg["repositories"][environment], environment, root)
        with self.assertRaisesRegex(recovery.Refusal, "snapshot_unavailable"):
            recovery.rehearsal(repository, wrong_id)
        repository.config["repositoryId"] = "0" * 64
        with self.assertRaisesRegex(recovery.Refusal, "repository_mismatch"):
            repository.snapshots()

    def test_rehearsal_uses_only_encrypted_repository_after_source_is_gone(self):
        for environment, image in (("staging", "postgres:17-alpine"), ("production", "postgres:18-alpine")):
            with self.subTest(environment=environment), tempfile.TemporaryDirectory() as temporary:
                self.exercise(Path(temporary), environment, image)


if __name__ == "__main__":
    unittest.main()
