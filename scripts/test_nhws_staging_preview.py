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


def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, str(EXAMPLE / file))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def load_relay(panel):
    module = load("preview_relay", "preview-relay")
    module.PANEL = Path(panel)
    module.KEYS = Path(panel, "upstream")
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
        return self.raw_request(json.dumps(data).encode())

    def raw_request(self, raw):
        with mock.patch.object(sys, "stdin", Stdin(raw)):
            return self.relay.request_from_panel()

    def refused(self, code, **fields):
        with self.assertRaises(self.relay.Refusal) as caught:
            self.request(**fields)
        self.assertEqual(str(caught.exception), code)

    def raw_refused(self, raw):
        with self.assertRaises(self.relay.Refusal) as caught:
            self.raw_request(raw)
        self.assertEqual(str(caught.exception), "invalid_request", raw[:80])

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

    def test_refuses_ambiguous_or_malformed_json(self):
        head = b'{"version":2,"environment":"staging","actor":"admin","action":"find-tenants","query":'
        self.raw_refused(head + b'"Demo","query":"Other"}')
        self.raw_refused(b"\xef\xbb\xbf" + head + b'"Demo"}')
        self.raw_refused(json.dumps({"version": 2, "environment": "staging", "actor": "admin",
                                     "action": "find-tenants", "query": "Demo"}).encode("utf-16"))
        self.raw_refused(head + b'"Dem\xff"}')
        self.raw_refused(head + b'NaN}')
        self.raw_refused(head + b'"Demo\\ud800"}')
        self.raw_refused(b"[" * 30000 + b"]" * 30000)
        self.raw_refused(head + b"9" * 5000 + b"}")
        self.raw_refused(head + b'"' + b"x" * 65536 + b'"}')
        self.raw_refused(b"")

    def test_checks_read_plan_and_selection_shapes(self):
        for preview, cursor in (("A" * 32, None), ("a" * 31, None), ("a" * 32, "x" * 63), ("a" * 32, "+" * 64), (7, None)):
            self.refused("invalid_request", action="read-plan", previewId=preview, cursor=cursor)
        self.request(action="read-plan", previewId="a" * 32, cursor="A-_" * 21 + "z")
        item = {"family": "invoices", "id": "9"}
        base = {"action": "preview", "tenantId": "7", "snapshotId": SNAPSHOT, "mode": "selective"}
        self.request(**base, selection=[{"family": "orders", "id": str(n)} for n in range(1, 101)])
        for selection in ([], [item, item], [{"family": "orders", "id": str(n)} for n in range(1, 102)],
                          [{"family": "users", "id": "1"}], [{"family": "orders", "id": "01"}],
                          [{"family": "orders", "id": 1}], [{**item, "extra": 1}]):
            self.refused("invalid_request", **base, selection=selection)
        self.refused("invalid_request", **{**base, "mode": "rollback"}, selection=[item])
        self.refused("invalid_request", **{**base, "tenantId": "0"}, selection=[item])
        self.refused("invalid_request", **{**base, "tenantId": str(2**63)}, selection=[item])

    def test_forwards_the_canonical_request(self):
        raw = b'{ "version":2, "environment":"staging", "actor":"admin",\n "action":"find-tenants", "query":"D\\u00e9mo" }'
        _, request = self.raw_request(raw)
        self.assertEqual(request, '{"version":2,"environment":"staging","actor":"admin","action":"find-tenants","query":"Démo"}'.encode())

    def run_main(self, request, reply, events=None):
        calls = [] if events is None else events
        out = Stdout()

        @contextlib.contextmanager
        def lease():
            calls.append("lease")
            try:
                yield
            finally:
                calls.append(("release", out.buffer.getvalue()))

        def bridge(args, **kwargs):
            calls.append(args[-1])
            self.forwarded = kwargs["input"]
            return subprocess.CompletedProcess(args, 0, json.dumps(reply).encode(), b"")

        raw = json.dumps({"version": 2, "environment": "staging", "actor": "admin", **request}).encode()
        with mock.patch.object(sys, "stdin", Stdin(raw)), mock.patch.object(sys, "stdout", out), \
                mock.patch.object(self.relay, "candidate", lease), mock.patch.object(self.relay.subprocess, "run", bridge):
            status = self.relay.main()
        return status, [c for c in calls if not isinstance(c, tuple)], out.buffer.getvalue()

    def test_search_reaches_the_bridge_without_a_candidate_lease(self):
        reply = {"version": 2, "environment": "staging", "ok": True, "truncated": False,
                 "tenants": [{"tenantId": "7", "name": "Demo", "slug": "demo", "email": None, "phone": "***456"}]}
        status, calls, out = self.run_main({"action": "find-tenants", "query": "Demo"}, reply)
        self.assertEqual((status, calls), (0, ["nhws-dzdistro-tenant-recovery"]))
        self.assertEqual(json.loads(out), reply)

    def test_only_preview_takes_the_candidate_lease(self):
        reply = {"version": 2, "environment": "staging", "ok": False, "code": "dependency_uncovered"}
        events = []
        status, calls, out = self.run_main({"action": "preview", "tenantId": "7", "snapshotId": SNAPSHOT,
                                            "selection": [], "mode": "rollback"}, reply, events)
        self.assertEqual((status, calls), (1, ["lease", "nhws-dzdistro-tenant-recovery"]))
        # The reply is written before the lease is released.
        self.assertEqual(events[-1], ("release", out))
        self.assertEqual(json.loads(out), reply)

    def test_a_preview_of_another_snapshot_never_takes_the_lease(self):
        lease = mock.Mock(side_effect=AssertionError("lease"))
        with mock.patch.object(self.relay, "candidate", lease):
            with mock.patch.object(sys, "stdin", Stdin(json.dumps({
                    "version": 2, "environment": "staging", "actor": "admin", "action": "preview", "tenantId": "7",
                    "snapshotId": "c" * 64, "selection": [], "mode": "rollback"}).encode())):
                with self.assertRaises(self.relay.Refusal) as caught:
                    self.relay.main()
        self.assertEqual(str(caught.exception), "snapshot_unavailable")
        lease.assert_not_called()

    def lease_answer(self, answer):
        proc = mock.Mock()
        proc.stdout.readline.return_value = answer
        proc.wait.return_value = 0
        with mock.patch.object(self.relay.subprocess, "Popen", return_value=proc), \
                mock.patch.object(self.relay.select, "select", return_value=([proc.stdout], [], [])):
            try:
                with self.relay.candidate():
                    pass
                code = None
            except self.relay.Refusal as error:
                code = str(error)
        proc.stdin.write.assert_called_once_with(b"nhws-staging-preview-v1\n")
        proc.stdin.close.assert_called_once()
        return code

    def test_lease_answers_map_to_codes_and_always_release(self):
        self.assertIsNone(self.lease_answer(b"READY\n"))
        self.assertEqual(self.lease_answer(b"BUSY\n"), "rehearsal_busy")
        self.assertEqual(self.lease_answer(b"UNHEALTHY\n"), "rehearsal_failed")
        self.assertEqual(self.lease_answer(b"REFUSED\n"), "bridge_unavailable")
        self.assertEqual(self.lease_answer(b""), "bridge_unavailable")

    def test_bridge_timeout_and_bad_replies_are_bridge_unavailable(self):
        def slow(args, **kwargs):
            raise subprocess.TimeoutExpired(args, kwargs["timeout"])
        data = {"action": "capabilities"}
        for run in (slow, lambda args, **_: subprocess.CompletedProcess(args, 255, b"", b"Connection refused"),
                    lambda args, **_: subprocess.CompletedProcess(args, 0, b'{"ok":true}', b""),
                    lambda args, **_: subprocess.CompletedProcess(args, 0, b"x" * 70000, b"")):
            with mock.patch.object(self.relay.subprocess, "run", run), mock.patch.object(self.relay.syslog, "syslog"):
                with self.assertRaises(self.relay.Refusal) as caught:
                    self.relay.reply_from_bridge(data, b"{}")
            self.assertEqual(str(caught.exception), "bridge_unavailable")
        with mock.patch.object(self.relay, "remaining", return_value=3):
            with self.assertRaises(self.relay.Refusal):
                self.relay.reply_from_bridge(data, b"{}")

    def test_capabilities_must_keep_writes_and_originals_off(self):
        base = {"version": 2, "environment": "staging", "ok": True, "previewEnabled": True,
                "originalEnabled": False, "applyEnabled": False, "reverseEnabled": False, "tenantSearchEnabled": True}
        self.assertEqual(self.run_main({"action": "capabilities"}, base)[0], 0)
        for key in ("originalEnabled", "applyEnabled", "reverseEnabled"):
            with self.assertRaises(self.relay.Refusal):
                self.run_main({"action": "capabilities"}, {**base, key: True})


