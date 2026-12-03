// Temporal connection settings shared by the worker, the start-release script and the dashboard.
// Defaults target the local dev server (`scripts/temporal.sh start`). Setting TEMPORAL_API_KEY
// switches on TLS + API key auth, which is all Temporal Cloud needs.
export interface TemporalSettings {
  address: string;
  namespace: string;
  tls: boolean;
  apiKey?: string;
}

export function temporalSettings(env: NodeJS.ProcessEnv = process.env): TemporalSettings {
  const apiKey = env.TEMPORAL_API_KEY || undefined;
  return {
    address: env.TEMPORAL_ADDRESS ?? 'localhost:7233',
    namespace: env.TEMPORAL_NAMESPACE ?? 'default',
    tls: Boolean(apiKey),
    apiKey,
  };
}
