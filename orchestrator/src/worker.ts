// The release worker. Runs wherever it has an Azure login and outbound TLS to Temporal Cloud
// (design D8: the presenter's machine). Start with `scripts/worker.sh start`.
import { NativeConnection, Worker } from '@temporalio/worker';
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerInstanceManagementClient } from '@azure/arm-containerinstance';
import { ContainerAppsAPIClient } from '@azure/arm-appcontainers';
import { TASK_QUEUE } from './shared';
import { loadAzureConfig } from './azure/config';
import { assertToolsInstalled } from './azure/tools';
import { createBuildActivities } from './activities/build';
import { createSupplyChainActivities } from './activities/supply-chain';
import { createDeployActivities } from './activities/deploy';
import type { ReleaseActivities } from './activities/contract';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export function createActivities(): ReleaseActivities {
  const cfg = loadAzureConfig();
  const credential = new DefaultAzureCredential();
  return {
    ...createBuildActivities({
      cfg,
      credential,
      aci: new ContainerInstanceManagementClient(credential, cfg.subscriptionId),
    }),
    ...createSupplyChainActivities({ cfg, credential }),
    ...createDeployActivities({ cfg, apps: new ContainerAppsAPIClient(credential, cfg.subscriptionId) }),
  };
}

async function main() {
  await assertToolsInstalled();
  const connection = await NativeConnection.connect({
    address: env('TEMPORAL_ADDRESS'),
    tls: true,
    apiKey: env('TEMPORAL_API_KEY'),
  });
  const worker = await Worker.create({
    connection,
    namespace: env('TEMPORAL_NAMESPACE'),
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows'),
    activities: createActivities(),
  });
  console.log(`Worker polling ${TASK_QUEUE} on ${process.env.TEMPORAL_NAMESPACE}`);
  await worker.run();
  await connection.close();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
