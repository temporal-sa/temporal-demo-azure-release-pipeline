// Ephemeral build activities (design D4). Each one is safe to retry: the build server is addressed
// by the deterministic name the workflow chose, never by anything created inside the activity.
import { Context, ApplicationFailure, log } from '@temporalio/activity';
import type { TokenCredential } from '@azure/identity';
import type { ContainerInstanceManagementClient } from '@azure/arm-containerinstance';
import type { AzureConfig } from '../azure/config';
import { ErrorTypes } from '../shared';
import type { ReleaseActivities } from './contract';
import { dockerConfigJson, mintAcrRefreshToken, resolveTagDigest } from '../azure/registry';
import {
  BUILD_CONTAINER,
  buildContainerGroup,
  buildStateOf,
  firstErrorLine,
  getContainerGroup,
  isNotFound,
} from '../azure/build-server';

export interface BuildDeps {
  cfg: AzureConfig;
  credential: TokenCredential;
  aci: ContainerInstanceManagementClient;
  pollIntervalMs?: number;
}

type BuildActivities = Pick<
  ReleaseActivities,
  'createBuildServer' | 'awaitBuild' | 'resolveDigest' | 'teardownBuildServer'
>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createBuildActivities(deps: BuildDeps): BuildActivities {
  const { cfg, credential, aci } = deps;
  const pollIntervalMs = deps.pollIntervalMs ?? 5000;
  const rg = cfg.buildResourceGroup;

  async function logTail(name: string): Promise<string> {
    try {
      const logs = await aci.containers.listLogs(rg, name, BUILD_CONTAINER, { tail: 40 });
      // eslint-disable-next-line no-control-regex
      return (logs.content ?? '').replace(/\x1b\[[0-9;]*m/g, '');
    } catch {
      return '(logs unavailable)';
    }
  }

  return {
    async createBuildServer(input) {
      // Idempotent by name. If the group already exists (a retry, or a new worker after the old one
      // died), leave it alone: re-PUTting a running group would restart the build.
      const existing = await getContainerGroup(aci, rg, input.name);
      if (existing) {
        log.info('Build server already exists; reusing it', { name: input.name });
        return { name: input.name };
      }
      const refreshToken = await mintAcrRefreshToken(credential, cfg.acrLoginServer);
      const group = buildContainerGroup(cfg, input, dockerConfigJson(cfg.acrLoginServer, refreshToken));
      await aci.containerGroups.beginCreateOrUpdateAndWait(rg, input.name, group);
      log.info('Build server created', { name: input.name });
      return { name: input.name };
    },

    async awaitBuild({ name, deadline }) {
      const ctx = Context.current();
      const deadlineMs = Date.parse(deadline);
      for (;;) {
        if (Date.now() > deadlineMs) {
          throw ApplicationFailure.nonRetryable(
            `Build timed out (deadline ${deadline})`,
            ErrorTypes.BuildFailed,
            { logTail: await logTail(name) },
          );
        }
        const group = await getContainerGroup(aci, rg, name);
        if (!group) {
          throw ApplicationFailure.nonRetryable(`Build server ${name} disappeared`, ErrorTypes.BuildFailed);
        }
        const state = buildStateOf(group);
        ctx.heartbeat(state.phase);
        if (state.phase === 'succeeded') return { logTail: await logTail(name) };
        if (state.phase === 'failed') {
          const tail = await logTail(name);
          throw ApplicationFailure.nonRetryable(
            `Build failed (exit ${state.exitCode ?? 'n/a'}): ${firstErrorLine(tail) ?? state.detail}`,
            ErrorTypes.BuildFailed,
            { logTail: tail },
          );
        }
        await Promise.race([sleep(pollIntervalMs), ctx.cancelled]);
      }
    },

    async resolveDigest({ commitSha }) {
      const digest = await resolveTagDigest(credential, cfg.acrLoginServer, cfg.serviceRepository, commitSha);
      return { digest, imageRef: `${cfg.acrLoginServer}/${cfg.serviceRepository}@${digest}` };
    },

    async teardownBuildServer({ name }) {
      try {
        await aci.containerGroups.beginDeleteAndWait(rg, name);
        log.info('Build server deleted', { name });
      } catch (err) {
        if (isNotFound(err)) return; // already gone counts as success
        throw err;
      }
    },
  };
}
