// Manual check of the build activities against real Azure, outside a workflow (tasks 3.1-3.3).
// Mirrors the workflow's guarantee: the build server is always torn down.
// Usage: source scripts/env.sh && npx tsx orchestrator/scripts/try-build.ts <commitSha> [gitRef]
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerInstanceManagementClient } from '@azure/arm-containerinstance';
import { loadAzureConfig } from '../src/azure/config';
import { createBuildActivities } from '../src/activities/build';

async function main() {
  const [commitSha, gitRef] = process.argv.slice(2);
  if (!commitSha) throw new Error('usage: try-build.ts <commitSha> [gitRef]');
  if (gitRef) process.env.BUILD_GIT_REF = gitRef;
  const cfg = loadAzureConfig();
  const credential = new DefaultAzureCredential();
  const activities = createBuildActivities({
    cfg,
    credential,
    aci: new ContainerInstanceManagementClient(credential, cfg.subscriptionId),
  });
  const env = new MockActivityEnvironment();
  env.on('heartbeat', (d: unknown) =>
    process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${d}\n`),
  );
  const name = `build-try-${commitSha.slice(0, 7)}`;
  const started = Date.now();
  try {
    await env.run(activities.createBuildServer, {
      name,
      releaseId: `try-${commitSha}`,
      service: 'service',
      commitSha,
      repoUrl: 'https://github.com/temporal-sa/temporal-demo-azure-release-pipeline',
    });
    console.log(`created ${name} in ${Math.round((Date.now() - started) / 1000)}s`);
    const { logTail } = await env.run(activities.awaitBuild, {
      name,
      deadline: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    console.log('--- log tail ---\n' + logTail);
    const ref = await env.run(activities.resolveDigest, { service: 'service', commitSha });
    console.log('image:', ref.imageRef);
  } catch (err) {
    console.error('BUILD ERROR:', err instanceof Error ? err.message : err);
    const details = (err as { details?: { logTail?: string }[] }).details;
    if (details?.[0]?.logTail) process.stderr.write(`--- log tail ---\n${details[0].logTail}\n`);
    process.exitCode = 1;
  } finally {
    await env.run(activities.teardownBuildServer, { name });
    console.log(`torn down ${name}; total ${Math.round((Date.now() - started) / 1000)}s`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
