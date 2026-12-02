# temporal-demo-azure-release-pipeline

A Temporal demo that takes a pull request from merge to production on Azure Container Apps:

- a GitHub Actions job starts one release workflow per merged commit
- the workflow builds the image on an ephemeral Azure Container Instances build server and always tears it down
- the image is scanned, signed and verified, deployed to staging, and checked
- a lightweight human approval gate waits (for hours or days if needed)
- production rolls out progressively (10% → 50% → 100%) with automatic rollback on failed health checks

Workers run on the presenter's machine, using the presenter's Azure login, and connect to Temporal Cloud. Every long-lived Azure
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

### Generic-content check

The repo must not contain customer or participant names. `scripts/check-generic.sh` fails if any term
from a local, git-ignored `.generic-terms` file appears in the repo. Copy `.generic-terms.example` to
`.generic-terms` and fill it in. In CI the list comes from the `GENERIC_TERMS` repository secret.

All `@temporalio/*` packages are pinned to exactly `1.27.0`.

## Azure setup

Needs an Azure subscription where you have **Contributor**. No role assignments are created, so you don't need Owner.
Everything runs in `westus2`, the closest Azure region to Temporal Cloud `aws-us-west-2`.

```bash
az login
cp infra/terraform.tfvars.example infra/terraform.tfvars   # set subscription_id
terraform -chdir=infra init
terraform -chdir=infra apply
scripts/mirror-base-image.sh     # copy the Node base image into the demo registry (needs Docker)
scripts/setup-notation.sh        # trust the signing certificate on this machine
```

Terraform state is local and git-ignored (`infra/terraform.tfstate`). It holds the apps' pull-only registry token, so
treat it as a secret. The Temporal API key is written to Key Vault as a write-only value and is never stored in state:

```bash
read -rs TF_VAR_temporal_api_key && export TF_VAR_temporal_api_key
terraform -chdir=infra apply -var temporal_api_key_version=1   # bump the version to rotate
```

Tear everything down with `terraform -chdir=infra destroy`. This also removes any build server a release left behind.

## Worker prerequisites

The worker shells out to the supply-chain tools, and refuses to start if they are missing:

| Tool                            | Tested version | Install (macOS)                                                                                                                                                                                                              |
| ------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trivy`                         | 0.76.2         | `brew install trivy`                                                                                                                                                                                                         |
| `notation`                      | 1.3.2          | `brew install notation`                                                                                                                                                                                                      |
| Notation Azure Key Vault plugin | 1.2.1          | `notation plugin install --url https://github.com/Azure/notation-azure-kv/releases/download/v1.2.1/notation-azure-kv_1.2.1_darwin_arm64.tar.gz --sha256sum bf6e07fdf309c194c99870c8a2a326fa14f9f7572fcf61948d1fcb3249ab3285` |
| Notation trust policy           | n/a            | `scripts/setup-notation.sh` (replaces this machine's notation trust policy)                                                                                                                                                  |

Then run the worker:

```bash
cp .env.example .env          # set TEMPORAL_NAMESPACE and TEMPORAL_ADDRESS
scripts/worker.sh start       # Ctrl-C (or scripts/worker.sh stop) kills it
```

### Checking the Azure activities by hand

These scripts run the real activities outside a workflow. Each one cleans up what it creates.

```bash
source scripts/env.sh
npx tsx orchestrator/scripts/try-build.ts <commitSha> [refs/heads/<branch>]   # ACI build -> ACR, then teardown
npx tsx orchestrator/scripts/try-supply-chain.ts <image@sha256:...>          # scan, sign, verify
npx tsx orchestrator/scripts/try-deploy.ts staging|prod|rollback <image@sha256:...> <shortSha>
```
