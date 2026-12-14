# Private recovery engine

A recovery host that also builds images runs rehearsals and the on-demand staging candidate on a second Docker engine. These are the files installed on such a host. Tailnet addresses are replaced by `RECOVERY_HOST_TAILNET_IP`, `STAGING_BRIDGE_TAILNET_IP` and `PANEL_TAILNET_IP`. No file here holds a secret.

| File | Installed as |
| --- | --- |
| `nhweb-recovery.slice` | `/etc/systemd/system/nhweb-recovery.slice` |
| `nhweb-recovery-engine.service` | `/etc/systemd/system/nhweb-recovery-engine.service` |
| `daemon.example.json` | `/etc/nhweb-backups/isolated-docker.json` (0600) |
| `../../../scripts/nhws_recovery_engine_bridge.sh` | `/usr/local/libexec/nhweb-backups/recovery-engine-bridge` |
| `run-recovery` | `/usr/local/libexec/nhweb-backups/run-recovery` |
| `nhweb-staging-candidate17.service` | `/etc/systemd/system/nhweb-staging-candidate17.service` |
| `staging-candidate17-supervisor` | `/usr/local/libexec/nhweb-backups/staging-candidate17-supervisor` |
| `staging-candidate17-start-postgres.sh` | `/etc/nhweb-backups/staging-candidate17/start-postgres.sh` |
| `staging-candidate17-pg_hba.example.conf` | `/etc/nhweb-backups/staging-candidate17/pg_hba.conf` |
| `worker-firewall.example.nft` | `/etc/nhweb-backups/worker-firewall.nft` |

## Limits

Everything runs in `nhweb-recovery.slice`: one CPU, 2816 MiB of memory with no swap, 384 tasks, and low CPU and disk priority. The engine sets the slice as its containers' cgroup parent, so containers are inside the same limit. The candidate container is further held to 2 GiB, one CPU and 128 processes. A rehearsal or a candidate ends after 690 seconds at most and the engine after 750.

## Build guard

Recovery work never runs beside a build. `run-recovery` and `staging-candidate17-supervisor` refuse to start, and stop what they started, when a CI runner job or BuildKit process exists, when the shared engine has any container, or when free memory or disk is short. They check before the engine starts, again before the container starts, and every two seconds while it runs.

## Network

The engine never manages the host firewall, forwarding or address translation. Its default bridge is `nhwebrec0` on `198.18.253.0/24`, which is outside Docker's address pools. The helper creates that bridge before the engine starts, with the nftables table `inet nhweb_recovery_engine` that drops everything forwarded to or from the bridge and everything between the bridge and the host. A container started without `--network` is therefore cut off from the shared engine's containers, the host and the internet. The helper removes the bridge and the table when the engine stops.

Never set `"bridge": "none"`. dockerd then deletes the host's `docker0` at every start, and containers on the shared engine fail until it is recreated. The unit's start check catches this: it puts `docker0` back with its previous address and fails the unit, which stops the engine. Containers that were attached to `docker0` at that moment stay detached until they are restarted.

Rehearsal containers run with `--network none`. The staging candidate runs with `--network host`, so it does not use the bridge. PostgreSQL listens on port 25432 on loopback and the host's tailnet address only, requires TLS 1.3, and `pg_hba.conf` admits one read-only role from loopback and the staging bridge's tailnet address. `worker-firewall.example.nft` drops every other packet to that port.

## Install the bridge change on a running host

```sh
sudo scripts/nhws_recovery_engine_install.py          # prints the diff, writes nothing
sudo scripts/nhws_recovery_engine_install.py --apply
```

The installer adds the three helper lines to the installed unit, changes `bridge` and adds `userland-proxy` and `ip` in the installed config, and installs the helper. It refuses when the installed slice, candidate unit, supervisor or `run-recovery` differ from the files here, when the engine unit or config differ in anything but the bridge lines, when a unit has a drop-in, or when the engine or candidate is running. It keeps the previous files under `/etc/nhweb-backups/rollback/` and reloads systemd. It does not start or restart anything, and never touches the shared Docker engine.

After installing, start one candidate or rehearsal and check that `ip link show docker0` still works and that `nft list table inet nhweb_recovery_engine` fails once the engine has stopped.

## Rollback

Stop the work and leave the engine stopped:

```sh
sudo systemctl stop nhweb-staging-candidate17.service nhweb-recovery-engine.service
sudo /usr/local/libexec/nhweb-backups/recovery-engine-bridge down
ip link show docker0
```

Rehearsals and on-demand previews are then unavailable, and nothing else depends on the engine. Do not restore `"bridge": "none"` in order to run it again: that setting is the fault this change removes. If the previous files are restored from `/etc/nhweb-backups/rollback/`, run `systemctl daemon-reload` and keep the engine stopped until it is fixed.

## Test

`scripts/test_nhws_recovery_engine.py` checks these files and the installer. With `NHWS_ENGINE_INTEGRATION=1` it also starts a shared and a private engine in a privileged `docker:dind` container. It shows that the old setting removes `docker0` and that the check restores it, that the new setting keeps `docker0`, firewall rules and forwarding unchanged over two start and stop cycles, and that a container on the private bridge can neither reach nor be reached by a container on the shared engine. Set `NHWS_ENGINE_DIND_IMAGE` to the recovery host's Docker version.
