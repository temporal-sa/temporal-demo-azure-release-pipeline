#!/usr/bin/env bash
# Copy the service's base image (linux/amd64, what ACI builds for) into the demo registry, so build
# servers never pull anonymously from a public registry. Run at bootstrap and to pick up base-image
# security fixes before a session.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh >/dev/null
SRC="public.ecr.aws/docker/library/node:22-alpine"
DST="$ACR_LOGIN_SERVER/mirror/node:22-alpine"
az acr login -n "$ACR_NAME" >/dev/null 2>&1
docker pull -q --platform linux/amd64 "$SRC" >/dev/null
docker tag "$SRC" "$DST"
docker push -q "$DST" >/dev/null
echo "Mirrored $SRC -> $DST"
