import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockActivityEnvironment } from '@temporalio/testing';
import { withHeartbeats } from '../src/activities/heartbeat';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('wrapped activities heartbeat while they run, and stop when they finish', async () => {
  const activities = withHeartbeats({ scanImage: async (x: number) => (await sleep(120), x * 2) }, 20);
  const env = new MockActivityEnvironment();
  let beats = 0;
  env.on('heartbeat', () => (beats += 1));
  assert.equal(await env.run(activities.scanImage, 21), 42);
  assert.ok(beats >= 3, `expected several heartbeats, got ${beats}`);
  const after = beats;
  await sleep(80);
  assert.equal(beats, after, 'no heartbeats after the activity returned');
});

test('activities that heartbeat with progress details are left alone', async () => {
  const awaitBuild = async () => undefined;
  const activities = withHeartbeats({ awaitBuild }, 20);
  assert.equal(activities.awaitBuild, awaitBuild);
});

test('a failing activity still stops heartbeating', async () => {
  const activities = withHeartbeats(
    { signImage: async () => (await sleep(50), Promise.reject(new Error('boom'))) },
    10,
  );
  const env = new MockActivityEnvironment();
  let beats = 0;
  env.on('heartbeat', () => (beats += 1));
  await assert.rejects(env.run(activities.signImage), /boom/);
  const after = beats;
  await sleep(40);
  assert.equal(beats, after);
});
