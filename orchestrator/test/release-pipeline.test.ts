import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { WorkflowFailedError, WorkflowUpdateFailedError, type WorkflowHandle } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import type { ReleaseActivities } from '../src/worker';
import {
  SA_AWAITING_APPROVAL,
  SA_COMMIT,
  SA_SERVICE,
  SA_STAGE,
  type ReleaseConfig,
  type ReleaseInput,
  type ReleaseResult,
} from '../src/shared';
import { approveReleaseUpdate, releaseStateQuery } from '../src/workflows/definitions';
import { buildServerName, releasePipeline } from '../src/workflows/release-pipeline';
import { createBuildActivities } from '../src/activities/build';
import type { AzureConfig } from '../src/azure/config';
import { fakeActivities, hangUntilCancelled, namesOf, type Call } from './fakes';
import { findSecretsInHistory } from './history-secrets';

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundleWithSourceMap;
let seq = 0;

before(async () => {
  env = await TestWorkflowEnvironment.createLocal({
    server: { searchAttributes: [SA_SERVICE, SA_COMMIT, SA_STAGE, SA_AWAITING_APPROVAL] },
  });
  bundle = await bundleWorkflowCode({ workflowsPath: require.resolve('../src/workflows') });
});

after(async () => {
  await env?.teardown();
});

/** Short timings; approval is auto-decided by tests that need it. */
const fastConfig: Partial<ReleaseConfig> = {
  watchWindowSeconds: 1,
  healthCheckIntervalSeconds: 1,
  approvalTimeout: '30 seconds',
  buildTimeoutSeconds: 60,
};

function newRelease(config: Partial<ReleaseConfig> = {}): {
  input: ReleaseInput;
  taskQueue: string;
  id: string;
} {
  seq += 1;
  const commitSha = `${seq.toString(16).padStart(7, '0')}deadbeef`;
  return {
    taskQueue: `test-${seq}`,
    id: `release-test-${seq}-${Date.now()}`,
    input: {
      service: 'demo-service',
      commitSha,
      repoUrl: 'https://github.com/example/repo.git',
      author: 'alice',
      config: { ...fastConfig, ...config },
    },
  };
}

function makeWorker(taskQueue: string, activities: ReleaseActivities): Promise<Worker> {
  return Worker.create({ connection: env.nativeConnection, taskQueue, workflowBundle: bundle, activities });
}

