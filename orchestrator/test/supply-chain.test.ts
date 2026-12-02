import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTrivy, tail } from '../src/azure/tools';

test('trivy summary counts and de-duplicates findings', () => {
  const json = JSON.stringify({
    Results: [
      { Vulnerabilities: [{ VulnerabilityID: 'CVE-1' }, { VulnerabilityID: 'CVE-2' }] },
      { Vulnerabilities: [{ VulnerabilityID: 'CVE-1' }] },
      {},
    ],
  });
  assert.deepEqual(summarizeTrivy(json), { total: 3, ids: ['CVE-1', 'CVE-2'] });
  assert.deepEqual(summarizeTrivy('{}'), { total: 0, ids: [] });
});

test('tail keeps the last lines', () => {
  assert.equal(tail('a\nb\nc\n', 2), 'b\nc');
});
