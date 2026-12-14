// Runs the supply-chain CLIs (trivy, notation) installed on the worker host (design D5).
import { spawn } from 'node:child_process';

export const REQUIRED_TOOLS = ['trivy', 'notation'] as const;

export interface ToolResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run a CLI. `secretEnv` values are passed via the environment only, never argv, and never logged. */
export function runTool(
  cmd: string,
  args: string[],
  secretEnv: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...secretEnv }, signal });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
  });
}

/** Startup check: refuse to run a worker that can't scan or sign. */
export async function assertToolsInstalled(): Promise<void> {
  const missing: string[] = [];
  for (const tool of REQUIRED_TOOLS) {
    try {
      const r = await runTool(tool, ['version']);
      if (r.exitCode !== 0) missing.push(tool);
    } catch {
      missing.push(tool);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required tools on PATH: ${missing.join(', ')}. See README "Worker prerequisites".`,
    );
  }
  const plugins = await runTool('notation', ['plugin', 'ls']);
  if (!plugins.stdout.includes('azure-kv')) {
    throw new Error('The Notation azure-kv plugin is not installed. See README "Worker prerequisites".');
  }
  const policy = await runTool('notation', ['policy', 'show']);
  if (policy.exitCode !== 0 || !policy.stdout.includes('release-pipeline')) {
    throw new Error('No release-pipeline Notation trust policy on this host. Run scripts/setup-notation.sh.');
  }
}

export interface TrivySummary {
  total: number;
  ids: string[];
}

/**
 * Trivy's `--severity` is an exact list, not a threshold: `HIGH` alone would miss CRITICAL findings.
 * A threshold therefore expands to itself plus every severity above it.
 */
const SEVERITIES_AT_OR_ABOVE = { CRITICAL: ['CRITICAL'], HIGH: ['HIGH', 'CRITICAL'] } as const;

/** The value for `trivy --severity` that fails on `threshold` and anything more severe. */
export function trivySeverityFlag(threshold: 'CRITICAL' | 'HIGH'): string {
  return SEVERITIES_AT_OR_ABOVE[threshold].join(',');
}

/** Summarize vulnerabilities from `trivy image --format json` output. */
export function summarizeTrivy(json: string): TrivySummary {
  const report = JSON.parse(json) as { Results?: { Vulnerabilities?: { VulnerabilityID: string }[] }[] };
  const ids = (report.Results ?? []).flatMap((r) => (r.Vulnerabilities ?? []).map((v) => v.VulnerabilityID));
  return { total: ids.length, ids: [...new Set(ids)] };
}

/** Last non-empty lines of a tool's output, for error messages. */
export function tail(text: string, lines = 8): string {
  return text.trim().split('\n').slice(-lines).join('\n');
}