async function waitFor(pred: () => boolean | Promise<boolean>, label: string, timeoutMs = 30_000) {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function start(r: ReturnType<typeof newRelease>): Promise<WorkflowHandle<typeof releasePipeline>> {
  return env.client.workflow.start(releasePipeline, {
    workflowId: r.id,
    taskQueue: r.taskQueue,
    args: [r.input],
  });
}

/** Approves as soon as the release reaches the approval gate. */
async function approveWhenWaiting(handle: WorkflowHandle, reviewer = 'bob') {
  await waitFor(
    async () => (await handle.query(releaseStateQuery)).approval.awaiting,
    'release awaiting approval',
  );
  return handle.executeUpdate(approveReleaseUpdate, { args: [{ reviewer, decision: 'approve' }] });
}

async function failureOf(handle: WorkflowHandle): Promise<WorkflowFailedError> {
  try {
    await handle.result();
  } catch (err) {
    assert.ok(err instanceof WorkflowFailedError, `expected WorkflowFailedError, got ${err}`);
    return err;
  }
  assert.fail('expected the release to fail');
}

const DEPLOY_ACTIVITIES = ['deployStaging', 'createProdRevision', 'setTraffic'];

describe('happy path', () => {
  it('runs staging checks against the new revision, not the shared app URL', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls));
    await worker.runUntil(async () => {
      const handle = await start(r);
      await approveWhenWaiting(handle);
      await handle.result();
    });
    // The fakes name the staging revision staging--<sha7> and give it <revision>.apps.example.
    const checks = calls.find((c) => c.name === 'runChecks')!;
    assert.deepEqual(checks.args, {
      baseUrl: `https://staging--${r.input.commitSha.slice(0, 7)}.apps.example`,
    });
  });

  it('runs every stage in order and rolls out 10/50/100', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls));
    const result: ReleaseResult = await worker.runUntil(async () => {
      const handle = await start(r);
      await approveWhenWaiting(handle);
      return handle.result();
    });

    assert.equal(result.outcome.status, 'succeeded');
    assert.equal(result.imageRef, 'registry.example/demo-service@sha256:abc123');
    assert.deepEqual(namesOf(calls), [
      'createBuildServer',
      'awaitBuild',
      'resolveDigest',
      'teardownBuildServer',
      'scanImage',
      'signImage',
      'verifyImage',
      'deployStaging',
      'awaitRevisionReady',
      'runChecks',
      'verifyImage',
      'getActiveProdRevision',
      'createProdRevision',
      'awaitRevisionReady',
      'setTraffic',
      'watchHealth',
      'setTraffic',
      'watchHealth',
      'setTraffic',
      'deactivateRevision',
    ]);
    const weights = calls
      .filter((c) => c.name === 'setTraffic')
      .map((c) => (c.args as { weights: { weight: number }[] }).weights[0].weight);
    assert.deepEqual(weights, [10, 50, 100]);
    assert.deepEqual(calls.at(-1)!.args, { revisionName: 'prod--previous' });

    const handle = env.client.workflow.getHandle(r.id);
    const desc = await handle.describe();
    assert.equal(desc.typedSearchAttributes.get(SA_STAGE), 'succeeded');
    assert.equal(desc.typedSearchAttributes.get(SA_SERVICE), 'demo-service');
    assert.equal(desc.typedSearchAttributes.get(SA_AWAITING_APPROVAL), false);

    // Activity inputs and outputs, query results and update payloads carry no credentials.
    assert.deepEqual(findSecretsInHistory(await handle.fetchHistory()), []);
  });

  it('flags credential-shaped payloads (self-test of the history scanner)', () => {
    const payload = (obj: unknown) => ({
      metadata: { encoding: Buffer.from('json/plain') },
      data: Buffer.from(JSON.stringify(obj)),
    });
    const history = {
      events: [
        {
          activityTaskCompletedEventAttributes: { result: { payloads: [payload({ acrRefreshToken: 'x' })] } },
        },
        {
          activityTaskScheduledEventAttributes: {
            input: { payloads: [payload({ h: 'Bearer abcdefghijklmnop' })] },
          },
        },
      ],
    };
    assert.equal(findSecretsInHistory(history).length, 2);
  });

  it('deploys the digest, never a tag, to staging and prod', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls));
    await worker.runUntil(async () => {
      const handle = await start(r);
      await approveWhenWaiting(handle);
      await handle.result();
    });
    for (const name of ['deployStaging', 'createProdRevision']) {
      const args = calls.find((c) => c.name === name)!.args as { imageRef: string };
      assert.match(args.imageRef, /@sha256:/);
    }
  });

  it('sends a first release straight to 100% after a health check', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(
      r.taskQueue,
      fakeActivities(calls, { getActiveProdRevision: async () => null }),
    );
    const result = await worker.runUntil(async () => {
      const handle = await start(r);
      await approveWhenWaiting(handle);
      return handle.result();
    });
    assert.equal(result.outcome.status, 'succeeded');
    const traffic = calls.filter((c) => c.name === 'setTraffic').map((c) => c.args);
    assert.deepEqual(traffic, [
      { weights: [{ revisionName: `prod--${r.input.commitSha.slice(0, 7)}`, weight: 100 }] },
    ]);
    assert.ok(!namesOf(calls).includes('deactivateRevision'));
  });
});

