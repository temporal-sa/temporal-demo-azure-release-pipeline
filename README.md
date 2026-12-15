# temporal-demo-azure-release-pipeline

A Temporal demo that takes a pull request from merge to production on Azure Container Apps:

- a GitHub Actions job starts one release workflow per merged commit
- the workflow builds the image on an ephemeral Azure Container Instances build server and always tears it down
- the image is scanned, signed and verified, deployed to staging, and checked
- a lightweight human approval gate waits (for hours or days if needed)
- production rolls out progressively (10% → 50% → 100%) with automatic rollback on failed health checks

The Temporal server (local dev server), the worker and the release trigger (a self-hosted Actions runner) run on the
presenter's machine, using the presenter's Azure login. Every long-lived Azure
resource is managed by Terraform (`infra/`). Every short-lived one (build servers, Container App revisions, traffic
splits) is created and removed by the release workflow.

> Work in progress. Setup and runbook docs are added as each part lands.

## Repository layout

| Path            | What                                                   |
| --------------- | ------------------------------------------------------ |
| `service/`      | The demo HTTP service being released                   |
| `orchestrator/` | Temporal workflows, activities and worker (TypeScript) |
| `dashboard/`    | Local presenter dashboard                              |
| `infra/`        | Terraform for the long-lived Azure resources           |
| `supply-chain/` | Notation trust policy template                         |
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

All `@temporalio/*` packages are pinned to exactly `1.27.0`.

## Azure setup

Needs an Azure subscription where you have **Contributor**. No role assignments are created, so you don't need Owner.
Everything runs in `westus2`.

```bash
az login
cp infra/terraform.tfvars.example infra/terraform.tfvars   # set subscription_id
terraform -chdir=infra init
terraform -chdir=infra apply
scripts/mirror-base-image.sh     # copy the Node base image into the demo registry (needs Docker)
scripts/setup-notation.sh        # trust the signing certificate on this machine
```

Terraform state is local and git-ignored (`infra/terraform.tfstate`). It holds the apps' pull-only registry token, so
treat it as a secret.

Tear everything down with `terraform -chdir=infra destroy`. This also removes any build server a release left behind.

## Worker prerequisites

The worker shells out to the supply-chain tools, and refuses to start if they are missing:

| Tool                            | Tested version | Install (macOS)                                                                                                                                                                                                              |
| ------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trivy`                         | 0.76.2         | `brew install trivy`                                                                                                                                                                                                         |
| `notation`                      | 1.3.2          | `brew install notation`                                                                                                                                                                                                      |
| Notation Azure Key Vault plugin | 1.2.1          | `notation plugin install --url https://github.com/Azure/notation-azure-kv/releases/download/v1.2.1/notation-azure-kv_1.2.1_darwin_arm64.tar.gz --sha256sum bf6e07fdf309c194c99870c8a2a326fa14f9f7572fcf61948d1fcb3249ab3285` |
| Notation trust policy           | n/a            | `scripts/setup-notation.sh` (replaces this machine's notation trust policy)                                                                                                                                                  |

## Running it

Three foreground processes, one terminal each:

```bash
scripts/temporal.sh start     # local Temporal server; Web UI at http://localhost:8233
scripts/worker.sh start       # the release worker; Ctrl-C (or scripts/worker.sh stop) kills it
scripts/runner.sh start       # the self-hosted Actions runner that starts a release per merge
scripts/dashboard.sh          # optional: the presenter dashboard at http://localhost:4000 (or npm run dashboard)
```

Register the runner once with `scripts/runner.sh setup` (needs `gh auth login` with admin on the repo). Because the
repo is public, run the runner only while presenting or rehearsing, and keep the repo setting that requires approval
before workflows run for outside contributors' PRs. The release job only runs on pushes to `main`.

To start a release by hand (the same script the runner uses):

```bash
npx tsx orchestrator/src/start-release.ts --sha <full-commit-sha> --author <github-login> --profile stage
```

Approve or reject a release waiting at the gate:

```bash
temporal workflow list --query 'AwaitingApproval = true'
temporal workflow query -w <workflow-id> --name releaseState
temporal workflow update execute -w <workflow-id> --name approveRelease \
  --input '{"reviewer":"<login>","decision":"approve","reason":"looks good"}'
```

The validator refuses a decision without a reviewer, or one sent when the release isn't waiting for approval; the call
returns the error and the release keeps waiting. The change's author may approve it (the demo is usually run by one
person).

### Dashboard

`scripts/dashboard.sh` serves a local page (bound to localhost) for presenting:

- the recent releases and, for the selected one, its stages with timings, links to the Temporal UI, staging and prod
- **worker online/OFFLINE**: the stages come from the worker's `releaseState` query. When no worker answers within 2s
  the page says so and keeps showing progress from the Temporal service's own record (the `ReleaseStage` search
  attribute and the step waiting for a worker), which is the kill-the-worker beat
- an approval card with Approve/Reject as a named reviewer; validator errors (such as a missing reviewer) are shown
- prod's live traffic split and the number of build servers that exist right now, read from Azure with your `az login`
- **Ship a banner change**: runs `scripts/scenario.sh banner --merge`, which opens and merges a PR that sets the banner
  to the current time, so a new release starts from the merge. It needs `gh auth login`.

It reads the same `.env` as the worker. `DASHBOARD_PORT` changes the port and `TEMPORAL_UI_URL` the Temporal UI
links. Without Terraform outputs it still runs, without the Azure panels.

### Checking the Azure activities by hand

These scripts run the real activities outside a workflow. Each one cleans up what it creates.

```bash
source scripts/env.sh
npx tsx orchestrator/scripts/try-build.ts <commitSha> [refs/heads/<branch>]   # ACI build -> ACR, then teardown
npx tsx orchestrator/scripts/try-supply-chain.ts <image@sha256:...>          # scan, sign, verify
npx tsx orchestrator/scripts/try-deploy.ts staging|prod|rollback <image@sha256:...> <shortSha>
```
