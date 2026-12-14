// Manual check of scan -> sign -> verify against a real image in ACR (task 4.2).
// Usage: source scripts/env.sh && npx tsx orchestrator/scripts/try-supply-chain.ts <imageRef@sha256:...> [--verify-only]
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultAzureCredential } from '@azure/identity';
import { loadAzureConfig } from '../src/azure/config';
import { assertToolsInstalled } from '../src/azure/tools';
import { createSupplyChainActivities } from '../src/activities/supply-chain';

async function step<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  const t = Date.now();
  try {
    const r = await fn();
    console.log(`OK   ${label} (${((Date.now() - t) / 1000).toFixed(1)}s)`, r ?? '');
    return r;
  } catch (err) {
    console.log(`FAIL ${label}:`, err instanceof Error ? `${err.name}: ${err.message}` : err);
    process.exitCode = 1;
    return undefined;
  }
}

async function main() {
  const imageRef = process.argv[2];
  const verifyOnly = process.argv.includes('--verify-only');
  if (!imageRef) throw new Error('usage: try-supply-chain.ts <imageRef@sha256:...>');
  await assertToolsInstalled();
  const activities = createSupplyChainActivities({
    cfg: loadAzureConfig(),
    credential: new DefaultAzureCredential(),
  });
  const env = new MockActivityEnvironment();
  if (!verifyOnly)
    await step('scan', () => env.run(activities.scanImage, { imageRef, severity: 'CRITICAL' }));
  if (!verifyOnly) await step('sign', () => env.run(activities.signImage, { imageRef }));
  await step('verify', () => env.run(activities.verifyImage, { imageRef }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
