// Test doubles for the release activities. Each call is recorded so tests can assert on order and counts.
import { Context } from '@temporalio/activity';
import type { ReleaseActivities } from '../src/worker';

export interface Call {
  name: keyof ReleaseActivities;
  args: unknown;
}

export function fakeActivities(calls: Call[], overrides: Partial<ReleaseActivities> = {}): ReleaseActivities {
  const defaults: ReleaseActivities = {
    createBuildServer: async ({ name }) => ({ name }),
    awaitBuild: async () => ({ logTail: 'build ok' }),
    resolveDigest: async () => ({
      imageRef: 'registry.example/demo-service@sha256:abc123',
      digest: 'sha256:abc123',
    }),
    teardownBuildServer: async ({ name }) => ({ name, result: 'deleted' }),
    scanImage: async () => ({ summary: '0 critical, 0 high' }),
    signImage: async ({ imageRef }) => ({
      imageRef,
      keyId: 'https://kv.example/certificates/release-signing',
      signatureFormat: 'cose',
      message: `Successfully signed ${imageRef}`,
    }),
    verifyImage: async ({ imageRef }) => ({
      imageRef,
      verified: true,
      message: `Successfully verified signature for ${imageRef}`,
    }),
    deployStaging: async ({ revisionSuffix }) => ({ revisionName: `staging--${revisionSuffix}` }),
    awaitRevisionReady: async ({ app, revisionName }) => ({
      revisionName,
      revisionFqdn: `${revisionName}.apps.example`,
      appUrl: `https://${app}.apps.example`,
    }),
    runChecks: async () => [
      { name: 'health', passed: true, detail: '200' },
      { name: 'greeting', passed: true, detail: '200' },
    ],
    getActiveProdRevision: async () => ({ revisionName: 'prod--previous' }),
    createProdRevision: async ({ revisionSuffix }) => ({ revisionName: `prod--${revisionSuffix}` }),
    setTraffic: async ({ weights }) => ({ app: 'prod', traffic: weights.filter((w) => w.weight > 0) }),
    watchHealth: async () => ({ checks: 4, failures: 0, consecutiveFailures: 0 }),
    deactivateRevision: async ({ revisionName }) => ({ revisionName, result: 'deactivated' }),
  };
  const impl = { ...defaults, ...overrides };
  return Object.fromEntries(
    Object.entries(impl).map(([name, fn]) => [
      name,
      async (args: unknown) => {
        calls.push({ name: name as keyof ReleaseActivities, args });
        return (fn as (a: unknown) => Promise<unknown>)(args);
      },
    ]),
  ) as unknown as ReleaseActivities;
}

/** An activity body that heartbeats until it is cancelled (or the test ends). */
export async function hangUntilCancelled(): Promise<never> {
  const ctx = Context.current();
  for (;;) {
    ctx.heartbeat();
    await ctx.sleep(200); // rejects with CancelledFailure when the activity is cancelled
  }
}

export function namesOf(calls: Call[]): string[] {
  return calls.map((c) => c.name);
}
