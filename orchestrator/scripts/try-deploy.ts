// Manual check of the Container Apps activities against real Azure (tasks 5.2 and 7.1).
//   staging:  deploy -> wait ready -> checks
//   prod:     create at 0% -> 10% -> 50% -> 100% (health watch each step) -> deactivate previous
//   rollback: create at 0% -> 10% -> roll back to previous at 100% -> deactivate new
// Usage: source scripts/env.sh && npx tsx orchestrator/scripts/try-deploy.ts <staging|prod|rollback> <imageRef> <shortSha>
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerAppsAPIClient } from '@azure/arm-appcontainers';
import { loadAzureConfig } from '../src/azure/config';
import { createDeployActivities } from '../src/activities/deploy';

const t0 = Date.now();
const say = (msg: string, extra?: unknown) =>
  console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${msg}`, extra ?? '');

async function main() {
  const [mode, imageRef, sha] = process.argv.slice(2);
  if (!mode || !imageRef || !sha)
    throw new Error('usage: try-deploy.ts <staging|prod|rollback> <imageRef> <shortSha>');
  const cfg = loadAzureConfig();
  const a = createDeployActivities({
    cfg,
    apps: new ContainerAppsAPIClient(new DefaultAzureCredential(), cfg.subscriptionId),
  });
  const env = new MockActivityEnvironment();
  const watch = (fqdn: string) =>
    env.run(a.watchHealth, {
      revisionFqdn: fqdn,
      windowSeconds: 15,
      intervalSeconds: 3,
      failureThreshold: 3,
    });

  if (mode === 'staging') {
    const { revisionName } = await env.run(a.deployStaging, { imageRef, revisionSuffix: sha });
    say('staging revision', revisionName);
    const ready = await env.run(a.awaitRevisionReady, { app: 'staging', revisionName });
    say('ready', ready);
    say('checks', await env.run(a.runChecks, { baseUrl: ready.appUrl }));
    return;
  }

  const previous = await env.run(a.getActiveProdRevision);
  say('previous prod revision', previous);
  const { revisionName } = await env.run(a.createProdRevision, { imageRef, revisionSuffix: sha });
  say('new revision at 0%', revisionName);
  const ready = await env.run(a.awaitRevisionReady, { app: 'prod', revisionName });
  say('ready', ready);
  const prev = previous!.revisionName;

  const weights = mode === 'rollback' ? [10] : [10, 50, 100];
  for (const w of weights) {
    await env.run(a.setTraffic, {
      weights: [
        { revisionName: prev, weight: 100 - w },
        { revisionName, weight: w },
      ],
    });
    say(`traffic ${w}% new`);
    if (w < 100) say('health', await watch(ready.revisionFqdn));
  }
  if (mode === 'rollback') {
    await env.run(a.setTraffic, { weights: [{ revisionName: prev, weight: 100 }] });
    await env.run(a.deactivateRevision, { revisionName });
    say('rolled back: previous at 100%, new deactivated');
  } else {
    await env.run(a.deactivateRevision, { revisionName: prev });
    say('rollout complete; previous deactivated');
  }
  say('active now', await env.run(a.getActiveProdRevision));
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
