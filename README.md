# temporal-demo-azure-release-pipeline

A Temporal demo that takes a pull request from merge to production on Azure Container Apps:

- a GitHub Actions job starts one release workflow per merged commit
- the workflow builds the image on an ephemeral Azure Container Instances build server and always tears it down
- the image is scanned, signed and verified, deployed to staging, and checked
- a lightweight human approval gate waits (for hours or days if needed)
- production rolls out progressively (10% → 50% → 100%) with automatic rollback on failed health checks

Workers run in Azure and connect to Temporal Cloud.

> Work in progress. Setup and runbook docs are added as each part lands.

## Repository layout

| Path            | What                                                   |
| --------------- | ------------------------------------------------------ |
| `service/`      | The demo HTTP service being released                   |
| `orchestrator/` | Temporal workflows, activities and worker (TypeScript) |
| `dashboard/`    | Local presenter dashboard                              |
| `infra/`        | Terraform for the one-time Azure landing zone          |
| `scenarios/`    | Prepared changes that drive each demo scenario         |
| `scripts/`      | Bootstrap, worker, scenario and safety scripts         |

## Development

Requires Node.js 22 (`.nvmrc`).

```bash
npm ci
npm run typecheck
npm run lint
npm test
```

### Generic-content check

The repo must not contain customer or participant names. `scripts/check-generic.sh` fails if any term
from a local, git-ignored `.generic-terms` file appears in the repo. Copy `.generic-terms.example` to
`.generic-terms` and fill it in. In CI the list comes from the `GENERIC_TERMS` repository secret.

All `@temporalio/*` packages are pinned to exactly `1.27.0`.
