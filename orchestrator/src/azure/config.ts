// Azure settings for the activities, read from the environment. `scripts/env.sh` exports these
// from `terraform output`, so the values always match the infrastructure Terraform manages.
export interface AzureConfig {
  subscriptionId: string;
  location: string;
  coreResourceGroup: string;
  buildResourceGroup: string;
  acrName: string;
  acrLoginServer: string;
  serviceRepository: string;
  keyVaultName: string;
  signingKeyId: string;
  stagingApp: string;
  prodApp: string;
  /** Builder image, pinned by digest (design D4). */
  builderImage: string;
  /** Git ref the build server clones before checking out the release commit. */
  buildGitRef: string;
}

export const DEFAULT_BUILDER_IMAGE =
  'ghcr.io/osscontainertools/kaniko:v1.29.2@sha256:8962b12cec23cfd652daa8ae6ec481ca2315145e9a9047f55a2ac3971dd7a3b1';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing environment variable ${name} (run: source scripts/env.sh)`);
  return value;
}

export function loadAzureConfig(env: NodeJS.ProcessEnv = process.env): AzureConfig {
  return {
    subscriptionId: required(env, 'AZURE_SUBSCRIPTION_ID'),
    location: env.AZURE_LOCATION ?? 'westus2',
    coreResourceGroup: required(env, 'CORE_RESOURCE_GROUP'),
    buildResourceGroup: required(env, 'BUILD_RESOURCE_GROUP'),
    acrName: required(env, 'ACR_NAME'),
    acrLoginServer: required(env, 'ACR_LOGIN_SERVER'),
    serviceRepository: env.SERVICE_REPOSITORY ?? 'demo-service',
    keyVaultName: required(env, 'KEY_VAULT_NAME'),
    signingKeyId: required(env, 'SIGNING_KEY_ID'),
    stagingApp: required(env, 'STAGING_APP'),
    prodApp: required(env, 'PROD_APP'),
    builderImage: env.BUILDER_IMAGE ?? DEFAULT_BUILDER_IMAGE,
    buildGitRef: env.BUILD_GIT_REF ?? 'refs/heads/main',
  };
}
