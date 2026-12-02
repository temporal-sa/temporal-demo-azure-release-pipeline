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
docker push -q --platform linux/amd64 "$DST" >/dev/null
# Guard: ACI builds amd64; an arm64 base fails the build with "exec format error".
arch="$(docker buildx imagetools inspect "$DST" --format '{{json .Image}}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).architecture))')"
[ "$arch" = "amd64" ] || { echo "Mirrored image is $arch, expected amd64" >&2; exit 1; }
echo "Mirrored $SRC -> $DST"
