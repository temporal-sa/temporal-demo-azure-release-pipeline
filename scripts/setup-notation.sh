#!/usr/bin/env bash
# One-time worker-host setup for signature verification: trust the Key Vault signing certificate
# and import the trust policy for this registry. Re-run after `terraform apply` changes the cert.
# Note: this replaces the host's notation trust policy (notation keeps one per user).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh >/dev/null
export SIGNING_CERT_SUBJECT="$(terraform -chdir=infra output -raw signing_cert_subject)"

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
az keyvault certificate download --vault-name "$KEY_VAULT_NAME" -n release-signing -e PEM -f "$tmp/release-signing.pem" >/dev/null
notation cert delete --type ca --store release-pipeline --all --yes >/dev/null 2>&1 || true
notation cert add --type ca --store release-pipeline "$tmp/release-signing.pem"
envsubst < supply-chain/trustpolicy.template.json > "$tmp/trustpolicy.json"
notation policy import --force "$tmp/trustpolicy.json"
notation policy show