class Host:
    """The recovery host as the lease sees it."""

    def __init__(self, test, start=None, health=(True,), builds=(), initial="inactive"):
        self.calls = []
        self.state = initial
        self.start = start
        self.health = list(health)
        self.builds = list(builds)
        lease = test.lease
        lock = tempfile.NamedTemporaryFile(delete=False)
        lock.close()
        test.addCleanup(os.unlink, lock.name)
        for patch in (mock.patch.object(lease, "LOCK", lock.name), mock.patch.object(lease, "system", self.system),
                      mock.patch.object(lease, "describe", self.describe), mock.patch.object(lease, "building", self.building),
                      mock.patch.object(lease, "healthy", self.healthy), mock.patch.object(lease, "read_header", return_value=True),
                      mock.patch.object(lease.os, "geteuid", return_value=0), mock.patch.object(lease.sys, "argv", ["lease"]),
                      mock.patch.object(lease.os.path, "ismount", return_value=True),
                      mock.patch.object(lease.select, "select", return_value=([0], [], [])),
                      mock.patch.object(lease.os, "read", return_value=b""), mock.patch.object(lease.time, "sleep"),
                      mock.patch.object(lease.signal, "pthread_sigmask"), mock.patch.object(lease, "ending", False)):
            patch.start()
            test.addCleanup(patch.stop)

    def system(self, args, timeout=30):
        self.calls.append(args[0])
        if args[0] == "start":
            if self.start:
                raise self.start
            self.state = "active"
        if args[0] == "stop":
            self.state = "inactive"

    def describe(self):
        return {"ActiveState": self.state, "InvocationID": "f" * 32}

    def building(self):
        return self.builds.pop(0) if self.builds else False

    def healthy(self):
        return self.health.pop(0) if self.health else False


