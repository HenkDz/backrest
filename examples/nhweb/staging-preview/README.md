# On-demand staging previews

The hosted panel previews a staging tenant recovery against a PostgreSQL 17 candidate on the recovery host. The candidate runs only while one preview needs it. These are the files on the two hosts involved. Tailnet addresses are replaced by `RECOVERY_HOST_TAILNET_IP` and `STAGING_BRIDGE_TAILNET_IP`. The panel's Docker network is `PANEL_NETWORK_SUBNET` with gateway `PANEL_NETWORK_GATEWAY`, and `PANEL_STATUS_DIR` is the panel's status directory on its host, mounted read-only in the panel at `/etc/backrest/dzdistro-status`. No file here holds a secret.

## Path of a request

1. The panel container connects to the relay on its own host, `PANEL_NETWORK_GATEWAY:22230`, with the key `staging-on-demand-key` and sends one bridge v2 request on stdin.
2. The relay accepts only staging requests from an operator listed in `PANEL_STATUS_DIR/config.json`, and only the actions `capabilities`, `read-plan`, `find-tenants` and `preview`. Everything else is `disabled`. A preview must name the admitted snapshot in `SNAPSHOT`.
3. For `preview` only, the relay first opens a lease on the recovery host (`nhws-staging-preview-session`). The lease starts `nhweb-staging-candidate17.service`, waits until the candidate answers with its expected cluster identity, prints `READY`, and stops the candidate when the relay closes the session, when a build starts, when the unit ends, or after 150 seconds at most. It answers `BUSY` while a CI runner job or BuildKit process runs, while the candidate is already active, or when the candidate supervisor refuses the start, and `UNHEALTHY` when the candidate does not reach PostgreSQL 17 with its expected cluster identity in time. Once it has asked systemd to start the candidate it always stops it and clears a failed state, whatever ends the session. The relay reports these as `rehearsal_busy` and `rehearsal_failed`.
4. The relay forwards the validated request, re-encoded as compact UTF-8 JSON, to the staging bridge launcher, and returns its reply. It checks the reply's envelope, and for `capabilities` that original export, apply and reversal are off. For a preview the reply is written before the lease is released.

The relay refuses JSON that is not UTF-8, starts with a byte order mark, repeats a key, uses `NaN` or `Infinity`, holds a lone surrogate, nests too deeply or exceeds 64 KiB. Any action it does not know is `disabled`; a known action with other fields or values is `invalid_request`; another environment, actor or SSH command is `forbidden`.

sshd stops the relay after 100 seconds. The relay keeps its own budget inside that: 8 seconds to read the request, up to 62 for the lease to answer, and the bridge call within 86 seconds of the start, so the reply and the lease release fit. A bridge that does not answer in time is `bridge_unavailable`.

`find-tenants` and `read-plan` never start the candidate. `find-tenants` reads the live staging tenant directory through the bridge.

## Files

| File | Host | Installed as |
| --- | --- | --- |
| `ssh-recovery` | recovery host | `/usr/local/libexec/nhweb-backups/ssh-recovery` (0755), the forced command of the `nhweb-recovery` key |
| `staging-preview-lease` | recovery host | `/usr/local/libexec/nhweb-backups/staging-preview-lease` (0700, owned by root, in a root-owned directory that no other user can write) |
| `nhweb-staging-preview.sudoers` | recovery host | `/etc/sudoers.d/nhweb-staging-preview` (0440) |
| `preview-relay` | panel host | `/etc/nhweb-backup-staging-preview-relay/preview-relay` (0700, owned by root) |
| `sshd_config` | panel host | `/etc/nhweb-backup-staging-preview-relay/sshd_config` (0600) |
| `authorized_keys.example` | panel host | `/etc/nhweb-backup-staging-preview-relay/authorized_keys` (0600) |
| `nhweb-backup-staging-preview-relay.service` | panel host | `/etc/systemd/system/` |
| `staging-on-demand-ssh.conf` | panel host | `PANEL_STATUS_DIR/staging-on-demand-ssh.conf` |

The relay reads the keys and known hosts it uses for the recovery host (`rehearsal-key`, `rehearsal-known-hosts`) and the staging bridge (`staging-preview-key`, `staging-preview-known-hosts`) from `/etc/nhweb-backup-staging-preview-relay/upstream` (0700, files 0600). They must not be in `PANEL_STATUS_DIR`: the panel container can read that directory, and with those keys it could reach the recovery host and the bridge without the relay's allowlist and snapshot pin. From `PANEL_STATUS_DIR` the relay reads only `config.json`, for the operator list. The panel's own key pair is `staging-on-demand-key`, and the relay's host key is pinned in `staging-on-demand-known-hosts`. Generate each key on its host; none is in this repository.

