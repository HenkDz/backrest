# On-demand staging previews

The hosted panel previews a staging tenant recovery against a PostgreSQL 17 candidate on the recovery host. The candidate runs only while one preview needs it. These are the files on the two hosts involved. Tailnet addresses are replaced by `RECOVERY_HOST_TAILNET_IP` and `STAGING_BRIDGE_TAILNET_IP`. The panel's Docker network is `PANEL_NETWORK_SUBNET` with gateway `PANEL_NETWORK_GATEWAY`, and `PANEL_STATUS_DIR` is the panel's status directory on its host, mounted read-only in the panel at `/etc/backrest/dzdistro-status`. No file here holds a secret.

## Path of a request

1. The panel container connects to the relay on its own host, `PANEL_NETWORK_GATEWAY:22230`, with the key `staging-on-demand-key` and sends one bridge v2 request on stdin.
2. The relay accepts only staging requests from an operator listed in `PANEL_STATUS_DIR/config.json`, and only the actions `capabilities`, `read-plan`, `find-tenants` and `preview`. Everything else is `disabled`. A preview must name the admitted snapshot in `SNAPSHOT`.
3. For `preview` only, the relay first opens a lease on the recovery host (`nhws-staging-preview-session`). The lease starts `nhweb-staging-candidate17.service`, waits until the candidate answers with its expected cluster identity, prints `READY`, and stops the candidate when the relay closes the session, after 650 seconds, or when the unit ends. It refuses with `BUSY` while a CI runner job or BuildKit process runs, or while the candidate is already active.
4. The relay forwards the request unchanged to the staging bridge launcher and returns its reply. It checks the reply's envelope, and for `capabilities` that original export, apply and reversal are off.

`find-tenants` and `read-plan` never start the candidate. `find-tenants` reads the live staging tenant directory through the bridge.

## Files

| File | Host | Installed as |
| --- | --- | --- |
| `ssh-recovery` | recovery host | `/usr/local/libexec/nhweb-backups/ssh-recovery` (0755), the forced command of the `nhweb-recovery` key |
| `staging-preview-lease` | recovery host | `/usr/local/libexec/nhweb-backups/staging-preview-lease` (0700) |
| `nhweb-staging-preview.sudoers` | recovery host | `/etc/sudoers.d/nhweb-staging-preview` (0440) |
| `preview-relay` | panel host | `/etc/nhweb-backup-staging-preview-relay/preview-relay` (0700) |
| `sshd_config` | panel host | `/etc/nhweb-backup-staging-preview-relay/sshd_config` (0600) |
| `authorized_keys.example` | panel host | `/etc/nhweb-backup-staging-preview-relay/authorized_keys` (0600) |
| `nhweb-backup-staging-preview-relay.service` | panel host | `/etc/systemd/system/` |
| `staging-on-demand-ssh.conf` | panel host | `PANEL_STATUS_DIR/staging-on-demand-ssh.conf` |

The relay also reads from `PANEL_STATUS_DIR` the keys and known hosts it uses for the recovery host (`rehearsal-key`, `rehearsal-known-hosts`) and the staging bridge (`staging-preview-key`, `staging-preview-known-hosts`). The panel's own key pair is `staging-on-demand-key`, and the relay's host key is pinned in `staging-on-demand-known-hosts`. Generate each key on its host; none is in this repository.

## Install

On the recovery host, with no CI job running and the candidate stopped:

```sh
install -m 700 staging-preview-lease /usr/local/libexec/nhweb-backups/staging-preview-lease
visudo -cf nhweb-staging-preview.sudoers && install -m 440 nhweb-staging-preview.sudoers /etc/sudoers.d/nhweb-staging-preview
install -m 700 /usr/local/libexec/nhweb-backups/ssh-recovery /usr/local/libexec/nhweb-backups/ssh-recovery.before-staging-preview-lease
install -m 755 ssh-recovery /usr/local/libexec/nhweb-backups/ssh-recovery
```

The recovery SSH service needs no restart.

On the panel host, substitute the placeholders, create `/etc/nhweb-backup-staging-preview-relay` (0700) with the files above and a new ed25519 host key, check with `sshd -t -f .../sshd_config`, then `systemctl daemon-reload` and `systemctl enable --now nhweb-backup-staging-preview-relay.service`. Point the panel's staging tenant target at the relay in `PANEL_STATUS_DIR/config.json`:

```json
"tenant": { "staging": { "sshConfig": "/etc/backrest/dzdistro-status/staging-on-demand-ssh.conf", "sshAlias": "dzdistro-staging-preview-on-demand", "bridgeVersion": 2 } }
```

The panel reads this file for each request, so no restart is needed.

## Changing the relay

Edit a copy, check it with `python3 -B -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' preview-relay.next`, set mode 0700 and rename it over `preview-relay` in the same directory. The relay is started fresh for each connection, so no restart is needed.

Adding `find-tenants` to the relay allows it only. Search becomes available when the bridge advertises `tenantSearchEnabled`, which the DZDistro flag `TENANT_RECOVERY_TENANT_SEARCH_ENABLED` controls. Install a panel that understands that capability before turning the flag on.

## Admitting a newer snapshot

`SNAPSHOT` in the relay and the snapshot pin in the staging bridge launcher name the one snapshot that previews may use. The candidate on the recovery host is built from that snapshot. To admit a newer one, rebuild the candidate from it and check its cluster identity, then change both pins together. The panel offers every snapshot newer than `tenantRecoverySince`, and a preview of any other snapshot returns `snapshot_unavailable`.

## Rollback

Panel host: point the staging tenant target in `config.json` back at its previous value, then `systemctl disable --now nhweb-backup-staging-preview-relay.service`. To remove only search, take `find-tenants` out of `fields` in the relay; the bridge flag can stay as it is.

Recovery host: restore `ssh-recovery.before-staging-preview-lease` over `ssh-recovery`, remove `/etc/sudoers.d/nhweb-staging-preview` and the lease, and stop `nhweb-staging-candidate17.service` if it is running.

## Test

`scripts/test_nhws_staging_preview.py` checks the relay's admitted actions and refusals, that only a preview takes the candidate lease, the capabilities guard, the recovery host's dispatch, sudo rule and lease bounds, and that no private address is committed.
