#!/usr/bin/env bash
# Run the release worker on this machine (design D8).
#   scripts/worker.sh start   # foreground; Ctrl-C is the "kill the worker" beat
#   scripts/worker.sh stop    # stop a worker started in another terminal
# Needs: az login, and the local Temporal server (scripts/temporal.sh start). Optional .env
# overrides TEMPORAL_ADDRESS / TEMPORAL_NAMESPACE / TEMPORAL_API_KEY (see .env.example).
set -euo pipefail
cd "$(dirname "$0")/.."
PATTERN='orchestrator/src/worker.ts'

case "${1:-start}" in
  start)
    if [ -f .env ]; then set -a; source .env; set +a; fi
    source scripts/env.sh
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
