import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ContainerGroup } from '@azure/arm-containerinstance';
import {
  buildContainerGroup,
  buildStateOf,
  firstErrorLine,
  gitContext,
  BUILD_CONTAINER,
} from '../src/azure/build-server';
import { dockerConfigJson, ACR_TOKEN_USERNAME } from '../src/azure/registry';
import type { AzureConfig } from '../src/azure/config';

const cfg: AzureConfig = {
  subscriptionId: 'sub',
  location: 'westus2',
  coreResourceGroup: 'rg-core',
  buildResourceGroup: 'rg-build',
  acrName: 'acr',
  acrLoginServer: 'acr.azurecr.io',
  serviceRepository: 'demo-service',
  keyVaultName: 'kv',
  signingKeyId: 'https://kv/keys/k',
  stagingApp: 'staging',
  prodApp: 'prod',
  builderImage: 'builder@sha256:abc',
  buildGitRef: 'refs/heads/main',
};

const group = (state: Partial<ContainerGroup>, current?: Record<string, unknown>): ContainerGroup =>
  ({
    containers: [
      { name: BUILD_CONTAINER, image: 'x', resources: {}, instanceView: { currentState: current } },
    ],
    ...state,
  }) as ContainerGroup;

test('gitContext pins the commit on the given ref', () => {
  assert.equal(
    gitContext('https://github.com/org/repo', 'refs/heads/main', 'abc123'),
    'git://github.com/org/repo.git#refs/heads/main#abc123',
  );
});

test('build container group pushes the SHA tag and mounts credentials as a secret volume only', () => {
  const g = buildContainerGroup(
    cfg,
    {
      name: 'build-x',
      releaseId: 'r',
      service: 'service',
      commitSha: 'abc123',
      repoUrl: 'https://github.com/o/r',
    },
    '{"auths":{}}',
  );
  const c = g.containers[0];
  assert.equal(g.restartPolicy, 'Never');
  assert.ok(c.command?.includes('--destination=acr.azurecr.io/demo-service:abc123'));
  assert.ok(c.command?.includes('--dockerfile=service/Dockerfile'));
  assert.equal(c.environmentVariables, undefined, 'no credentials in env vars');
  assert.ok(g.volumes?.[0].secret?.['config.json']);
  assert.ok(!JSON.stringify(c).includes('auths'), 'container spec must not carry the credential');
});

test('docker config uses the ACR refresh-token username', () => {
  const json = JSON.parse(dockerConfigJson('acr.azurecr.io', 'tok'));
  const decoded = Buffer.from(json.auths['acr.azurecr.io'].auth, 'base64').toString();
  assert.equal(decoded, `${ACR_TOKEN_USERNAME}:tok`);
});

test('build state mapping', () => {
  assert.deepEqual(buildStateOf(group({})), { phase: 'pending' });
  assert.deepEqual(buildStateOf(group({}, { state: 'Waiting' })), { phase: 'pending' });
  assert.deepEqual(buildStateOf(group({}, { state: 'Running' })), { phase: 'running' });
  assert.deepEqual(buildStateOf(group({}, { state: 'Terminated', exitCode: 0 })), { phase: 'succeeded' });
  const failed = buildStateOf(group({}, { state: 'Terminated', exitCode: 1, detailStatus: 'Error' }));
  assert.deepEqual(failed, { phase: 'failed', exitCode: 1, detail: 'Error' });
  assert.equal(buildStateOf(group({ provisioningState: 'Failed' })).phase, 'failed');
});

test('first error line picks the compiler error over the builder summary', () => {
  const log = [
    'INFO[0005] RUN npx tsc -p service/tsconfig.build.json',
    "service/src/config.ts(17,20): error TS2345: Argument of type 'string | 8080' is not assignable.",
    'error building image: error building stage: failed to execute command',
  ].join('\n');
  assert.match(firstErrorLine(log)!, /^service\/src\/config\.ts\(17,20\): error TS2345/);
  assert.equal(firstErrorLine('INFO all good'), undefined);
});
