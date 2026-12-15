#!/usr/bin/env bash
# Run the presenter dashboard on http://localhost:4000 (design D9).
# Needs: the local Temporal server, and az login for the traffic split and build-server count.
# Optional .env overrides TEMPORAL_ADDRESS / TEMPORAL_NAMESPACE / TEMPORAL_API_KEY / DASHBOARD_PORT.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -f .env ]; then set -a; source .env; set +a; fi
# Without Terraform outputs the dashboard still runs; it just hides the Azure panels.
source scripts/env.sh || echo "Azure env not loaded (terraform outputs unavailable)."
exec npx tsx dashboard/src/server.ts