## Install

On the recovery host, with no CI job running and the candidate stopped:

```sh
set -e
d=/usr/local/libexec/nhweb-backups
# Keep the original dispatch only the first time, so a rerun cannot overwrite it.
[ -e "$d/ssh-recovery.before-staging-preview-lease" ] || install -m 700 "$d/ssh-recovery" "$d/ssh-recovery.before-staging-preview-lease"
install -m 700 staging-preview-lease "$d/.staging-preview-lease.next" && mv "$d/.staging-preview-lease.next" "$d/staging-preview-lease"
visudo -cf nhweb-staging-preview.sudoers
install -m 440 nhweb-staging-preview.sudoers /etc/sudoers.d/.nhweb-staging-preview.next && mv /etc/sudoers.d/.nhweb-staging-preview.next /etc/sudoers.d/nhweb-staging-preview
install -m 755 ssh-recovery "$d/.ssh-recovery.next" && mv "$d/.ssh-recovery.next" "$d/ssh-recovery"
```

Each file is installed under a temporary name in the same directory and renamed into place, so a running session never sees a partial file, and a rerun keeps the first backup. The `nhweb-recovery` entry in the recovery host's `authorized_keys` forces `ssh-recovery` and allows only the relay host's address. The candidate itself is `nhweb-staging-candidate17.service` with its supervisor, which checks builds, host headroom and the shared recovery lock; the lease only starts and stops it. Set `ClientAliveInterval` on the recovery host's SSH service as well, so a lost relay connection ends the lease. The recovery SSH service needs no restart for these files.

On the panel host, substitute the placeholders, create `/etc/nhweb-backup-staging-preview-relay` (0700) with the files above and a new ed25519 host key, check with `sshd -t -f .../sshd_config`, then `systemctl daemon-reload` and `systemctl enable --now nhweb-backup-staging-preview-relay.service`. Point the panel's staging tenant target at the relay in `PANEL_STATUS_DIR/config.json`:

```json
"tenant": { "staging": { "sshConfig": "/etc/backrest/dzdistro-status/staging-on-demand-ssh.conf", "sshAlias": "dzdistro-staging-preview-on-demand", "bridgeVersion": 2 } }
```

The panel reads this file for each request, so no restart is needed.

## Changing the relay

Edit a copy, check it with `python3 -B -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' preview-relay.next`, set mode 0700 and rename it over `preview-relay` in the same directory. The relay is started fresh for each connection, so no restart is needed.

Adding `find-tenants` to the relay allows it only. Search becomes available when the bridge advertises `tenantSearchEnabled`, which the DZDistro flag `TENANT_RECOVERY_TENANT_SEARCH_ENABLED` controls. Install a panel that understands that capability before turning the flag on.

## Admitting a newer snapshot

`SNAPSHOT` in the relay and the snapshot pin in the staging bridge launcher name the one snapshot that previews may use. The candidate on the recovery host is built from that snapshot. To admit a newer one, rebuild the candidate from it and check its cluster identity, then change both pins together, and set `tenantRecoverySnapshots.staging` in the panel's `config.json` to the same ID. The panel lists only the snapshots in that list and refuses previews of others with `tenant_snapshot_not_admitted`. Without the list it offers every snapshot newer than `tenantRecoverySince`, and the relay answers a preview of any other snapshot with `snapshot_unavailable`.

## Rollback

Panel host: point the staging tenant target in `config.json` back at its previous value, then `systemctl disable --now nhweb-backup-staging-preview-relay.service`. To remove only search, take `find-tenants` out of `fields` in the relay; the bridge flag can stay as it is.

Recovery host: restore `ssh-recovery.before-staging-preview-lease` over `ssh-recovery`, remove `/etc/sudoers.d/nhweb-staging-preview` and the lease, stop `nhweb-staging-candidate17.service` if it is running, and run `systemctl reset-failed nhweb-staging-candidate17.service`.

## Known limits

The relay runs as root, and its SSH service uses PAM, as the host's other forced-command services do. Neither unit is sandboxed with systemd options yet. The committed snapshot ID and install paths are not secrets, but they describe the deployment.

## Test

`scripts/test_nhws_staging_preview.py` checks the relay's admitted actions and refusals, strict JSON parsing and the canonical request it forwards, that only a preview of the admitted snapshot takes the candidate lease, that the reply comes before the lease is released, the lease answers and bridge failures, the capabilities guard, the lease's start, health, build and cleanup paths, the recovery host's dispatch and sudo rule, that the relay's keys are outside the panel's mount, and that no private address is committed. It does not run `sshd -t`; do that on the host before installing.
