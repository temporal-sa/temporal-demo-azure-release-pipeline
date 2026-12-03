#!/usr/bin/env bash
# Local Temporal dev server for the demo, with the release search attributes registered and
# history persisted to .temporal/ so releases survive a server restart.
#   scripts/temporal.sh start   # foreground; Web UI at http://localhost:8233
#   scripts/temporal.sh reset   # delete local history (stop the server first)
set -euo pipefail
cd "$(dirname "$0")/.."
DB=.temporal/dev.db

case "${1:-start}" in
  start)
    mkdir -p .temporal
    exec temporal server start-dev \
      --db-filename "$DB" \
      --ui-port 8233 \
      --search-attribute ReleaseService=Keyword \
      --search-attribute ReleaseCommit=Keyword \
      --search-attribute ReleaseStage=Keyword \
      --search-attribute AwaitingApproval=Bool
    ;;
  reset)
    rm -f "$DB" && echo "Local Temporal history deleted."
    ;;
  *)
    echo "usage: $0 start|reset" >&2
    exit 2
    ;;
esac
