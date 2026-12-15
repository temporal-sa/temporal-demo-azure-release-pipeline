// The two Azure facts the dashboard shows: prod's traffic split and the live build servers.
// Read with the presenter's Azure login, cached briefly so the page's polling stays well under ARM limits.
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerAppsAPIClient } from '@azure/arm-appcontainers';
import { ContainerInstanceManagementClient } from '@azure/arm-containerinstance';

export interface AzureSnapshot {
  configured: boolean;
  error?: string;
  prodTraffic?: { revision: string; weight: number }[];
  buildServers?: string[];
  at?: string;
}

export interface AzureSettings {
  subscriptionId: string;
  coreResourceGroup: string;
  buildResourceGroup: string;
  prodApp: string;
}

export function azureSettingsFromEnv(env = process.env): AzureSettings | undefined {
  const { AZURE_SUBSCRIPTION_ID, CORE_RESOURCE_GROUP, BUILD_RESOURCE_GROUP, PROD_APP } = env;
  if (!AZURE_SUBSCRIPTION_ID || !CORE_RESOURCE_GROUP || !BUILD_RESOURCE_GROUP || !PROD_APP) return undefined;
  return {
    subscriptionId: AZURE_SUBSCRIPTION_ID,
    coreResourceGroup: CORE_RESOURCE_GROUP,
    buildResourceGroup: BUILD_RESOURCE_GROUP,
    prodApp: PROD_APP,
  };
}

export class AzureView {
  private apps?: ContainerAppsAPIClient;
  private aci?: ContainerInstanceManagementClient;
  private last: AzureSnapshot;
  private inflight?: Promise<AzureSnapshot>;
  private lastAt = 0;

  constructor(
    private readonly settings: AzureSettings | undefined,
    private readonly maxAgeMs = 4000,
  ) {
    this.last = { configured: Boolean(settings) };
    if (settings) {
      const credential = new DefaultAzureCredential();
      this.apps = new ContainerAppsAPIClient(credential, settings.subscriptionId);
      this.aci = new ContainerInstanceManagementClient(credential, settings.subscriptionId);
    }
  }

  async snapshot(): Promise<AzureSnapshot> {
    if (!this.settings || Date.now() - this.lastAt < this.maxAgeMs) return this.last;
    this.inflight ??= this.read().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async read(): Promise<AzureSnapshot> {
    const s = this.settings!;
    try {
      const [app, servers] = await Promise.all([
        this.apps!.containerApps.get(s.coreResourceGroup, s.prodApp),
        (async () => {
          const names: string[] = [];
          for await (const g of this.aci!.containerGroups.listByResourceGroup(s.buildResourceGroup))
            names.push(g.name ?? '?');
          return names;
        })(),
      ]);
      const prodTraffic = (app.configuration?.ingress?.traffic ?? [])
        .filter((t) => (t.weight ?? 0) > 0)
        .map((t) => ({
          revision: t.revisionName ?? (t.latestRevision ? (app.latestReadyRevisionName ?? 'latest') : '?'),
          weight: t.weight ?? 0,
        }));
      this.last = { configured: true, prodTraffic, buildServers: servers, at: new Date().toISOString() };
    } catch (err) {
      // Keep showing the last good values, with the error.
      this.last = { ...this.last, error: err instanceof Error ? err.message : String(err) };
    }
    this.lastAt = Date.now();
    return this.last;
  }
}
