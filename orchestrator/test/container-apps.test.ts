import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ContainerApp, Revision } from '@azure/arm-appcontainers';
import {
  activeRevisionOf,
  pinnedTraffic,
  revisionReadiness,
  revisionSuffixFor,
  templateWithImage,
} from '../src/azure/container-apps';
import { STAGING_CHECKS } from '../src/activities/deploy';

const app = (traffic: object[], extra: Partial<ContainerApp> = {}): ContainerApp =>
  ({ location: 'westus2', configuration: { ingress: { traffic } }, ...extra }) as ContainerApp;

test('revision suffix always starts with a letter', () => {
  assert.equal(revisionSuffixFor('84a9899'), 'sha-84a9899');
  assert.match(revisionSuffixFor('0abcdef'), /^[a-z]/);
});

test('active revision: named, latest, or none', () => {
  assert.equal(
    activeRevisionOf(
      app([
        { revisionName: 'a--old', weight: 90 },
        { revisionName: 'a--new', weight: 10 },
      ]),
    ),
    'a--old',
  );
  assert.equal(
    activeRevisionOf(app([{ latestRevision: true, weight: 100 }], { latestReadyRevisionName: 'a--x' })),
    'a--x',
  );
  assert.equal(activeRevisionOf(app([])), null);
});

test('pinned traffic drops zero weights', () => {
  assert.deepEqual(
    pinnedTraffic([
      { revisionName: 'old', weight: 0 },
      { revisionName: 'new', weight: 100 },
    ]),
    [{ revisionName: 'new', weight: 100 }],
  );
});

test('revision readiness', () => {
  const r = (x: Partial<Revision>) => revisionReadiness(x as Revision);
  assert.deepEqual(r({ provisioningState: 'Provisioning' }), { ready: false, failed: false });
  assert.deepEqual(r({ provisioningState: 'Provisioned', runningState: 'Running', healthState: 'Healthy' }), {
    ready: true,
  });
  assert.equal(r({ provisioningState: 'Failed', provisioningError: 'boom' }).ready, false);
  assert.deepEqual(r({ provisioningState: 'Failed', provisioningError: 'boom' }), {
    ready: false,
    failed: true,
    detail: 'boom',
  });
});

test('templateWithImage keeps env vars and sets the suffix', () => {
  const current = {
    name: 'prod',
    template: {
      containers: [{ name: 'service', image: 'old', env: [{ name: 'FEATURE_FLAGS', value: 'fast-cache' }] }],
    },
  } as ContainerApp;
  const t = templateWithImage(current, 'acr/x@sha256:1', 'sha-abc')!;
  assert.equal(t.containers![0].image, 'acr/x@sha256:1');
  assert.deepEqual(t.containers![0].env, [{ name: 'FEATURE_FLAGS', value: 'fast-cache' }]);
  assert.equal(t.revisionSuffix, 'sha-abc');
  assert.equal(current.template!.containers![0].image, 'old', 'input not mutated');
});

test('staging integration check uses the release-check input (design D7)', () => {
  const integration = STAGING_CHECKS.find((c) => c.name.startsWith('integration'))!;
  assert.equal(integration.path, '/api/greeting?name=release-check');
  assert.equal(integration.expect(500, ''), false);
});