describe('ephemeral build', () => {
  it('names the build server deterministically', () => {
    assert.equal(buildServerName('Demo_Service', 'ABCDEF1234'), 'build-demo-service-abcdef1');
  });

  it('tears the build server down when the build fails, and deploys nothing', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(
      r.taskQueue,
      fakeActivities(calls, {
        awaitBuild: async () => {
          throw ApplicationFailure.nonRetryable(
            'error TS2322: Type "string" is not assignable',
            'BuildFailed',
          );
        },
      }),
    );
    const [err, state] = await worker.runUntil(async () => {
      const handle = await start(r);
      return [await failureOf(handle), await handle.query(releaseStateQuery)] as const;
    });
    assert.match(String(err.cause?.message), /Release failed at build: error TS2322/);
    assert.deepEqual(namesOf(calls), ['createBuildServer', 'awaitBuild', 'teardownBuildServer']);
    assert.equal(state.outcome?.status, 'failed');
    assert.equal(state.outcome?.stage, 'build');
    assert.equal(state.build.state, 'failed');
  });

  it('tears the build server down when the release is cancelled mid-build', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls, { awaitBuild: hangUntilCancelled }));
    await worker.runUntil(async () => {
      const handle = await start(r);
      await waitFor(() => namesOf(calls).includes('awaitBuild'), 'build running');
      await handle.cancel();
      await assert.rejects(handle.result(), (e: unknown) => e instanceof WorkflowFailedError);
    });
    assert.deepEqual(namesOf(calls), ['createBuildServer', 'awaitBuild', 'teardownBuildServer']);
    const desc = await env.client.workflow.getHandle(r.id).describe();
    assert.equal(desc.status.name, 'CANCELLED');
    assert.equal(desc.typedSearchAttributes.get(SA_STAGE), 'cancelled');
  });

  it('treats a build that exceeds the timeout as failed and tears it down', async () => {
    const calls: Call[] = [];
    const r = newRelease({ buildTimeoutSeconds: 3 });
    // The real awaitBuild, polling a build server that never finishes.
    const stuckAci = {
      containerGroups: {
        get: async () => ({
          containers: [{ name: 'builder', instanceView: { currentState: { state: 'Running' } } }],
        }),
      },
      containers: { listLogs: async () => ({ content: 'still building' }) },
    };
    const { awaitBuild } = createBuildActivities({
      cfg: { buildResourceGroup: 'rg-build' } as AzureConfig,
      credential: {} as never,
      aci: stuckAci as never,
      pollIntervalMs: 200,
    });
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls, { awaitBuild }));
    const err = await worker.runUntil(async () => failureOf(await start(r)));
    assert.match(String(err.cause?.message), /Release failed at build: Build timed out/);
    assert.equal(namesOf(calls).at(-1), 'teardownBuildServer');
    assert.equal(namesOf(calls).filter((n) => n === 'createBuildServer').length, 1);
  });

  it('survives losing the worker mid-build without creating a second build server', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    let buildMayFinish = false;
    const activities = fakeActivities(calls, {
      awaitBuild: async () => {
        if (!buildMayFinish) return hangUntilCancelled();
        return { logTail: 'ok' };
      },
    });

    const workerA = await makeWorker(r.taskQueue, activities);
    const runA = workerA.run();
    const handle = await start(r);
    await waitFor(() => namesOf(calls).includes('awaitBuild'), 'build running on worker A');
    workerA.shutdown();
    await runA;

    buildMayFinish = true;
    const workerB = await makeWorker(r.taskQueue, activities);
    const result = await workerB.runUntil(async () => {
      await approveWhenWaiting(handle);
      return handle.result();
    });

    assert.equal(result.outcome.status, 'succeeded');
    const names = namesOf(calls);
    assert.equal(names.filter((n) => n === 'createBuildServer').length, 1);
    assert.ok(names.filter((n) => n === 'awaitBuild').length >= 2, 'awaitBuild retried on worker B');
    assert.equal(names.filter((n) => n === 'teardownBuildServer').length, 1);
  });
});

describe('supply chain and staging', () => {
  it('stops before any deployment when the vulnerability gate fails', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(
      r.taskQueue,
      fakeActivities(calls, {
        scanImage: async () => {
          throw ApplicationFailure.nonRetryable(
            '1 critical: CVE-2099-0001 in openssl',
            'VulnerabilityGateFailed',
          );
        },
      }),
    );
    const err = await worker.runUntil(async () => failureOf(await start(r)));
    assert.match(String(err.cause?.message), /scan: 1 critical/);
    assert.equal(namesOf(calls).filter((n) => n === 'scanImage').length, 1, 'scan not retried');
    for (const name of DEPLOY_ACTIVITIES) assert.ok(!namesOf(calls).includes(name), `${name} not called`);
  });

  it('fails before approval when a staging check fails', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(
      r.taskQueue,
      fakeActivities(calls, {
        runChecks: async () => [
          { name: 'health', passed: true, detail: '200' },
          { name: 'greeting', passed: false, detail: 'expected 200, got 500' },
        ],
      }),
    );
    const [err, state] = await worker.runUntil(async () => {
      const handle = await start(r);
      return [await failureOf(handle), await handle.query(releaseStateQuery)] as const;
    });
    assert.match(String(err.cause?.message), /staging-checks: Staging check failed: greeting/);
    assert.equal(state.stages.approval.status, 'skipped');
    assert.ok(!namesOf(calls).includes('createProdRevision'));
  });

  it('retries transient staging errors without failing the release', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    let attempts = 0;
    const worker = await makeWorker(
      r.taskQueue,
      fakeActivities(calls, {
        runChecks: async () => {
          attempts += 1;
          if (attempts <= 2) throw new Error('connect ECONNRESET');
          return [{ name: 'health', passed: true, detail: '200' }];
        },
      }),
    );
    const result = await worker.runUntil(async () => {
      const handle = await start(r);
      await approveWhenWaiting(handle);
      return handle.result();
    });
    assert.equal(result.outcome.status, 'succeeded');
    assert.equal(attempts, 3);
  });
});

