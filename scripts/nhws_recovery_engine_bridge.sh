#!/bin/sh
# Bridge for the private recovery Docker engine.
# Install as /usr/local/libexec/nhweb-backups/recovery-engine-bridge (root, 0755).
set -eu
bridge=nhwebrec0
address=192.168.253.1/24
shared=docker0
state=/run/nhweb-recovery-engine/shared-bridge.before
ip=${NHWS_IP:-/usr/sbin/ip}

present() { "$ip" link show "$1" >/dev/null 2>&1; }

case "${1-}" in
up)
    if present "$shared"; then echo present >"$state"; else echo absent >"$state"; fi
    present "$bridge" || "$ip" link add "$bridge" type bridge
    "$ip" -4 addr show dev "$bridge" | grep -q " $address " || "$ip" addr add "$address" dev "$bridge"
    "$ip" link set "$bridge" up
    ;;
check)
    # Stop the unit if the shared engine's bridge disappeared during this start.
    if [ "$(cat "$state")" = present ] && ! present "$shared"; then
        echo "recovery engine start removed $shared" >&2
        exit 1
    fi
    ;;
down)
    if present "$bridge"; then "$ip" link delete "$bridge"; fi
    ;;
*)
    echo "usage: $0 up|check|down" >&2
    exit 2
    ;;
esac
