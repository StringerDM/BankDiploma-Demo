#!/bin/sh
set -eu
[ "${RENEWED_LINEAGE:-}" = '/etc/letsencrypt/live/bankdiploma-demo' ] || exit 0
web=$(docker ps -q --filter label=com.docker.compose.project=bankdiploma-demo-cloud \
    --filter label=com.docker.compose.service=web)
if [ -n "$web" ]; then
    docker exec "$web" nginx -s reload
fi
