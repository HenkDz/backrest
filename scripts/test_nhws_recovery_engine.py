"""The private recovery engine must leave the shared engine's docker0 alone.

The static tests run anywhere. Set NHWS_ENGINE_INTEGRATION=1 on a host with
Docker to also start two real engines inside a privileged docker:dind container.
"""

import json
import os
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXAMPLE = ROOT / "examples" / "nhweb" / "recovery-engine"
HELPER = ROOT / "scripts" / "nhws_recovery_engine_bridge.sh"
DIND = os.environ.get("NHWS_ENGINE_DIND_IMAGE", "docker:29.10.1-dind")

INSIDE = r"""
set -eu
apk add -q --no-cache iproute2
install -m 755 /fixture/bridge /usr/local/bin/recovery-engine-bridge
export NHWS_IP=/sbin/ip
mkdir -p /run/nhweb-recovery-engine /etc/nhweb-backups
dockerd >/var/log/shared.log 2>&1 &
ready() { for _ in $(seq 1 60); do docker -H "$1" info >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }
ready unix:///var/run/docker.sock
ip link show docker0 >/dev/null
private=unix:///run/nhweb-recovery-engine/docker.sock
engine() {
    # dind has no systemd slice, so drop the cgroup parent and keep the rest.
    python3 - "$1" <<'PY'
import json, sys
config = json.load(open("/fixture/daemon.json"))
config.pop("cgroup-parent")
config["bridge"] = sys.argv[1]
json.dump(config, open("/etc/nhweb-backups/isolated-docker.json", "w"))
PY
    dockerd --config-file=/etc/nhweb-backups/isolated-docker.json >/var/log/private.log 2>&1 &
    pid=$!
    ready "$private"
}
stop() { kill "$pid"; wait "$pid" 2>/dev/null || true; }

# The old setting removes docker0, and the start check reports it.
recovery-engine-bridge up
engine none
if ip link show docker0 >/dev/null 2>&1; then echo "UNEXPECTED: bridge none kept docker0"; exit 1; fi
if recovery-engine-bridge check 2>/dev/null; then echo "UNEXPECTED: check accepted a removed docker0"; exit 1; fi
stop
recovery-engine-bridge down
echo "old-setting-removes-docker0"

ip link add docker0 type bridge
ip addr add 172.17.0.1/16 dev docker0
ip link set docker0 up

# The dedicated bridge keeps docker0 across two start and stop cycles on the same data root.
for cycle in 1 2; do
    recovery-engine-bridge up
    engine nhwebrec0
    ip link show docker0 >/dev/null
    recovery-engine-bridge check
    test "$(docker -H "$private" network inspect bridge -f '{{index .Options "com.docker.network.bridge.name"}}')" = nhwebrec0
    stop
    recovery-engine-bridge down
    ip link show docker0 >/dev/null
    if ip link show nhwebrec0 >/dev/null 2>&1; then echo "UNEXPECTED: private bridge left behind"; exit 1; fi
done
docker info >/dev/null
echo "dedicated-bridge-keeps-docker0"
"""


class EngineExample(unittest.TestCase):
    def setUp(self):
        self.config = json.loads((EXAMPLE / "daemon.example.json").read_text())
        self.unit = (EXAMPLE / "nhweb-recovery-engine.service").read_text()
        self.helper = HELPER.read_text()

    def test_engine_never_disables_the_default_bridge(self):
        # dockerd deletes the host's docker0 when its own bridge is "none".
        bridge = self.config["bridge"]
        self.assertNotIn(bridge, ("none", "", "docker0"))
        self.assertRegex(bridge, r"^[a-z][a-z0-9]{0,14}$")
        self.assertIn(f"bridge={bridge}\n", self.helper)

    def test_engine_does_not_touch_host_firewall_or_forwarding(self):
        for key in ("iptables", "ip6tables", "ip-forward", "ip-masq"):
            self.assertIs(self.config[key], False, key)
        self.assertEqual(self.config["hosts"], ["unix:///run/nhweb-recovery-engine/docker.sock"])
        self.assertNotEqual(self.config["data-root"], "/var/lib/docker")

    def test_unit_brings_the_bridge_up_before_the_engine_and_checks_after(self):
        lines = [line for line in self.unit.splitlines() if line.startswith("Exec")]
        helper = "/usr/local/libexec/nhweb-backups/recovery-engine-bridge"
        self.assertEqual(lines[0], f"ExecStartPre={helper} up")
        self.assertTrue(lines[1].startswith("ExecStart=/usr/bin/dockerd --config-file="))
        self.assertEqual(lines[2], f"ExecStartPost={helper} check")
        self.assertEqual(lines[3], f"ExecStopPost={helper} down")
        self.assertNotIn("--bridge", self.unit)

    def test_helper_only_removes_its_own_bridge(self):
        deletes = re.findall(r"link delete ([^\s;]+)", self.helper)
        self.assertEqual(deletes, ['"$bridge"'])
        self.assertNotRegex(self.helper, r"link (add|delete|set) \"?\$shared")


@unittest.skipUnless(os.environ.get("NHWS_ENGINE_INTEGRATION") == "1", "needs privileged Docker")
class TwoEngines(unittest.TestCase):
    def test_private_engine_start_keeps_docker0(self):
        result = subprocess.run(
            ["docker", "run", "--rm", "-i", "--privileged", "--entrypoint", "sh",
             "--mount", f"type=bind,src={HELPER},dst=/fixture/bridge,readonly",
             "--mount", f"type=bind,src={EXAMPLE / 'daemon.example.json'},dst=/fixture/daemon.json,readonly",
             "--mount", "type=volume,dst=/var/lib/nhweb-recovery",
             DIND, "-c", "apk add -q --no-cache python3 && sh -s", ],
            input=INSIDE.encode(), capture_output=True, timeout=420,
        )
        output = result.stdout.decode(errors="replace")
        self.assertEqual(result.returncode, 0, output[-2000:] + result.stderr.decode(errors="replace")[-2000:])
        self.assertIn("old-setting-removes-docker0", output)
        self.assertIn("dedicated-bridge-keeps-docker0", output)


if __name__ == "__main__":
    unittest.main()