class LeaseTest(unittest.TestCase):
    def setUp(self):
        self.lease = load("staging_preview_lease", "staging-preview-lease")

    def run_lease(self, host):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            try:
                status = self.lease.lease()
            except Exception as error:  # the caller turns these into REFUSED
                status = type(error).__name__
        return status, out.getvalue().split()

    def test_ready_then_released_on_eof(self):
        host = Host(self)
        self.assertEqual(self.run_lease(host), (0, ["READY"]))
        self.assertEqual(host.calls, ["start", "stop", "reset-failed"])

    def test_a_refused_start_is_busy_and_still_cleaned_up(self):
        host = Host(self, start=subprocess.CalledProcessError(1, "systemctl"))
        self.assertEqual(self.run_lease(host), (1, ["BUSY"]))
        self.assertEqual(host.calls, ["start", "stop", "reset-failed"])

    def test_a_start_timeout_or_signal_still_stops_the_candidate(self):
        for error in (subprocess.TimeoutExpired("systemctl", 25), self.lease.EndSession()):
            host = Host(self, start=error)
            status, _ = self.run_lease(host)
            self.assertIn(status, ("TimeoutExpired", "EndSession"))
            self.assertEqual(host.calls, ["start", "stop", "reset-failed"])

    def test_a_signal_as_cleanup_begins_still_stops_the_candidate(self):
        host = Host(self)
        first = [True]

        def interrupted(*_):
            if first.pop() if first else False:
                self.lease.end_session()
        with mock.patch.object(self.lease.signal, "pthread_sigmask", side_effect=interrupted):
            status, _ = self.run_lease(host)
        self.assertEqual(status, "EndSession")
        self.assertEqual(host.calls, ["start", "stop", "reset-failed"])
        # A second signal during cleanup does not interrupt it.
        self.assertIsNone(self.lease.end_session())

    def test_an_unhealthy_candidate_is_not_reported_busy(self):
        host = Host(self, health=())
        with mock.patch.object(self.lease, "HEALTH_SECONDS", 0):
            self.assertEqual(self.run_lease(host), (1, ["UNHEALTHY"]))
        self.assertEqual(host.calls, ["start", "stop", "reset-failed"])

    def test_a_build_while_waiting_for_health_ends_the_lease(self):
        host = Host(self, health=(False,), builds=(False, True))
        self.assertEqual(self.run_lease(host), (1, ["BUSY"]))
        self.assertEqual(host.calls, ["start", "stop", "reset-failed"])

    def test_an_active_candidate_or_a_build_refuses_before_starting(self):
        for kwargs in ({"initial": "active"}, {"builds": (True,)}):
            host = Host(self, **kwargs)
            self.assertEqual(self.run_lease(host), (1, ["BUSY"]))
            self.assertEqual(host.calls, [])

    def test_health_needs_postgresql_17_and_the_cluster_identity(self):
        cluster = tempfile.NamedTemporaryFile("w", delete=False)
        cluster.write("7400000000000000001\n")
        cluster.close()
        self.addCleanup(os.unlink, cluster.name)
        with mock.patch.object(self.lease, "CLUSTER", Path(cluster.name)):
            for answer, expected in ((b"170010|7400000000000000001\n", True), (b"170012|7400000000000000001\n", True),
                                     (b"180001|7400000000000000001\n", False), (b"170010|7400000000000000002\n", False)):
                with mock.patch.object(self.lease, "call", return_value=answer):
                    self.assertIs(self.lease.healthy(), expected, answer)


