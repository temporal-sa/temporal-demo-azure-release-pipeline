export interface ServiceConfig {
  port: number;
  /** Deployment environment, set per Container App. */
  appEnv: 'local' | 'staging' | 'prod';
  /** Commit the image was built from (baked in at build time). */
  commitSha: string;
  /** Feature flags, comma-separated in FEATURE_FLAGS. Some are only enabled in prod. */
  featureFlags: Set<string>;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServiceConfig {
  const appEnv = env.APP_ENV ?? 'local';
  if (appEnv !== 'local' && appEnv !== 'staging' && appEnv !== 'prod') {
    throw new Error(`APP_ENV must be local, staging or prod (got "${appEnv}")`);
  }
  return {
    port: parseInt(env.PORT ?? 8080, 10),
    appEnv,
    commitSha: env.COMMIT_SHA ?? 'unknown',
    featureFlags: new Set(
      (env.FEATURE_FLAGS ?? '')
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean),
    ),
  };
}