describe('approval gate', () => {
  it('is searchable and queryable while waiting, refuses invalid decisions, and lets the author approve', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls));
    await worker.runUntil(async () => {
      const handle = await start(r);
      await waitFor(async () => (await handle.query(releaseStateQuery)).approval.awaiting, 'awaiting');

      const desc = await handle.describe();
      assert.equal(desc.typedSearchAttributes.get(SA_AWAITING_APPROVAL), true);
      assert.equal(desc.typedSearchAttributes.get(SA_STAGE), 'approval');

      const state = await handle.query(releaseStateQuery);
      assert.equal(state.author, 'alice');
      assert.match(state.imageRef!, /@sha256:/);
      assert.equal(state.staging.url, 'https://staging.apps.example');
      assert.ok(state.staging.checks?.length);
      assert.ok(state.scanSummary);
      assert.ok(state.approval.deadline);
      assert.ok(!namesOf(calls).includes('createProdRevision'), 'prod untouched while waiting');

      await assert.rejects(
        handle.executeUpdate(approveReleaseUpdate, { args: [{ reviewer: ' ', decision: 'approve' }] }),
        (e: unknown) =>
          e instanceof WorkflowUpdateFailedError && /reviewer is required/.test(String(e.cause?.message)),
      );
      assert.equal((await handle.query(releaseStateQuery)).approval.awaiting, true, 'still waiting');

      // Self-approval is allowed (a single presenter runs the demo).
      const approval = await handle.executeUpdate(approveReleaseUpdate, {
        args: [{ reviewer: 'alice', decision: 'approve' }],
      });
      assert.equal(approval.reviewer, 'alice');
      assert.equal((await handle.result()).outcome.status, 'succeeded');
    });

    // The refused decision never reached history as an accepted update.
    const history = await env.client.workflow.getHandle(r.id).fetchHistory();
    const accepted = history.events!.filter((e) => e.workflowExecutionUpdateAcceptedEventAttributes);
    assert.equal(accepted.length, 1);
  });

  it('refuses a decision while the release is not awaiting approval', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls, { awaitBuild: hangUntilCancelled }));
    await worker.runUntil(async () => {
      const handle = await start(r);
      await waitFor(() => namesOf(calls).includes('awaitBuild'), 'building');
      await assert.rejects(
        handle.executeUpdate(approveReleaseUpdate, { args: [{ reviewer: 'bob', decision: 'approve' }] }),
        (e: unknown) =>
          e instanceof WorkflowUpdateFailedError && /not awaiting approval/.test(String(e.cause?.message)),
      );
      await handle.cancel();
      await assert.rejects(handle.result());
    });
  });

  it('ends as rejected without touching production', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls));
    const result = await worker.runUntil(async () => {
      const handle = await start(r);
      await waitFor(async () => (await handle.query(releaseStateQuery)).approval.awaiting, 'awaiting');
      await handle.executeUpdate(approveReleaseUpdate, {
        args: [{ reviewer: 'bob', decision: 'reject', reason: 'wrong config' }],
      });
      return handle.result();
    });
    assert.deepEqual(result.outcome, { status: 'rejected', stage: 'approval', reason: 'wrong config' });
    assert.ok(!namesOf(calls).includes('getActiveProdRevision'));
  });

  it('expires when no decision arrives before the deadline', async () => {
    const calls: Call[] = [];
    const r = newRelease({ approvalTimeout: '2 seconds' });
    const worker = await makeWorker(r.taskQueue, fakeActivities(calls));
    const result = await worker.runUntil(async () => (await start(r)).result());
    assert.equal(result.outcome.status, 'expired');
    assert.ok(!namesOf(calls).includes('getActiveProdRevision'));
    const desc = await env.client.workflow.getHandle(r.id).describe();
    assert.equal(desc.typedSearchAttributes.get(SA_AWAITING_APPROVAL), false);
    assert.equal(desc.typedSearchAttributes.get(SA_STAGE), 'expired');
  });
});

