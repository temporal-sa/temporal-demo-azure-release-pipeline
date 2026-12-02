#!/usr/bin/env bash
# Run the release worker on this machine (design D8).
#   scripts/worker.sh start   # foreground; Ctrl-C is the "kill the worker" beat
#   scripts/worker.sh stop    # stop a worker started in another terminal
# Needs: az login, TEMPORAL_NAMESPACE and TEMPORAL_ADDRESS (e.g. in an untracked .env), and the
# Temporal API key in Key Vault as secret `temporal-api-key` (terraform, see README).
set -euo pipefail
cd "$(dirname "$0")/.."
PATTERN='orchestrator/src/worker.ts'

case "${1:-start}" in
  start)
    [ -f .env ] && set -a && source .env && set +a
    : "${TEMPORAL_NAMESPACE:?set TEMPORAL_NAMESPACE (e.g. in .env)}"
    : "${TEMPORAL_ADDRESS:?set TEMPORAL_ADDRESS (e.g. in .env)}"
    source scripts/env.sh
    TEMPORAL_API_KEY="$(az keyvault secret show --vault-name "$KEY_VAULT_NAME" -n temporal-api-key --query value -o tsv)"
    export TEMPORAL_API_KEY
    exec npx tsx "$PATTERN"
    ;;
  stop)
    if pkill -INT -f "$PATTERN"; then echo "Worker stopped."; else echo "No worker running."; fi
    ;;
  *)
    echo "usage: $0 start|stop" >&2
    exit 2
    ;;
esac
