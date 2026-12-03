// ACR helpers. The refresh token minted here is a credential: it must only ever be handed to the
// build server as a secret volume, never returned from an activity or logged.
import type { TokenCredential } from '@azure/identity';
import { ContainerRegistryClient, KnownContainerRegistryAudience } from '@azure/container-registry';

/** The fixed username ACR expects when the password is an ACR refresh token. */
export const ACR_TOKEN_USERNAME = '00000000-0000-0000-0000-000000000000';

/** Exchange the worker's Entra token for a short-lived (~3h) ACR refresh token. */
export async function mintAcrRefreshToken(credential: TokenCredential, loginServer: string): Promise<string> {
  const aad = await credential.getToken('https://management.azure.com/.default');
  if (!aad) throw new Error('Could not get an Entra token for the registry exchange');
  const body = new URLSearchParams({
    grant_type: 'access_token',
    service: loginServer,
    access_token: aad.token,
  });
  const res = await fetch(`https://${loginServer}/oauth2/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`ACR token exchange failed: HTTP ${res.status}`);
  const json = (await res.json()) as { refresh_token?: string };
  if (!json.refresh_token) throw new Error('ACR token exchange returned no refresh token');
  return json.refresh_token;
}

/** A Docker config.json that authenticates to one registry with an ACR refresh token. */
export function dockerConfigJson(loginServer: string, refreshToken: string): string {
  const auth = Buffer.from(`${ACR_TOKEN_USERNAME}:${refreshToken}`).toString('base64');
  return JSON.stringify({ auths: { [loginServer]: { auth } } });
}

export function registryClient(credential: TokenCredential, loginServer: string): ContainerRegistryClient {
  return new ContainerRegistryClient(`https://${loginServer}`, credential, {
    audience: KnownContainerRegistryAudience.AzureResourceManagerPublicCloud,
  });
}

/** Resolve `<repo>:<tag>` to its manifest digest. */
export async function resolveTagDigest(
  credential: TokenCredential,
  loginServer: string,
  repository: string,
  tag: string,
): Promise<string> {
  const props = await registryClient(credential, loginServer)
    .getArtifact(repository, tag)
    .getManifestProperties();
  return props.digest;
}
