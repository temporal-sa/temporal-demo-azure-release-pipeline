// The release worker. Runs on the presenter's machine (design D8) with the operator's Azure login,
// against the local Temporal dev server by default. Start with `scripts/worker.sh start`.
import { NativeConnection, Worker } from '@temporalio/worker';
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerInstanceManagementClient } from '@azure/arm-containerinstance';
import { ContainerAppsAPIClient } from '@azure/arm-appcontainers';
import { TASK_QUEUE } from './shared';
import { temporalSettings } from './connection';
import { loadAzureConfig } from './azure/config';
import { assertToolsInstalled } from './azure/tools';
import { createBuildActivities } from './activities/build';
import { createSupplyChainActivities } from './activities/supply-chain';
import { createDeployActivities } from './activities/deploy';
import { withHeartbeats } from './activities/heartbeat';

/** The activities the workflow can call. Its type is derived from the implementations, so "go to
 * definition" on an activity call in the workflow lands in the implementation. */
export type ReleaseActivities = ReturnType<typeof createActivities>;

export function createActivities() {
  const cfg = loadAzureConfig();
  const credential = new DefaultAzureCredential();
  return withHeartbeats({
    ...createBuildActivities({
      cfg,
      credential,
      aci: new ContainerInstanceManagementClient(credential, cfg.subscriptionId),
    }),
    ...createSupplyChainActivities({ cfg, credential }),
    ...createDeployActivities({ cfg, apps: new ContainerAppsAPIClient(credential, cfg.subscriptionId) }),
  });
}

async function main() {
  await assertToolsInstalled();
  const t = temporalSettings();
  const connection = await NativeConnection.connect({ address: t.address, tls: t.tls, apiKey: t.apiKey });
  const worker = await Worker.create({
    connection,
    namespace: t.namespace,
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows'),
    activities: createActivities(),
  });
  console.log(`Worker polling ${TASK_QUEUE} on ${t.address}/${t.namespace}`);
  await worker.run();
  await connection.close();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
