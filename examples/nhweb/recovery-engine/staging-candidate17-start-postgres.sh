#!/bin/sh
set -eu
install -d -m 700 -o postgres -g postgres /candidate-tls/private
install -m 600 -o postgres -g postgres /candidate-secret/server.key /candidate-tls/private/server.key
install -m 600 -o postgres -g postgres /candidate-secret/server.crt /candidate-tls/private/server.crt
# Copy only the server policy. The password file stays root-owned on the mounted host path.
install -m 644 -o postgres -g postgres /candidate-secret/pg_hba.conf /candidate-tls/private/pg_hba.conf
install -m 644 -o postgres -g postgres /candidate-secret/pg_ident.conf /candidate-tls/private/pg_ident.conf
exec /usr/local/bin/docker-entrypoint.sh postgres \
    -c 'listen_addresses=127.0.0.1,RECOVERY_HOST_TAILNET_IP' -c port=25432 \
    -c ssl=on -c ssl_min_protocol_version=TLSv1.3 \
    -c ssl_cert_file=/candidate-tls/private/server.crt -c ssl_key_file=/candidate-tls/private/server.key \
    -c hba_file=/candidate-tls/private/pg_hba.conf -c ident_file=/candidate-tls/private/pg_ident.conf \
    -c shared_buffers=128MB -c max_connections=12 -c temp_file_limit=256MB \
    -c max_wal_size=256MB -c log_connections=off
