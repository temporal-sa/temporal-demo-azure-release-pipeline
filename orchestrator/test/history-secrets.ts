// Scans every payload in a workflow history for credential-shaped keys or values.
import type { temporal } from '@temporalio/proto';

const SUSPICIOUS_KEY = /(token|password|passwd|secret|api[-_]?key|credential|authorization)/i;
const SUSPICIOUS_VALUE =
  /(eyJ[A-Za-z0-9_-]{10,}\.|Bearer\s+[A-Za-z0-9._-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

function* payloadsOf(node: unknown): Generator<string> {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) yield* payloadsOf(n);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.data instanceof Uint8Array && obj.metadata) {
    yield Buffer.from(obj.data).toString('utf8');
    return;
  }
  for (const v of Object.values(obj)) yield* payloadsOf(v);
}

function suspiciousKeys(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
    ...(SUSPICIOUS_KEY.test(k) ? [`${path}${k}`] : []),
    ...suspiciousKeys(v, `${path}${k}.`),
  ]);
}

/** Returns a list of findings; empty means the history looks credential-free. */
export function findSecretsInHistory(history: temporal.api.history.v1.IHistory): string[] {
  const findings: string[] = [];
  for (const raw of payloadsOf(history.events)) {
    if (SUSPICIOUS_VALUE.test(raw)) findings.push(`credential-like value: ${raw.slice(0, 60)}...`);
    try {
      findings.push(...suspiciousKeys(JSON.parse(raw)).map((k) => `credential-like key: ${k}`));
    } catch {
      // not JSON
    }
  }
  return findings;
}
