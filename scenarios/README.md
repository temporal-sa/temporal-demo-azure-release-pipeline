# Demo scenarios

Each `*.patch` is a prepared change to `service/`. Open it as a PR with:

```bash
scripts/scenario.sh <name>           # open the PR
scripts/scenario.sh <name> --merge   # open and merge it, which starts a release
```

The PR titles and descriptions (`<name>.md`) read like ordinary changes, so the room sees a normal PR.

| Scenario        | What happens in the pipeline                                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `banner`        | Happy path: the new banner reaches production.                                                                                                                               |
| `broken-build`  | The image build fails (TypeScript compile error); the build server is still torn down.                                                                                       |
| `failing-check` | Builds and deploys to staging; the staging integration check (`/api/greeting?name=release-check`) gets HTTP 500 and the release stops before approval.                       |
| `bad-change`    | Passes unit tests, staging checks and approval. In production the `fast-cache` flag (set only on the prod app) makes `/health` fail, so the canary rolls back automatically. |
| `worker-bug`    | Changes orchestrator code, not the service: injects a bug into the staging-check activity so the step keeps retrying until a fixed worker is deployed (fix forward).         |

`scripts/verify-scenarios.sh` checks that each service patch still applies and behaves as described.
