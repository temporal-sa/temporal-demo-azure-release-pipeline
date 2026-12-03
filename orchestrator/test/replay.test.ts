// Replays a real end-to-end release (captured from Azure) against the current workflow code, so a
// non-deterministic change to releasePipeline fails here instead of breaking in-flight releases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from '@temporalio/worker';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils';
import { findSecretsInHistory } from './history-secrets';

const fixture = path.join(__dirname, 'fixtures', 'happy-path.history.json');
const historyJson = JSON.parse(readFileSync(fixture, 'utf8'));

test('real happy-path history replays against the current workflow code', async () => {
  await Worker.runReplayHistory(
    { workflowsPath: require.resolve('../src/workflows'), replayName: 'happy-path' },
    historyFromJSON(historyJson),
  );
});

test('real happy-path history carries no credentials', () => {
  assert.deepEqual(findSecretsInHistory(historyJson), []);
});
