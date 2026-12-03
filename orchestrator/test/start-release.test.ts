import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { startRelease } from '../src/start-release';
import {
  SA_SERVICE,
  SA_COMMIT,
  SA_STAGE,
  SA_AWAITING_APPROVAL,
  TASK_QUEUE,
  type ReleaseInput,
} from '../src/shared';

let env: TestWorkflowEnvironment;

before(async () => {
  env = await TestWorkflowEnvironment.createLocal({
    server: { searchAttributes: [SA_SERVICE, SA_COMMIT, SA_STAGE, SA_AWAITING_APPROVAL] },
  });
});

after(async () => {
  await env?.teardown();
});

const input = (sha: string): ReleaseInput => ({
  service: 'service',
  commitSha: sha,
  repoUrl: 'https://example.com/repo',
  author: 'someone',
});

test('a commit is released at most once, even after its release has finished', async () => {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./stub-release-workflow'),
  });
  await worker.runUntil(async () => {
    const sha = 'a'.repeat(40);
    const first = await startRelease(env.client, input(sha));
    assert.equal(first.started, true);

    // While running, and again after completion (the trigger job re-run case), it's refused.
    await env.client.workflow.getHandle(first.workflowId).result();
    const again = await startRelease(env.client, input(sha));
    assert.deepEqual(again, { started: false, workflowId: first.workflowId, status: 'COMPLETED' });

    const runs = [];
    for await (const wf of env.client.workflow.list({ query: `WorkflowId = '${first.workflowId}'` }))
      runs.push(wf);
    assert.equal(runs.length, 1);
  });
});
