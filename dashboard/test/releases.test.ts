// The dashboard's reads and approvals against a local Temporal server and the real workflow, with
// fake activities. Covers the worker-offline fallback (design D9).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ApplicationFailure } from '@temporalio/common';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import {
  SA_AWAITING_APPROVAL,
  SA_COMMIT,
  SA_SERVICE,
  SA_STAGE,
  type ReleaseInput,
} from '../../orchestrator/src/shared';
import { fakeActivities } from '../../orchestrator/test/fakes';
import type { ReleaseActivities } from '../../orchestrator/src/worker';
import { Releases } from '../src/releases';

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundleWithSourceMap;
let seq = 0;

before(async () => {
  env = await TestWorkflowEnvironment.createLocal({
    server: { searchAttributes: [SA_SERVICE, SA_COMMIT, SA_STAGE, SA_AWAITING_APPROVAL] },
  });
  bundle = await bundleWorkflowCode({ workflowsPath: require.resolve('../../orchestrator/src/workflows') });
});

after(async () => {
  await env?.teardown();
});

function release() {
  seq += 1;
  const commitSha = `${seq.toString(16).padStart(7, '0')}${'0'.repeat(33)}`;
  const input: ReleaseInput = {
    service: 'service',
    commitSha,
    repoUrl: 'https://github.com/example/repo.git',
    author: 'alice',
    config: { approvalTimeout: '1 minute', watchWindowSeconds: 1, healthCheckIntervalSeconds: 1 },
  };
  return { id: `release-dash-${seq}-${Date.now()}`, taskQueue: `dash-${seq}`, input };
}

async function start(r: ReturnType<typeof release>) {
  return env.client.workflow.start('releasePipeline', {
    taskQueue: r.taskQueue,
    workflowId: r.id,
    args: [r.input],
    typedSearchAttributes: [
      { key: SA_SERVICE, value: r.input.service },
      { key: SA_COMMIT, value: r.input.commitSha },
      { key: SA_STAGE, value: 'build' },
      { key: SA_AWAITING_APPROVAL, value: false },
    ],
  });
}

function worker(taskQueue: string, overrides: Partial<ReleaseActivities> = {}) {
  return Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle: bundle,
    activities: fakeActivities([], overrides),
  });
}

async function waitFor(pred: () => Promise<boolean>, label: string, timeoutMs = 20_000) {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

test('with no worker, the view falls back to the server record and marks the worker offline', async () => {
  const r = release();
  await start(r);
  const releases = new Releases(env.client, { queryTimeoutMs: 1000 });

  const t0 = Date.now();
  const view = await releases.get(r.id);
  assert.ok(Date.now() - t0 < 5000, 'offline is detected within 5 seconds');
  assert.equal(view.worker, 'offline');
  assert.equal(view.source, 'server');
  assert.equal(view.stages.build.status, 'running');
  assert.equal(view.stages.scan.status, 'pending');
  await env.client.workflow.getHandle(r.id).terminate('test done');
});

test('with a worker: live state, approval validator errors, self-approval, then a cached view once closed', async () => {
  const r = release();
  const handle = await start(r);
  const releases = new Releases(env.client, { queryTimeoutMs: 2000 });
  const w = await worker(r.taskQueue);

  await w.runUntil(async () => {
    await waitFor(async () => (await releases.get(r.id)).state?.approval.awaiting === true, 'approval gate');
    const view = await releases.get(r.id);
    assert.equal(view.worker, 'online');
    assert.equal(view.source, 'live');
    assert.equal(view.stages.approval.status, 'running');

    const listed = (await releases.list()).find((x) => x.id === r.id);
    assert.ok(listed, 'the release is listed');
    await waitFor(
      async () => (await releases.list()).find((x) => x.id === r.id)?.awaitingApproval === true,
      'listed as awaiting',
    );

    const invalid = await releases.decide(r.id, { reviewer: '', decision: 'approve' });
    assert.deepEqual(invalid, { ok: false, error: 'A reviewer is required' });
    assert.equal((await releases.get(r.id)).state?.approval.awaiting, true, 'still waiting');

    // The author can approve their own release.
    assert.deepEqual(await releases.decide(r.id, { reviewer: 'alice', decision: 'approve' }), { ok: true });
    await handle.result();
    assert.equal((await releases.get(r.id)).outcome?.status, 'succeeded'); // caches the closed state
  });

  // The worker is gone; the closed release still shows its full state from the cache.
  const view = await releases.get(r.id);
  assert.equal(view.worker, 'offline');
  assert.equal(view.source, 'cached');
  assert.equal(view.stages['prod-rollout'].status, 'succeeded');
});

test('a failed release seen only after the worker is gone shows where it failed', async () => {
  const r = release();
  const handle = await start(r);
  const w = await worker(r.taskQueue, {
    awaitBuild: async () => {
      throw ApplicationFailure.nonRetryable('Build failed (exit 1): error TS2322', 'BuildFailed');
    },
  });
  await w.runUntil(handle.result().catch(() => undefined));

  const view = await new Releases(env.client, { queryTimeoutMs: 1000 }).get(r.id);
  assert.equal(view.source, 'server');
  assert.equal(view.outcome?.status, 'failed');
  assert.equal(view.stages.build.status, 'failed');
  assert.match(view.stages.build.detail ?? '', /error TS2322/);
  assert.equal(view.stages.scan.status, 'skipped');
});

test('an approval sent with no worker running reports that no worker answered', async () => {
  const r = release();
  await start(r);
  const releases = new Releases(env.client, { queryTimeoutMs: 500, updateTimeoutMs: 1500 });
  const result = await releases.decide(r.id, { reviewer: 'bob', decision: 'approve' });
  assert.equal(result.ok, false);
  await env.client.workflow.getHandle(r.id).terminate('test done');
});
