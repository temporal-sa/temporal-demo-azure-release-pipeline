// Scan, sign and verify by digest (design D5). Registry credentials are minted inside each
// activity and passed to the CLI through its environment, so they never reach workflow history.
import { ApplicationFailure, Context, log } from '@temporalio/activity';
import type { TokenCredential } from '@azure/identity';
import type { AzureConfig } from '../azure/config';
import { ErrorTypes, type ReleaseConfig, type SignResult, type VerifyResult } from '../shared';
import { ACR_TOKEN_USERNAME, mintAcrRefreshToken } from '../azure/registry';
import { runTool, summarizeTrivy, tail, trivySeverityFlag } from '../azure/tools';

export interface SupplyChainDeps {
  cfg: AzureConfig;
  credential: TokenCredential;
}

export function createSupplyChainActivities(deps: SupplyChainDeps) {
  const { cfg, credential } = deps;

  async function registryEnv(prefix: 'TRIVY' | 'NOTATION'): Promise<Record<string, string>> {
    const token = await mintAcrRefreshToken(credential, cfg.acrLoginServer);
    return { [`${prefix}_USERNAME`]: ACR_TOKEN_USERNAME, [`${prefix}_PASSWORD`]: token };
  }

  function assertDigestRef(imageRef: string) {
    if (!/@sha256:[0-9a-f]{64}$/.test(imageRef)) {
      throw ApplicationFailure.nonRetryable(`Refusing to act on a mutable reference: ${imageRef}`);
    }
  }

  return {
    async scanImage({
      imageRef,
      severity,
    }: {
      imageRef: string;
      severity: ReleaseConfig['scanSeverity'];
    }): Promise<{ summary: string }> {
      assertDigestRef(imageRef);
      const signal = Context.current().cancellationSignal;
      const levels = trivySeverityFlag(severity);
      const label = levels.split(',').join(' or ');
      const r = await runTool(
        'trivy',
        ['image', '--quiet', '--format', 'json', '--severity', levels, '--exit-code', '1', imageRef],
        await registryEnv('TRIVY'),
        signal,
      );
      if (r.exitCode === 0) {
        const s = summarizeTrivy(r.stdout);
        return { summary: `No ${label} vulnerabilities (${s.total} at that severity)` };
      }
      if (r.exitCode === 1) {
        const s = summarizeTrivy(r.stdout);
        const shown = s.ids.slice(0, 5).join(', ');
        throw ApplicationFailure.nonRetryable(
          `Vulnerability gate: ${s.total} ${label} finding(s): ${shown}${s.ids.length > 5 ? ', ...' : ''}`,
          ErrorTypes.VulnerabilityGateFailed,
          s,
        );
      }
      throw new Error(`trivy failed (exit ${r.exitCode}): ${tail(r.stderr)}`); // retryable (e.g. DB download)
    },

    async signImage({ imageRef }: { imageRef: string }): Promise<SignResult> {
      assertDigestRef(imageRef);
      const r = await runTool(
        'notation',
        [
          'sign',
          '--signature-format',
          'cose',
          '--id',
          cfg.signingKeyId,
          '--plugin',
          'azure-kv',
          '--plugin-config',
          'self_signed=true',
          imageRef,
        ],
        await registryEnv('NOTATION'),
      );
      if (r.exitCode !== 0) throw new Error(`notation sign failed (exit ${r.exitCode}): ${tail(r.stderr)}`);
      log.info('Image signed', { imageRef });
      return {
        imageRef,
        keyId: cfg.signingKeyId,
        signatureFormat: 'cose',
        message: tail(r.stdout, 1).trim() || 'signed',
      };
    },

    async verifyImage({ imageRef }: { imageRef: string }): Promise<VerifyResult> {
      assertDigestRef(imageRef);
      const r = await runTool('notation', ['verify', imageRef], await registryEnv('NOTATION'));
      if (r.exitCode !== 0) {
        throw ApplicationFailure.nonRetryable(
          `Signature verification failed: ${tail(r.stderr || r.stdout, 4)}`,
          ErrorTypes.SignatureInvalid,
        );
      }
      return { imageRef, verified: true, message: tail(r.stdout, 1).trim() || 'verified' };
    },
  };
}
