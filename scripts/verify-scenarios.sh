#!/usr/bin/env bash
# Applies each scenario patch to a clean copy of service/ and checks it produces the intended outcome.
# Leaves the working tree unchanged.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! git diff --quiet -- service orchestrator/src; then
  echo "verify-scenarios: service/ or orchestrator/src has uncommitted changes; commit or stash them first." >&2
  exit 2
fi
trap 'git checkout -q -- service orchestrator/src' EXIT

# Prints the HTTP status the service returns for $P, with APP_ENV=$E and FEATURE_FLAGS=$F.
status_of() {
  (cd service && E="$1" F="${2:-}" P="$3" node --import tsx -e "
    const { createApp } = require('./src/app');
    const { loadConfig } = require('./src/config');
    const s = createApp(loadConfig({ APP_ENV: process.env.E, FEATURE_FLAGS: process.env.F })).listen(0, async () => {
      const r = await fetch('http://127.0.0.1:' + s.address().port + process.env.P);
      console.log(r.status);
      s.close();
    });")
}
unit_tests() { (cd service && npm test --silent >/dev/null 2>&1); }
compiles() { (cd service && npx tsc -p tsconfig.build.json --noEmit >/dev/null 2>&1); }

failures=0
check() { # name, description, condition
  git checkout -q -- service orchestrator/src
  if ! git apply "scenarios/$1.patch"; then
    echo "FAIL $1: patch does not apply"; failures=$((failures + 1)); return
  fi
  if eval "$3"; then echo "ok   $1: $2"; else echo "FAIL $1: $2"; failures=$((failures + 1)); fi
}

check banner "visible banner change; builds and unit tests pass" \
  'grep -q "freshly merged" service/src/banner.ts && compiles && unit_tests'
check broken-build "image build fails (TypeScript compile error)" \
  '! compiles'
check failing-check "unit tests pass; staging integration check gets HTTP 500" \
  'unit_tests && [ "$(status_of staging "" "/api/greeting?name=release-check")" = 500 ]'
check bad-change "unit tests and staging health pass; prod health (fast-cache flag) fails" \
  'unit_tests && [ "$(status_of staging "" /health)" = 200 ] && [ "$(status_of prod fast-cache /health)" = 500 ]'

# Runs the staging-check activity against a stubbed healthy service; prints the error class it throws, or "ok".
staging_checks_outcome() {
  (cd orchestrator && node --import tsx -e "
    const { createDeployActivities } = require('./src/activities/deploy');
    const { MockActivityEnvironment } = require('@temporalio/testing');
    const fetchFn = async (url) => new Response(JSON.stringify(url.includes('greeting') ? { greeting: 'Hello, release-check!' } : { ok: true }), { status: 200 });
    const a = createDeployActivities({ cfg: {}, apps: {}, fetchFn });
    new MockActivityEnvironment().run(a.runChecks, { baseUrl: 'http://stub' })
      .then((r) => console.log(r.every((c) => c.passed) ? 'ok' : 'failed-check'), (e) => console.log(e.constructor.name));" 2>/dev/null)
}

check worker-bug "staging-check activity throws a retryable TypeError against a healthy service" \
  '[ "$(staging_checks_outcome)" = TypeError ]'

git checkout -q -- service orchestrator/src
if [ "$(staging_checks_outcome)" = ok ]; then echo "ok   (baseline): staging checks pass without the worker bug"; else
  echo "FAIL (baseline): staging checks should pass without the worker bug"; failures=$((failures + 1)); fi

exit $failures