class FilesTest(unittest.TestCase):
    PRIVATE = re.compile(r"\b(100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d+\.\d+|10\.\d+\.\d+\.\d+"
                         r"|172\.(1[6-9]|2[0-9]|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)\b|fd7a:115c:a1e0:", re.I)

    def test_no_private_address_or_service_path_is_committed(self):
        for path in EXAMPLE.iterdir():
            text = path.read_text()
            self.assertIsNone(self.PRIVATE.search(text), path)
            self.assertNotIn("/data/coolify/services/", text, path)
        self.assertIsNotNone(self.PRIVATE.search("172.20.0.1"))
        self.assertIsNotNone(self.PRIVATE.search("fd7a:115c:a1e0::1"))

    def test_relay_keys_are_outside_the_panel_mount(self):
        relay = (EXAMPLE / "preview-relay").read_text()
        self.assertIn('KEYS = Path("/etc/nhweb-backup-staging-preview-relay/upstream")', relay)
        self.assertIn('"-i",str(KEYS/key)', relay)
        self.assertNotIn("PANEL/key", relay)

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
        self.assertIn("LEASE_SECONDS = 150", lease)
        for file in ("staging-preview-lease", "preview-relay"):
            # Linux passes everything after the interpreter as one argument.
            first = (EXAMPLE / file).read_text().splitlines()[0]
            self.assertRegex(first, r"^#!/usr/bin/python3( -[A-Za-z]+)?$")
        for name in ("Runner.Worker", "buildkitd", "buildctl", "docker-buildx"):
            self.assertIn(f'"{name}"', lease)

    def test_relay_sshd_forces_the_relay(self):
        sshd = (EXAMPLE / "sshd_config").read_text()
        self.assertIn("ForceCommand /usr/bin/timeout -k 6s 100s /etc/nhweb-backup-staging-preview-relay/preview-relay", sshd)
        self.assertIn("ListenAddress PANEL_NETWORK_GATEWAY", sshd)
        self.assertIn("DisableForwarding yes", sshd)
        self.assertIn("ClientAliveInterval 10", sshd)
        keys = (EXAMPLE / "authorized_keys.example").read_text()
        # ForceCommand wins over command=, but the two must not disagree.
        self.assertIn('command="/usr/bin/timeout -k 6s 100s /etc/nhweb-backup-staging-preview-relay/preview-relay"', keys)


if __name__ == "__main__":
    unittest.main()
