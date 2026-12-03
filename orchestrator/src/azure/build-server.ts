// The ephemeral build server: one ACI container group per release, running an unprivileged
// kaniko build from the public git repo at the release commit and pushing to ACR.
import type { ContainerGroup, ContainerInstanceManagementClient } from '@azure/arm-containerinstance';
import type { AzureConfig } from './config';

export interface BuildServerSpec {
  name: string;
  releaseId: string;
  service: string;
  commitSha: string;
  repoUrl: string;
}

export const BUILD_CONTAINER = 'builder';

/** The base image copy in the demo registry, kept fresh by scripts/mirror-base-image.sh. */
export function baseImageMirror(cfg: AzureConfig): string {
  return `${cfg.acrLoginServer}/mirror/node:22-alpine`;
}

/** kaniko's git context: `git://host/org/repo.git#<ref>#<commit>`. */
export function gitContext(repoUrl: string, ref: string, commitSha: string): string {
  const withoutScheme = repoUrl.replace(/^https?:\/\//, '').replace(/\.git$/, '');
  return `git://${withoutScheme}.git#${ref}#${commitSha}`;
}

export function buildContainerGroup(
  cfg: AzureConfig,
  spec: BuildServerSpec,
  dockerConfigJson: string,
): ContainerGroup {
  const destination = `${cfg.acrLoginServer}/${cfg.serviceRepository}:${spec.commitSha}`;
  return {
    location: cfg.location,
    osType: 'Linux',
    restartPolicy: 'Never',
    tags: {
      demo: 'temporal-demo-azure-release-pipeline',
      'managed-by': 'temporal-workflow',
      'release-id': spec.releaseId,
      service: spec.service,
      commit: spec.commitSha,
    },
    containers: [
      {
        name: BUILD_CONTAINER,
        image: cfg.builderImage,
        resources: { requests: { cpu: 2, memoryInGB: 4 } },
        command: [
          '/kaniko/executor',
          `--context=${gitContext(spec.repoUrl, cfg.buildGitRef, spec.commitSha)}`,
          `--dockerfile=${spec.service}/Dockerfile`,
          `--destination=${destination}`,
          `--build-arg=COMMIT_SHA=${spec.commitSha}`,
          `--build-arg=NODE_IMAGE=${baseImageMirror(cfg)}`,
          '--snapshot-mode=redo',
          '--use-new-run',
        ],
        // Registry credentials arrive as a secret volume: ACI never returns secret volume
        // contents from its API, and they never pass through workflow history.
        volumeMounts: [{ name: 'docker-config', mountPath: '/kaniko/.docker', readOnly: true }],
      },
    ],
    volumes: [
      { name: 'docker-config', secret: { 'config.json': Buffer.from(dockerConfigJson).toString('base64') } },
    ],
  };
}

export type BuildState =
  | { phase: 'pending' }
  | { phase: 'running' }
  | { phase: 'succeeded' }
  | { phase: 'failed'; exitCode: number | undefined; detail: string };

/** Map a container group's instance view to a build phase. */
export function buildStateOf(group: ContainerGroup): BuildState {
  if (group.provisioningState === 'Failed') {
    const events = group.containers?.[0]?.instanceView?.events ?? [];
    const last = events[events.length - 1];
    return {
      phase: 'failed',
      exitCode: undefined,
      detail: last?.message ?? 'container group provisioning failed',
    };
  }
  const current = group.containers?.find((c) => c.name === BUILD_CONTAINER)?.instanceView?.currentState;
  if (!current?.state || current.state === 'Waiting') return { phase: 'pending' };
  if (current.state === 'Running') return { phase: 'running' };
  if (current.state === 'Terminated') {
    return current.exitCode === 0
      ? { phase: 'succeeded' }
      : {
          phase: 'failed',
          exitCode: current.exitCode,
          detail: current.detailStatus ?? 'build exited non-zero',
        };
  }
  return { phase: 'pending' };
}

export async function getContainerGroup(
  aci: ContainerInstanceManagementClient,
  resourceGroup: string,
  name: string,
): Promise<ContainerGroup | undefined> {
  try {
    return await aci.containerGroups.get(resourceGroup, name);
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

export function isNotFound(err: unknown): boolean {
  return (err as { statusCode?: number })?.statusCode === 404;
}

/** The first line of a build log that names an error (e.g. the compiler's), for failure messages. */
export function firstErrorLine(log: string): string | undefined {
  return log
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /\berror\b/i.test(l));
}
