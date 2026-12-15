import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES } from '../../orchestrator/src/shared';
import { pendingSteps, stagesFromServer } from '../src/view';

const statuses = (s: ReturnType<typeof stagesFromServer>) => STAGES.map((k) => s[k].status);

test('a running release: stages before the current one are done, the current one is running', () => {
  const s = stagesFromServer('staging-deploy', 'RUNNING');
  assert.deepEqual(statuses(s), [
    'succeeded',
    'succeeded',
    'succeeded',
    'succeeded',
    'running',
    'pending',
    'pending',
    'pending',
    'pending',
  ]);
});

test('a succeeded release: every stage is done', () => {
  assert.ok(statuses(stagesFromServer('succeeded', 'COMPLETED')).every((x) => x === 'succeeded'));
});

test('a failed release: the outcome names the stage that failed, later stages are skipped', () => {
  const s = stagesFromServer('failed', 'FAILED', {
    status: 'failed',
    stage: 'build',
    reason: 'Build failed (exit 1)',
  });
  assert.deepEqual(statuses(s).slice(0, 2), ['failed', 'skipped']);
  assert.equal(s.build.detail, 'Build failed (exit 1)');
});

test('a rejected release stops at approval', () => {
  const s = stagesFromServer('rejected', 'COMPLETED');
  assert.equal(s['staging-checks'].status, 'succeeded');
  assert.equal(s.approval.status, 'failed');
  assert.equal(s['prod-rollout'].status, 'skipped');
});

test('a terminated release still showing a stage marks that stage failed', () => {
  assert.equal(stagesFromServer('scan', 'TERMINATED').scan.status, 'failed');
});

test('pending activities map to steps, including Long heartbeat timestamps', () => {
  const steps = pendingSteps([
    {
      activityType: { name: 'awaitBuild' },
      state: 1,
      attempt: 2,
      lastFailure: { message: 'heartbeat timeout' },
      lastHeartbeatTime: { seconds: { toNumber: () => 1_700_000_000 }, nanos: 0 },
    },
    { activityType: { name: 'scanImage' }, state: 2 },
  ]);
  assert.deepEqual(steps[0], {
    activity: 'awaitBuild',
    state: 'scheduled',
    attempt: 2,
    lastFailure: 'heartbeat timeout',
    lastHeartbeat: new Date(1_700_000_000_000).toISOString(),
  });
  assert.equal(steps[1].state, 'started');
  assert.equal(steps[1].attempt, 1);
});
