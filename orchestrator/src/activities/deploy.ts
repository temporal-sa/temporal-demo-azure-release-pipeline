// Staging and production activities on Azure Container Apps (design D6). The workflow owns
// revisions and traffic; Terraform ignores those fields on the apps.
import { Context, ApplicationFailure, log } from '@temporalio/activity';
import type { ContainerAppsAPIClient, ContainerApp } from '@azure/arm-appcontainers';
import type { AzureConfig } from '../azure/config';
import {
  ErrorTypes,
  type CheckResult,
  type HealthWatchResult,
  type RevisionRef,
  type TrafficResult,
  type DeactivateResult,
} from '../shared';
import {
  activeRevisionOf,
  pinnedTraffic,
  revisionNameFor,
  revisionReadiness,
  revisionSuffixFor,
  templateWithImage,
} from '../azure/container-apps';

export interface DeployDeps {
  cfg: AzureConfig;
  apps: ContainerAppsAPIClient;
  pollIntervalMs?: number;
  fetchFn?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isNotFound = (err: unknown) => (err as { statusCode?: number })?.statusCode === 404;

/** The staging checks. The integration check's input is fixed by design D7. */
export const STAGING_CHECKS = [
  { name: 'smoke: /health', path: '/health', expect: (status: number) => status === 200 },
  { name: 'smoke: /version', path: '/version', expect: (status: number) => status === 200 },
  {
    name: 'integration: /api/greeting',
    path: '/api/greeting?name=release-check',
    expect: (status: number, body: string) => status === 200 && body.includes('release-check'),
  },
] as const;

export function createDeployActivities(deps: DeployDeps) {
  const { cfg, apps } = deps;
  const rg = cfg.coreResourceGroup;
  const pollIntervalMs = deps.pollIntervalMs ?? 5000;
  const fetchFn = deps.fetchFn ?? fetch;
  const appName = (app: 'staging' | 'prod') => (app === 'staging' ? cfg.stagingApp : cfg.prodApp);

  // PATCH only what we own. The GET body carries secrets without values, so it can't be sent back.
  async function patch(
    name: string,
    body: Pick<ContainerApp, 'template' | 'configuration'>,
    current: ContainerApp,
  ) {
    await apps.containerApps.update(rg, name, { location: current.location, ...body });
  }

  async function deployRevision(app: 'staging' | 'prod', imageRef: string, shortSha: string) {
    const name = appName(app);
    const suffix = revisionSuffixFor(shortSha);
    const revisionName = revisionNameFor(name, suffix);
    const current = await apps.containerApps.get(rg, name);
    if (current.latestRevisionName === revisionName) return { current, revisionName }; // retry after success
    return { current, revisionName, template: templateWithImage(current, imageRef, suffix) };
  }

  return {
    async deployStaging({
      imageRef,
      revisionSuffix,
    }: {
      imageRef: string;
      revisionSuffix: string;
    }): Promise<{ revisionName: string }> {
      const { current, revisionName, template } = await deployRevision('staging', imageRef, revisionSuffix);
      if (template) await patch(cfg.stagingApp, { template }, current);
      log.info('Staging revision deployed', { revisionName });
      return { revisionName };
    },

    async awaitRevisionReady({
      app,
      revisionName,
    }: {
      app: 'staging' | 'prod';
      revisionName: string;
    }): Promise<RevisionRef> {
      const ctx = Context.current();
      const name = appName(app);
      for (;;) {
        const rev = await apps.containerAppsRevisions.getRevision(rg, name, revisionName);
        const readiness = revisionReadiness(rev);
        ctx.heartbeat(`${rev.provisioningState}/${rev.runningState}/${rev.healthState}`);
        if (readiness.ready) {
          const current = await apps.containerApps.get(rg, name);
          return {
            revisionName,
            revisionFqdn: rev.fqdn ?? '',
            appUrl: `https://${current.configuration?.ingress?.fqdn}`,
          };
        }
        if (readiness.failed) {
          throw ApplicationFailure.nonRetryable(
            `Revision ${revisionName} failed: ${readiness.detail}`,
            'RevisionFailed',
          );
        }
        await Promise.race([sleep(pollIntervalMs), ctx.cancelled]);
      }
    },

    async runChecks({ baseUrl }: { baseUrl: string }): Promise<CheckResult[]> {
      const results: CheckResult[] = [];
      for (const check of STAGING_CHECKS) {
        // Connection errors throw and are retried by the activity retry policy.
        const res = await fetchFn(`${baseUrl}${check.path}`, { signal: AbortSignal.timeout(10_000) });
        const body = await res.text();
        const passed = check.expect(res.status, body);
        results.push({
          name: check.name,
          passed,
          detail: `HTTP ${res.status}${passed ? '' : `: ${body.slice(0, 200)}`}`,
        });
      }
      return results;
    },

    async getActiveProdRevision(): Promise<{ revisionName: string } | null> {
      const current = await apps.containerApps.get(rg, cfg.prodApp);
      const revisionName = activeRevisionOf(current);
      return revisionName ? { revisionName } : null;
    },

    async createProdRevision({
      imageRef,
      revisionSuffix,
    }: {
      imageRef: string;
      revisionSuffix: string;
    }): Promise<{ revisionName: string }> {
      const { current, revisionName, template } = await deployRevision('prod', imageRef, revisionSuffix);
      if (template) {
        // Pin traffic to whatever is serving now, so the new revision starts at 0%.
        const active = activeRevisionOf(current);
        const ingress = structuredClone(current.configuration!.ingress!);
        ingress.traffic = active ? [{ revisionName: active, weight: 100 }] : [];
        await patch(
          cfg.prodApp,
          { template, configuration: { ...current.configuration, secrets: undefined, ingress } },
          current,
        );
      }
      log.info('Prod revision created at 0%', { revisionName });
      return { revisionName };
    },

    async setTraffic({
      weights,
    }: {
      weights: { revisionName: string; weight: number }[];
    }): Promise<TrafficResult> {
      const current = await apps.containerApps.get(rg, cfg.prodApp);
      const ingress = structuredClone(current.configuration!.ingress!);
      ingress.traffic = pinnedTraffic(weights);
      await patch(
        cfg.prodApp,
        { configuration: { ...current.configuration, secrets: undefined, ingress } },
        current,
      );
      log.info('Traffic set', { weights });
      const traffic = (ingress.traffic ?? []).map((t) => ({
        revisionName: t.revisionName!,
        weight: t.weight ?? 0,
      }));
      return { app: cfg.prodApp, traffic };
    },

    async watchHealth({
      revisionFqdn,
      windowSeconds,
      intervalSeconds,
      failureThreshold,
    }: {
      revisionFqdn: string;
      windowSeconds: number;
      intervalSeconds: number;
      failureThreshold: number;
    }): Promise<HealthWatchResult> {
      const ctx = Context.current();
      const deadline = Date.now() + windowSeconds * 1000;
      let checks = 0;
      let failures = 0;
      let consecutiveFailures = 0;
      while (Date.now() < deadline) {
        let ok = false;
        let detail = '';
        try {
          const res = await fetchFn(`https://${revisionFqdn}/health`, { signal: AbortSignal.timeout(5_000) });
          ok = res.status === 200;
          detail = `HTTP ${res.status}`;
        } catch (err) {
          detail = err instanceof Error ? err.message : String(err);
        }
        checks++;
        if (ok) consecutiveFailures = 0;
        else {
          failures++;
          consecutiveFailures++;
        }
        ctx.heartbeat({ checks, failures, consecutiveFailures, detail });
        if (consecutiveFailures >= failureThreshold) {
          throw ApplicationFailure.nonRetryable(
            `Canary unhealthy: ${consecutiveFailures} consecutive /health failures (${detail})`,
            ErrorTypes.Unhealthy,
            { checks, failures, consecutiveFailures },
          );
        }
        await Promise.race([sleep(intervalSeconds * 1000), ctx.cancelled]);
      }
      return { checks, failures, consecutiveFailures };
    },

    async deactivateRevision({ revisionName }: { revisionName: string }): Promise<DeactivateResult> {
      try {
        await apps.containerAppsRevisions.deactivateRevision(rg, cfg.prodApp, revisionName);
        log.info('Revision deactivated', { revisionName });
        return { revisionName, result: 'deactivated' };
      } catch (err) {
        if (isNotFound(err)) return { revisionName, result: 'not-found' };
        throw err;
      }
    },
  };
}
