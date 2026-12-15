import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BannerShipper } from '../src/banner';

test('a successful run reports the PR it opened', async () => {
  const shipper = new BannerShipper([
    'sh',
    '-c',
    'echo "Opened https://github.com/example/repo/pull/7"; echo Merged.',
  ]);
  const run = await shipper.ship();
  assert.equal(run.ok, true);
  assert.equal(run.prUrl, 'https://github.com/example/repo/pull/7');
  assert.equal(shipper.status().running, false);
});

test('a failed run reports its output', async () => {
  const run = await new BannerShipper([
    'sh',
    '-c',
    'echo "working tree has uncommitted changes" >&2; exit 2',
  ]).ship();
  assert.equal(run.ok, false);
  assert.match(run.output ?? '', /uncommitted changes/);
});

test('only one run at a time', async () => {
  const shipper = new BannerShipper(['sh', '-c', 'sleep 0.3']);
  const first = shipper.ship();
  const second = await shipper.ship();
  assert.equal(second.running, true);
  assert.equal((await first).ok, true);
});
