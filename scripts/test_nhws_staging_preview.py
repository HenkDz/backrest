#!/usr/bin/env python3
"""Checks the staging preview relay and the candidate lease in examples/nhweb/staging-preview."""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

EXAMPLE = Path(__file__).resolve().parent.parent / "examples" / "nhweb" / "staging-preview"
SNAPSHOT = "1aaafc641386d8181d17dbf3d06b9030bfa515855c0743c86427e216a7ef2308"


def load_relay(panel):
    loader = importlib.machinery.SourceFileLoader("preview_relay", str(EXAMPLE / "preview-relay"))
    spec = importlib.util.spec_from_loader("preview_relay", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    module.PANEL = Path(panel)
    return module


class Stdin:
    def __init__(self, data):
        self.buffer = io.BytesIO(data)


class Stdout:
    def __init__(self):
        self.buffer = io.BytesIO()


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.panel = tempfile.TemporaryDirectory()
        Path(self.panel.name, "config.json").write_text(json.dumps({"operators": ["admin"]}))
        self.relay = load_relay(self.panel.name)
        self.env = mock.patch.dict(os.environ, {"SSH_ORIGINAL_COMMAND": "nhws-dzdistro-tenant-recovery"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.panel.cleanup()

    def request(self, **fields):
        data = {"version": 2, "environment": "staging", "actor": "admin", **fields}
        raw = json.dumps(data).encode()
        with mock.patch.object(sys, "stdin", Stdin(raw)):
            return self.relay.request_from_panel()

    def refused(self, code, **fields):
        with self.assertRaises(self.relay.Refusal) as caught:
            self.request(**fields)
        self.assertEqual(str(caught.exception), code)

    def test_accepts_only_the_staging_preview_actions(self):
        self.request(action="capabilities")
        self.request(action="read-plan", previewId="a" * 32, cursor=None)
        self.request(action="find-tenants", query="Demo")
        self.request(action="find-tenants", query="owner@example.test")
        self.request(action="preview", tenantId="7", snapshotId=SNAPSHOT, selection=[], mode="rollback")
        self.request(action="preview", tenantId="7", snapshotId=SNAPSHOT, mode="selective",
                     selection=[{"family": "invoices", "id": "9"}])
        for action in ("apply", "reverse", "read-original", "status", "snapshots", "preview-reverse"):
            self.refused("disabled", action=action)

    def test_refuses_other_callers_and_shapes(self):
        self.refused("forbidden", action="capabilities", actor="someone-else")
        self.refused("forbidden", action="capabilities", environment="production")
        self.refused("invalid_request", action="capabilities", query="Demo")
        self.refused("invalid_request", action="find-tenants")
        self.refused("invalid_request", action="find-tenants", query="Demo", tenantId="7")
        for query in ("ab", "  ab  ", "x" * 65, "é" * 65, 12345, None, ["Demo"]):
            self.refused("invalid_request", action="find-tenants", query=query)
        self.refused("snapshot_unavailable", action="preview", tenantId="7", snapshotId="b" * 64,
                     selection=[], mode="rollback")
        with mock.patch.dict(os.environ, {"SSH_ORIGINAL_COMMAND": "id"}):
            self.refused("forbidden", action="capabilities")

    def run_main(self, request, reply):
        calls = []

        @contextlib.contextmanager
        def lease():
            calls.append("lease")
            yield

        def bridge(args, **_):
            calls.append(args[-1])
            return subprocess.CompletedProcess(args, 0, json.dumps(reply).encode(), b"")

        out = Stdout()
        raw = json.dumps({"version": 2, "environment": "staging", "actor": "admin", **request}).encode()
        with mock.patch.object(sys, "stdin", Stdin(raw)), mock.patch.object(sys, "stdout", out), \
                mock.patch.object(self.relay, "candidate", lease), mock.patch.object(self.relay.subprocess, "run", bridge):
            status = self.relay.main()
        return status, calls, out.buffer.getvalue()

    def test_search_reaches_the_bridge_without_a_candidate_lease(self):
        reply = {"version": 2, "environment": "staging", "ok": True, "truncated": False,
                 "tenants": [{"tenantId": "7", "name": "Demo", "slug": "demo", "email": None, "phone": "***456"}]}
        status, calls, out = self.run_main({"action": "find-tenants", "query": "Demo"}, reply)
        self.assertEqual((status, calls), (0, ["nhws-dzdistro-tenant-recovery"]))
        self.assertEqual(json.loads(out), reply)

    def test_only_preview_takes_the_candidate_lease(self):
        reply = {"version": 2, "environment": "staging", "ok": False, "code": "dependency_uncovered"}
        status, calls, _ = self.run_main({"action": "preview", "tenantId": "7", "snapshotId": SNAPSHOT,
                                          "selection": [], "mode": "rollback"}, reply)
        self.assertEqual((status, calls), (1, ["lease", "nhws-dzdistro-tenant-recovery"]))

    def test_capabilities_must_keep_writes_and_originals_off(self):
        base = {"version": 2, "environment": "staging", "ok": True, "previewEnabled": True,
                "originalEnabled": False, "applyEnabled": False, "reverseEnabled": False, "tenantSearchEnabled": True}
        self.assertEqual(self.run_main({"action": "capabilities"}, base)[0], 0)
        for key in ("originalEnabled", "applyEnabled", "reverseEnabled"):
            with self.assertRaises(self.relay.Refusal):
                self.run_main({"action": "capabilities"}, {**base, key: True})


class FilesTest(unittest.TestCase):
    def test_no_private_address_or_service_path_is_committed(self):
        for path in EXAMPLE.iterdir():
            text = path.read_text()
            self.assertIsNone(re.search(r"\b(100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d+\.\d+|10\.\d+\.\d+\.\d+)\b", text), path)
            self.assertNotIn("/data/coolify/services/", text, path)

    def test_build_host_dispatch_and_sudo_are_exact(self):
        dispatch = (EXAMPLE / "ssh-recovery").read_text()
        self.assertIn("nhws-postgres-recovery) exec /usr/bin/sudo -n -- /usr/local/libexec/nhweb-backups/run-recovery ;;", dispatch)
        self.assertIn("nhws-staging-preview-session) exec /usr/bin/sudo -n -- "
                      "/usr/local/libexec/nhweb-backups/staging-preview-lease ;;", dispatch)
        self.assertIn("*) exit 1 ;;", dispatch)
        self.assertEqual((EXAMPLE / "nhweb-staging-preview.sudoers").read_text(),
                         'nhweb-recovery ALL=(root) NOPASSWD: /usr/local/libexec/nhweb-backups/staging-preview-lease ""\n')

    def test_lease_is_bounded(self):
        lease = (EXAMPLE / "staging-preview-lease").read_text()
        compile(lease, "staging-preview-lease", "exec")
        self.assertIn('REQUEST = b"nhws-staging-preview-v1\\n"', lease)
        self.assertIn("deadline = time.monotonic() + 650", lease)
        for name in ("Runner.Worker", "buildkitd", "buildctl", "docker-buildx"):
            self.assertIn(f'"{name}"', lease)

    def test_relay_sshd_forces_the_relay(self):
        sshd = (EXAMPLE / "sshd_config").read_text()
        self.assertIn("ForceCommand /usr/bin/timeout -k 6s 100s /etc/nhweb-backup-staging-preview-relay/preview-relay", sshd)
        self.assertIn("ListenAddress PANEL_NETWORK_GATEWAY", sshd)
        self.assertIn("DisableForwarding yes", sshd)


if __name__ == "__main__":
    unittest.main()
