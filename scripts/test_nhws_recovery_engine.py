"""The private recovery engine must leave the shared engine and its network alone.

The static and installer tests run anywhere. Set NHWS_ENGINE_INTEGRATION=1 on a
host with Docker to also start two real engines inside a privileged docker:dind
container. That part needs network access for apk and should run with the
recovery host's Docker version: set NHWS_ENGINE_DIND_IMAGE to override the image.
"""

import contextlib
import importlib.util
import io
import ipaddress
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXAMPLE = ROOT / "examples" / "nhweb" / "recovery-engine"
HELPER = ROOT / "scripts" / "nhws_recovery_engine_bridge.sh"
DIND = os.environ.get(
    "NHWS_ENGINE_DIND_IMAGE",
    "docker:29.10.1-dind@sha256:637dfe00c0d4978768f4037864ecf8cb35f7a7ca6125f588fda21846f324141f",
)
TAILNET = re.compile(r"\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b")

spec = importlib.util.spec_from_file_location("install", ROOT / "scripts" / "nhws_recovery_engine_install.py")
install = importlib.util.module_from_spec(spec)
spec.loader.exec_module(install)

INSIDE = r"""
set -eu
apk add -q --no-cache iproute2 nftables
install -m 755 /fixture/bridge /usr/local/bin/recovery-engine-bridge
export NHWS_IP=/sbin/ip NHWS_NFT=/usr/sbin/nft
mkdir -p /run/nhweb-recovery-engine /etc/nhweb-backups
dockerd >/var/log/shared.log 2>&1 &
ready() { for _ in $(seq 1 60); do docker -H "$1" info >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }
ready unix:///var/run/docker.sock
ip link show docker0 >/dev/null
shared_address=$(ip -4 -o addr show dev docker0 | awk '{print $4}')
test -n "$shared_address"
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
# Every firewall rule and the forwarding switch, without packet counters and without the helper's own table.
rules() {
    iptables-save | grep -v '^#' | sed 's/\[[0-9]*:[0-9]*\]//'
    ip6tables-save | grep -v '^#' | sed 's/\[[0-9]*:[0-9]*\]//'
    nft list tables | while read -r _ family name; do
        [ "$name" = nhweb_recovery_engine ] || nft list table "$family" "$name"
    done | sed 's/packets [0-9]* bytes [0-9]*//'
    sysctl -n net.ipv4.ip_forward
}
own_table() { nft list table inet nhweb_recovery_engine >/dev/null 2>&1; }
ping1() { busybox ping -c 1 -W 1 "$1" >/dev/null 2>&1; }
blocked() { if "$@"; then echo "UNEXPECTED: reachable: $*"; exit 1; fi; }
# A tiny image from this container's own busybox, so that nothing is pulled.
mkdir -p /probe/bin /probe/lib
cp /bin/busybox /probe/bin/busybox
cp /lib/ld-musl-*.so.1 /probe/lib/
image() { tar -C /probe -c . | docker -H "$1" import - probe >/dev/null; }

# The old setting removes docker0. The start check fails, and puts docker0 back as it was.
recovery-engine-bridge up
engine none
if ip link show docker0 >/dev/null 2>&1; then echo "UNEXPECTED: bridge none kept docker0"; exit 1; fi
if recovery-engine-bridge check 2>/dev/null; then echo "UNEXPECTED: check accepted a removed docker0"; exit 1; fi
test "$(ip -4 -o addr show dev docker0 | awk '{print $4}')" = "$shared_address"
ip link show docker0 | grep -q ',UP'
stop
recovery-engine-bridge down
echo "old-setting-removes-docker0-and-check-restores-it"

# Without its record of the shared bridge the check refuses.
recovery-engine-bridge up
rm /run/nhweb-recovery-engine/shared-bridge.before
if recovery-engine-bridge check 2>/dev/null; then echo "UNEXPECTED: check passed without a record"; exit 1; fi
recovery-engine-bridge down

# A container on the shared engine, as a CI job would have, on the restored docker0.
image unix:///var/run/docker.sock
docker run -d --name shared probe /bin/busybox sleep 900 >/dev/null
shared_ip=$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' shared)
ping1 "$shared_ip"
before=$(rules)

# The dedicated bridge keeps docker0 across two start and stop cycles on the same data root.
for cycle in 1 2; do
    recovery-engine-bridge up
    engine nhwebrec0
    ip link show docker0 >/dev/null
    recovery-engine-bridge check
    test "$(docker -H "$private" network inspect bridge -f '{{index .Options "com.docker.network.bridge.name"}}')" = nhwebrec0
    # A container started without --network lands on the private bridge and is cut off in every direction.
    image "$private"
    docker -H "$private" run -d --name private probe /bin/busybox sleep 900 >/dev/null
    private_ip=$(docker -H "$private" inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' private)
    test "${private_ip%.*}" = 198.18.253
    test "$(rules)" = "$before" || { echo "UNEXPECTED: the engine start changed firewall rules or forwarding"; exit 1; }
    blocked docker -H "$private" exec private /bin/busybox ping -c 1 -W 1 198.18.253.1
    blocked docker -H "$private" exec private /bin/busybox ping -c 1 -W 1 "$shared_ip"
    blocked docker exec shared /bin/busybox ping -c 1 -W 1 "$private_ip"
    blocked ping1 "$private_ip"
    if [ "$cycle" = 1 ]; then
        # Control: without the helper's table the same container is reachable from the shared engine.
        nft delete table inet nhweb_recovery_engine
        docker exec shared /bin/busybox ping -c 1 -W 1 "$private_ip" >/dev/null
        docker -H "$private" exec private /bin/busybox ping -c 1 -W 1 198.18.253.1 >/dev/null
        recovery-engine-bridge up
        blocked docker exec shared /bin/busybox ping -c 1 -W 1 "$private_ip"
        echo "table-is-what-blocks"
    fi
    docker -H "$private" rm -f private >/dev/null
    stop
    recovery-engine-bridge down
    ip link show docker0 >/dev/null
    if ip link show nhwebrec0 >/dev/null 2>&1; then echo "UNEXPECTED: private bridge left behind"; exit 1; fi
    if own_table; then echo "UNEXPECTED: firewall table left behind"; exit 1; fi
    test "$(rules)" = "$before" || { echo "UNEXPECTED: firewall rules or forwarding differ after the stop"; exit 1; }
    ping1 "$shared_ip"
done
docker info >/dev/null
echo "dedicated-bridge-keeps-docker0-and-firewall"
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
        for key in ("iptables", "ip6tables", "ip-forward", "ip-masq", "userland-proxy"):
            self.assertIs(self.config[key], False, key)
        self.assertEqual(self.config["ip"], "127.0.0.1")
        self.assertEqual(self.config["hosts"], ["unix:///run/nhweb-recovery-engine/docker.sock"])
        self.assertNotEqual(self.config["data-root"], "/var/lib/docker")

    def test_bridge_subnet_is_outside_docker_pools_and_host_networks(self):
        subnet = ipaddress.ip_interface(re.search(r"^address=(\S+)$", self.helper, re.M).group(1)).network
        self.assertTrue(subnet.subnet_of(ipaddress.ip_network("198.18.0.0/15")))
        for taken in ("172.16.0.0/12", "192.168.0.0/16", "10.0.0.0/8", "100.64.0.0/10"):
            self.assertFalse(subnet.overlaps(ipaddress.ip_network(taken)), taken)

    def test_unit_brings_the_bridge_up_before_the_engine_and_checks_after(self):
        lines = [line for line in self.unit.splitlines() if line.startswith("Exec")]
        helper = "/usr/local/libexec/nhweb-backups/recovery-engine-bridge"
        self.assertEqual(lines[0], f"ExecStartPre={helper} up")
        self.assertTrue(lines[1].startswith("ExecStart=/usr/bin/dockerd --config-file="))
        self.assertEqual(lines[2], f"ExecStartPost={helper} check")
        self.assertEqual(lines[3], f"ExecStopPost={helper} down")
        self.assertNotIn("--bridge", self.unit)

    def test_helper_only_removes_what_it_created(self):
        self.assertEqual(re.findall(r"link delete ([^\s;]+)", self.helper), ['"$bridge"'])
        self.assertEqual(set(re.findall(r"delete table inet (\S+?);?\s", self.helper)), {"$table", '"$table"'})
        # The shared bridge is only ever put back, and only by the start check.
        up, check = self.helper.split("\ncheck)\n")
        check, down = check.split("\ndown)\n")
        self.assertNotIn('"$shared"', down)
        self.assertNotRegex(up, r'link (add|delete|set) "\$shared"')
        self.assertNotRegex(check, r'link delete "\$shared"')
        self.assertIn('link add "$shared" type bridge', check)

    def test_helper_blocks_the_private_bridge_in_every_direction(self):
        for rule in ('hook forward', 'hook input', 'hook output'):
            self.assertIn(rule, self.helper)
        self.assertEqual(self.helper.count('iifname "$bridge" drop'), 2)
        self.assertEqual(self.helper.count('oifname "$bridge" drop'), 2)

    def test_limits_and_build_guards_are_in_the_repository(self):
        slice_ = (EXAMPLE / "nhweb-recovery.slice").read_text().splitlines()
        for limit in ("CPUQuota=100%", "MemoryHigh=2560M", "MemoryMax=2816M", "MemorySwapMax=0", "TasksMax=384"):
            self.assertIn(limit, slice_)
        candidate = (EXAMPLE / "nhweb-staging-candidate17.service").read_text().splitlines()
        for line in ("Slice=nhweb-recovery.slice", "RuntimeMaxSec=690"):
            self.assertIn(line, candidate)
        for line in ("Slice=nhweb-recovery.slice", "RuntimeMaxSec=750"):
            self.assertIn(line, self.unit.splitlines())
        supervisor = (EXAMPLE / "staging-candidate17-supervisor").read_text()
        for guard in ("pgrep -x Runner.Worker", "pgrep -x buildkitd", 'test -z "$shared_containers"',
                      "flock -n 9", "--network host", "--memory 2g --cpus 1 --pids-limit 128"):
            self.assertIn(guard, supervisor)
        # The guard runs before the engine starts, again before the container, and while it runs.
        self.assertEqual(len(re.findall(r"^\s*idle( \|\|.*)?$", supervisor, re.M)), 3)
        rehearsal = (EXAMPLE / "run-recovery").read_text()
        for guard in ("def builds_active()", "--slice=nhweb-recovery.slice", "--property=RuntimeMaxSec=690"):
            self.assertIn(guard, rehearsal)
        start = (EXAMPLE / "staging-candidate17-start-postgres.sh").read_text()
        self.assertIn("listen_addresses=127.0.0.1,RECOVERY_HOST_TAILNET_IP", start)
        self.assertIn("ssl_min_protocol_version=TLSv1.3", start)

    def test_examples_hold_no_host_addresses(self):
        for path in EXAMPLE.iterdir():
            self.assertIsNone(TAILNET.search(path.read_text()), path.name)


class Install(unittest.TestCase):
    """The installer against a copy of the host as it is before the change."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for target, source in install.REVIEWED.items():
            text = (EXAMPLE / source).read_text().replace("RECOVERY_HOST_TAILNET_IP", "100.100.1.2")
            self.put(target, text.replace("STAGING_BRIDGE_TAILNET_IP", "100.100.1.3"))
        unit = (EXAMPLE / "nhweb-recovery-engine.service").read_text()
        self.put(install.UNIT, "\n".join(install.settings(unit)).replace("[Service]", "\n[Service]") + "\n")
        config = json.loads((EXAMPLE / "daemon.example.json").read_text())
        config["bridge"] = "none"
        del config["userland-proxy"], config["ip"]
        # One setting per line, as on the host.
        self.put(install.CONFIG, json.dumps(config, indent=2, separators=(",", ":")) + "\n")

    def put(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, newline="\n")

    def run_install(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = install.main(["--root", str(self.root), *args])
        return code, out.getvalue() + err.getvalue()

    def files(self):
        return {str(path.relative_to(self.root)): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}

    def test_plan_shows_only_bridge_lines_and_writes_nothing(self):
        before = self.files()
        code, output = self.run_install()
        self.assertEqual(code, 0, output)
        self.assertEqual(self.files(), before)
        changed = [line for line in output.splitlines()
                   if line[:1] in "+-" and not line.startswith(("+++", "---"))]
        unit = [line for line in changed if "Exec" in line]
        self.assertEqual([line for line in changed if line.startswith("-")], ['-  "bridge":"none",'])
        self.assertEqual([line for line in changed if line.startswith('+  "')],
                         ['+  "bridge":"nhwebrec0",', '+  "userland-proxy":false,', '+  "ip":"127.0.0.1",'])
        self.assertEqual(sum("recovery-engine-bridge" in line for line in unit), 3)
        self.assertNotIn("-RuntimeMaxSec", output)
        self.assertNotIn("-Slice", output)
        self.assertIn("nothing written", output)

    def test_apply_changes_only_the_bridge_and_keeps_every_limit(self):
        before = self.files()
        old_unit = (self.root / install.UNIT).read_text()
        old_config = json.loads((self.root / install.CONFIG).read_text())
        code, output = self.run_install("--apply")
        self.assertEqual(code, 0, output)
        after = self.files()
        for name in install.REVIEWED:
            self.assertEqual(after[str(Path(name))], before[str(Path(name))], name)
        unit = (self.root / install.UNIT).read_text()
        self.assertEqual(install.settings(unit), install.settings(old_unit))
        self.assertEqual(unit, (EXAMPLE / "nhweb-recovery-engine.service").read_text())
        config = json.loads((self.root / install.CONFIG).read_text())
        self.assertEqual(config, json.loads((EXAMPLE / "daemon.example.json").read_text()))
        self.assertEqual({k: v for k, v in config.items() if k not in install.BRIDGE_KEYS},
                         {k: v for k, v in old_config.items() if k != "bridge"})
        self.assertEqual((self.root / install.HELPER).read_text(), HELPER.read_text())
        backups = sorted(path.name for path in (self.root / install.BACKUPS).glob("engine-bridge-*/*"))
        self.assertEqual(backups, ["isolated-docker.json", "nhweb-recovery-engine.service"])
        code, output = self.run_install("--apply")
        self.assertEqual((code, output.strip()), (0, "already installed"))

    def refused(self, reason):
        before = self.files()
        code, output = self.run_install("--apply")
        self.assertEqual(code, 1, output)
        self.assertIn(reason, output)
        self.assertEqual(self.files(), before)

    def test_refuses_a_unit_without_its_runtime_limit(self):
        unit = self.root / install.UNIT
        self.put(install.UNIT, unit.read_text().replace("RuntimeMaxSec=750\n", ""))
        self.refused("more than the bridge lines")

    def test_refuses_a_unit_outside_the_slice(self):
        unit = self.root / install.UNIT
        self.put(install.UNIT, unit.read_text().replace("Slice=nhweb-recovery.slice\n", ""))
        self.refused("more than the bridge lines")

    def test_refuses_a_changed_memory_limit(self):
        name = "etc/systemd/system/nhweb-recovery.slice"
        self.put(name, (self.root / name).read_text().replace("MemoryMax=2816M", "MemoryMax=8G"))
        self.refused("nhweb-recovery.slice differs")

    def test_refuses_a_supervisor_without_the_build_guard(self):
        name = "usr/local/libexec/nhweb-backups/staging-candidate17-supervisor"
        self.put(name, (self.root / name).read_text().replace("! pgrep -x buildkitd >/dev/null &&\n", ""))
        self.refused("staging-candidate17-supervisor")

    def test_refuses_unreviewed_overrides(self):
        self.put(install.UNIT + ".d/override.conf", "[Service]\nSlice=system.slice\n")
        self.refused("overrides")

    def test_refuses_a_config_that_manages_the_host_firewall(self):
        config = self.root / install.CONFIG
        self.put(install.CONFIG, config.read_text().replace('"iptables":false', '"iptables":true'))
        self.refused("'iptables'")

    def test_refuses_a_config_it_cannot_change_line_by_line(self):
        config = json.loads((self.root / install.CONFIG).read_text())
        self.put(install.CONFIG, json.dumps(config))
        self.refused("line of its own")


@unittest.skipUnless(os.environ.get("NHWS_ENGINE_INTEGRATION") == "1", "needs privileged Docker")
class TwoEngines(unittest.TestCase):
    def test_private_engine_start_keeps_docker0_and_stays_cut_off(self):
        name = f"nhws-engine-test-{os.getpid()}"
        self.addCleanup(subprocess.run, ["docker", "rm", "-f", name], capture_output=True)
        result = subprocess.run(
            ["docker", "run", "--rm", "-i", "--privileged", "--name", name, "--entrypoint", "sh",
             "--mount", f"type=bind,src={HELPER},dst=/fixture/bridge,readonly",
             "--mount", f"type=bind,src={EXAMPLE / 'daemon.example.json'},dst=/fixture/daemon.json,readonly",
             "--mount", "type=volume,dst=/var/lib/nhweb-recovery",
             DIND, "-c", "apk add -q --no-cache python3 && sh -s", ],
            input=INSIDE.encode(), capture_output=True, timeout=420,
        )
        output = result.stdout.decode(errors="replace")
        self.assertEqual(result.returncode, 0, output[-2000:] + result.stderr.decode(errors="replace")[-2000:])
        self.assertIn("old-setting-removes-docker0-and-check-restores-it", output)
        self.assertIn("table-is-what-blocks", output)
        self.assertIn("dedicated-bridge-keeps-docker0-and-firewall", output)


if __name__ == "__main__":
    unittest.main()
