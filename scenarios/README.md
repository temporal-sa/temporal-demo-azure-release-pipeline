# Demo scenarios

Each scenario is a PR against `main`. `banner` is generated (a new message each run); the failure scenarios are
prepared patches (`<name>.patch`) to `service/`. Open one with:

```bash
scripts/scenario.sh <name>           # open the PR
scripts/scenario.sh <name> --merge   # open and merge it, which starts a release
scripts/scenario.sh revert <name>    # after a failure beat: revert it on main, without starting a release
```

A merged failure scenario leaves `main` broken, so every later release would fail too. Revert it after the beat. The
revert PR is titled `... [no release]`, and the release job skips commits with that marker, because production never
kept the change.

The PR titles and descriptions (`<name>.md`) read like ordinary changes, so the room sees a normal PR.

| Scenario        | What happens in the pipeline                                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `banner`        | Happy path: the new banner reaches production.                                                                                                                               |
| `broken-build`  | The image build fails (TypeScript compile error); the build server is still torn down.                                                                                       |
| `failing-check` | Builds and deploys to staging; the staging integration check (`/api/greeting?name=release-check`) gets HTTP 500 and the release stops before approval.                       |
| `bad-change`    | Passes unit tests, staging checks and approval. In production the `fast-cache` flag (set only on the prod app) makes `/health` fail, so the canary rolls back automatically. |
| `worker-bug`    | Changes orchestrator code, not the service: injects a bug into the staging-check activity so the step keeps retrying until a fixed worker is deployed (fix forward).         |

`worker-bug` is applied to the running worker's code, not opened as a PR:

```bash
git apply scenarios/worker-bug.patch && scripts/worker.sh start      # buggy worker; merge a banner PR
# ...the release keeps retrying at staging checks...
git apply -R scenarios/worker-bug.patch && scripts/worker.sh start   # fixed worker; the release continues, no rebuild
```

`scripts/verify-scenarios.sh` checks that each patch still applies and behaves as described.
