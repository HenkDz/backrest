#!/bin/sh
# Bridge and firewall for the private recovery Docker engine.
# Install as /usr/local/libexec/nhweb-backups/recovery-engine-bridge (root, 0755).
set -eu
bridge=nhwebrec0
# RFC 2544 benchmarking range: outside every Docker default address pool.
address=198.18.253.1/24
table=nhweb_recovery_engine
shared=docker0
state=/run/nhweb-recovery-engine/shared-bridge.before
ip=${NHWS_IP:-/usr/sbin/ip}
nft=${NHWS_NFT:-/usr/sbin/nft}

present() { "$ip" link show "$1" >/dev/null 2>&1; }

case "${1-}" in
up)
    # Remember the shared bridge and its IPv4 address so check can put it back.
    if present "$shared"; then
        "$ip" -4 -o addr show dev "$shared" | awk '{print $4; exit}' >"$state"
    else
        echo absent >"$state"
    fi
    # Nothing may be forwarded to or from the private bridge, and the host does
    # not talk to it either. A container started without --network none or
    # --network host is therefore unreachable and cannot reach anything.
    "$nft" -f - <<NFT
table inet $table
delete table inet $table
table inet $table {
    chain forward {
        type filter hook forward priority -200; policy accept;
        iifname "$bridge" drop
        oifname "$bridge" drop
    }
    chain input {
        type filter hook input priority -200; policy accept;
        iifname "$bridge" drop
    }
    chain output {
        type filter hook output priority -200; policy accept;
        oifname "$bridge" drop
    }
}
NFT
    present "$bridge" || "$ip" link add "$bridge" type bridge
    "$ip" -4 addr show dev "$bridge" | grep -q " $address " || "$ip" addr add "$address" dev "$bridge"
    "$ip" link set "$bridge" up
    ;;
check)
    # Runs after the engine started. A missing record fails closed.
    before=$(cat "$state")
    "$nft" list table inet "$table" >/dev/null
    if [ "$before" != absent ] && ! present "$shared"; then
        echo "recovery engine start removed $shared; restoring it and stopping the engine" >&2
        "$ip" link add "$shared" type bridge
        [ -z "$before" ] || "$ip" addr add "$before" dev "$shared"
        "$ip" link set "$shared" up
        exit 1
    fi
    ;;
down)
    if present "$bridge"; then "$ip" link delete "$bridge"; fi
    if "$nft" list table inet "$table" >/dev/null 2>&1; then "$nft" delete table inet "$table"; fi
    ;;
*)
    echo "usage: $0 up|check|down" >&2
    exit 2
    ;;
esac