describe('progressive delivery', () => {
  it('rolls back to the previous revision when the canary is unhealthy', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const worker = await makeWorker(
      r.taskQueue,
      fakeActivities(calls, {
        watchHealth: async () => {
          throw ApplicationFailure.nonRetryable('3 consecutive failed health checks (HTTP 500)', 'Unhealthy');
        },
      }),
    );
    const [err, state] = await worker.runUntil(async () => {
      const handle = await start(r);
      await approveWhenWaiting(handle);
      return [await failureOf(handle), await handle.query(releaseStateQuery)] as const;
    });
    assert.match(String(err.cause?.message), /prod-rollout: 3 consecutive failed health checks/);

    const newRev = `prod--${r.input.commitSha.slice(0, 7)}`;
    const traffic = calls.filter((c) => c.name === 'setTraffic').map((c) => c.args);
    assert.deepEqual(traffic, [
      {
        weights: [
          { revisionName: newRev, weight: 10 },
          { revisionName: 'prod--previous', weight: 90 },
        ],
      },
      { weights: [{ revisionName: 'prod--previous', weight: 100 }] },
    ]);
    assert.deepEqual(calls.at(-1), { name: 'deactivateRevision', args: { revisionName: newRev } });
    assert.equal(state.stages['prod-rollout'].status, 'rolled-back');
    assert.equal(state.prod.weight, 0);
  });

  it('finishes the rollback after losing the worker mid-rollback', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    let rollbackMayFinish = false;
    const activities = fakeActivities(calls, {
      watchHealth: async () => {
        throw ApplicationFailure.nonRetryable('unhealthy', 'Unhealthy');
      },
      deactivateRevision: async ({ revisionName }) => {
        if (!rollbackMayFinish) throw new Error('ARM throttled (429)');
        return { revisionName, result: 'deactivated' };
      },
    });

    const workerA = await makeWorker(r.taskQueue, activities);
    const runA = workerA.run();
    const handle = await start(r);
    await approveWhenWaiting(handle);
    await waitFor(() => namesOf(calls).includes('deactivateRevision'), 'rollback in progress on worker A');
    workerA.shutdown();
    await runA;

    rollbackMayFinish = true;
    const workerB = await makeWorker(r.taskQueue, activities);
    const [err, state] = await workerB.runUntil(
      async () => [await failureOf(handle), await handle.query(releaseStateQuery)] as const,
    );
    assert.match(String(err.cause?.message), /prod-rollout: unhealthy/);
    assert.deepEqual(calls.filter((c) => c.name === 'setTraffic').at(-1)!.args, {
      weights: [{ revisionName: 'prod--previous', weight: 100 }],
    });
    assert.equal(state.stages['prod-rollout'].status, 'rolled-back');
  });
});

describe('durability and fix forward', () => {
  it('resumes at the stage in progress after workers restart, without redoing earlier stages', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    let checksMayRun = false;
    const activities = fakeActivities(calls, {
      runChecks: async () => {
        if (!checksMayRun) return hangUntilCancelled();
        return [{ name: 'health', passed: true, detail: '200' }];
      },
    });
    const workerA = await makeWorker(r.taskQueue, activities);
    const runA = workerA.run();
    const handle = await start(r);
    await waitFor(() => namesOf(calls).includes('runChecks'), 'staging checks running on worker A');
    workerA.shutdown();
    await runA;

    checksMayRun = true;
    const workerB = await makeWorker(r.taskQueue, activities);
    const result = await workerB.runUntil(async () => {
      await approveWhenWaiting(handle);
      return handle.result();
    });
    assert.equal(result.outcome.status, 'succeeded');
    const names = namesOf(calls);
    for (const once of ['createBuildServer', 'scanImage', 'signImage', 'deployStaging']) {
      assert.equal(names.filter((n) => n === once).length, 1, `${once} ran exactly once`);
    }
  });

  it('keeps retrying a step broken by a worker bug, then continues once a fixed worker is deployed', async () => {
    const calls: Call[] = [];
    const r = newRelease();
    const buggy = fakeActivities(calls, {
      runChecks: async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'status')"); // DEMO BUG
      },
    });
    const workerA = await makeWorker(r.taskQueue, buggy);
    const runA = workerA.run();
    const handle = await start(r);
    await waitFor(() => namesOf(calls).filter((n) => n === 'runChecks').length >= 2, 'bug retried');
    const desc = await handle.describe();
    assert.equal(desc.status.name, 'RUNNING', 'release keeps running while the bug is retried');
    workerA.shutdown();
    await runA;

    const workerB = await makeWorker(r.taskQueue, fakeActivities(calls)); // the fixed worker
    const result = await workerB.runUntil(async () => {
      await approveWhenWaiting(handle);
      return handle.result();
    });
    assert.equal(result.outcome.status, 'succeeded');
    const names = namesOf(calls);
    assert.equal(names.filter((n) => n === 'createBuildServer').length, 1, 'no rebuild');
    assert.equal(names.filter((n) => n === 'deployStaging').length, 1, 'no staging redeploy');
  });
});
