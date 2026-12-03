import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { Server } from 'node:http';
import { createApp } from '../src/app';
import { BANNER } from '../src/banner';
import { loadConfig } from '../src/config';

describe('demo service', () => {
  let server: Server;
  let base: string;

  before(async () => {
    server = createApp(loadConfig({ APP_ENV: 'staging', COMMIT_SHA: 'abc1234' }));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const get = async (path: string) => {
    const res = await fetch(base + path);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it('reports healthy', async () => {
    const { status, body } = await get('/health');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
  });

  it('reports the commit it was built from', async () => {
    const { status, body } = await get('/version');
    assert.equal(status, 200);
    assert.deepEqual(body, { commit: 'abc1234', env: 'staging' });
  });

  it('serves the banner', async () => {
    const { body } = await get('/');
    assert.equal(body.banner, BANNER);
  });

  it('greets by name', async () => {
    const { status, body } = await get('/api/greeting?name=Ada');
    assert.equal(status, 200);
    assert.equal(body.greeting, 'Hello, Ada!');
  });

  it('returns 404 for unknown paths', async () => {
    assert.equal((await get('/nope')).status, 404);
  });
});

describe('config', () => {
  it('rejects an unknown APP_ENV', () => {
    assert.throws(() => loadConfig({ APP_ENV: 'dev' }), /APP_ENV/);
  });

  it('parses feature flags', () => {
    assert.deepEqual([...loadConfig({ FEATURE_FLAGS: 'a, b,,c' }).featureFlags], ['a', 'b', 'c']);
  });
});
