#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 1 ]]; then
    echo "Usage: ./deployment/cloud-up.sh PUBLIC_IPV4" >&2
    exit 2
fi

public_ip=$1
if [[ ! -s deployment/.local/bank-demo-code.jar ]]; then
    echo "Build the Keycloak demo code provider first. See deployment/keycloak/demo-code/README.md." >&2
    exit 1
fi
node_image=node:24.16.0-alpine
docker run --rm --user "$(id -u):$(id -g)" --env "BANK_PUBLIC_IPV4=$public_ip" \
    --mount "type=bind,source=$PWD/deployment,target=/deployment" \
    "$node_image" node /deployment/prepare.mjs

compose=(docker compose --env-file deployment/.local/stack.env -f deployment/compose.yaml -f deployment/compose.cloud.yaml)
if ! sudo test -s /etc/letsencrypt/live/bankdiploma-demo/fullchain.pem || \
   ! sudo test -s /etc/letsencrypt/live/bankdiploma-demo/privkey.pem; then
    echo "Issue the HTTPS certificate first. See deployment/CLOUD.md." >&2
    exit 1
fi

"${compose[@]}" stop
./gradlew :services:banking-core:bootJar :services:notifications:bootJar --max-workers=2 --console=plain
docker run --rm --user "$(id -u):$(id -g)" --env npm_config_cache=/tmp/npm \
    --mount "type=bind,source=$PWD/web,target=/web" --workdir /web "$node_image" \
    sh -ec 'npm ci --no-fund && npm run build'
"${compose[@]}" up -d --build

origin="https://$public_ip"
local_https=(curl --silent --max-time 3 --connect-to "$public_ip:443:127.0.0.1:443")
for ((attempt=0; attempt<90; attempt++)); do
    if "${local_https[@]}" --fail "$origin/realms/bank/.well-known/openid-configuration" > /dev/null \
        && [[ "$("${local_https[@]}" --output /dev/null --write-out '%{http_code}' "$origin/api/accounts")" == 401 ]] \
        && [[ "$("${local_https[@]}" --output /dev/null --write-out '%{http_code}' "$origin/api/notifications")" == 401 ]]; then
        "${compose[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U bank -d bank < deployment/.local/seed.sql
        printf 'Ready: %s\n' "$origin"
        exit 0
    fi
    sleep 3
done
echo "Startup timeout. Check service logs and HTTPS connectivity." >&2
exit 1
