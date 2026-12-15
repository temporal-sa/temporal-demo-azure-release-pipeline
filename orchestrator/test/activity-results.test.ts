// Activities with no natural output still return a small result, so the Temporal UI shows what
// each step did instead of null.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockActivityEnvironment } from '@temporalio/testing';
import { createBuildActivities } from '../src/activities/build';
import type { AzureConfig } from '../src/azure/config';

function teardownWith(deleteImpl: () => Promise<void>) {
  return createBuildActivities({
    cfg: { buildResourceGroup: 'rg-build' } as AzureConfig,
    credential: {} as never,
    aci: { containerGroups: { delete: deleteImpl } } as never,
  }).teardownBuildServer;
}

test('teardown reports a deleted build server', async () => {
  const r = await new MockActivityEnvironment().run(
    teardownWith(async () => undefined),
    { name: 'build-service-abc1234' },
  );
  assert.deepEqual(r, { name: 'build-service-abc1234', result: 'deleted' });
});

test('teardown of a build server that is already gone succeeds and says so', async () => {
  const r = await new MockActivityEnvironment().run(
    teardownWith(async () => Promise.reject(Object.assign(new Error('not found'), { statusCode: 404 }))),
    { name: 'build-service-abc1234' },
  );
  assert.deepEqual(r, { name: 'build-service-abc1234', result: 'already-gone' });
});
