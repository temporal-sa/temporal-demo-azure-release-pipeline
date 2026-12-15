#!/usr/bin/env bash
# Export the Azure settings the worker and dashboard need, straight from Terraform outputs.
# Usage: source scripts/env.sh
_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
_tf_json="$(terraform -chdir="$_repo_root/infra" output -json)" || return 1
_out() { node -e 'const o=JSON.parse(process.argv[1]);console.log(o[process.argv[2]].value)' "$_tf_json" "$1"; }
export AZURE_SUBSCRIPTION_ID="$(_out subscription_id)"
export AZURE_LOCATION="$(_out location)"
export CORE_RESOURCE_GROUP="$(_out core_resource_group)"
export BUILD_RESOURCE_GROUP="$(_out build_resource_group)"
export ACR_NAME="$(_out acr_name)"
export ACR_LOGIN_SERVER="$(_out acr_login_server)"
export SERVICE_REPOSITORY="$(_out service_repository)"
export KEY_VAULT_NAME="$(_out key_vault_name)"
export SIGNING_KEY_ID="$(_out signing_key_id)"
export STAGING_APP="$(_out staging_app)"
export PROD_APP="$(_out prod_app)"
export STAGING_URL="$(_out staging_url)"
export PROD_URL="$(_out prod_url)"
unset -f _out; unset _tf_json _repo_root
echo "Azure env loaded: $CORE_RESOURCE_GROUP / $ACR_LOGIN_SERVER / $STAGING_APP / $PROD_APP"
