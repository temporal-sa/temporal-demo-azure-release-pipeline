// Container Apps helpers: pure mapping functions (unit-tested) plus small ARM wrappers.
import type { ContainerApp, Revision, TrafficWeight } from '@azure/arm-appcontainers';

/** Revision suffixes must start with a letter; short SHAs often don't. */
export function revisionSuffixFor(shortSha: string): string {
  return `sha-${shortSha}`.toLowerCase();
}

export function revisionNameFor(appName: string, suffix: string): string {
  return `${appName}--${suffix}`;
}

/**
 * The revision currently taking traffic. A `latestRevision: true` entry resolves to the app's
 * latest ready revision. Returns null when nothing takes traffic.
 */
export function activeRevisionOf(app: ContainerApp): string | null {
  const traffic = app.configuration?.ingress?.traffic ?? [];
  const top = [...traffic].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))[0];
  if (!top || !top.weight) return null;
  if (top.revisionName) return top.revisionName;
  if (top.latestRevision) return app.latestReadyRevisionName ?? app.latestRevisionName ?? null;
  return null;
}

/** Traffic weights pinned to named revisions (anything omitted gets 0%). */
export function pinnedTraffic(weights: { revisionName: string; weight: number }[]): TrafficWeight[] {
  return weights.filter((w) => w.weight > 0).map((w) => ({ revisionName: w.revisionName, weight: w.weight }));
}

export type RevisionReadiness =
  { ready: true } | { ready: false; failed: false } | { ready: false; failed: true; detail: string };

export function revisionReadiness(rev: Revision): RevisionReadiness {
  if (rev.provisioningState === 'Failed') {
    return { ready: false, failed: true, detail: rev.provisioningError ?? 'revision provisioning failed' };
  }
  if (rev.healthState === 'Unhealthy' || rev.runningState === 'Failed') {
    return {
      ready: false,
      failed: true,
      detail: `revision ${rev.runningState ?? ''} ${rev.healthState ?? ''}`.trim(),
    };
  }
  const running = rev.runningState === 'Running' || rev.runningState === 'RunningAtMaxScale';
  if (rev.provisioningState === 'Provisioned' && running && rev.healthState === 'Healthy')
    return { ready: true };
  return { ready: false, failed: false };
}

/** A copy of the app's template with the first container's image replaced. */
export function templateWithImage(
  app: ContainerApp,
  imageRef: string,
  revisionSuffix: string,
): ContainerApp['template'] {
  const template = structuredClone(app.template ?? {});
  const containers = template.containers ?? [];
  if (containers.length === 0) throw new Error(`App ${app.name} has no containers`);
  containers[0] = { ...containers[0], image: imageRef };
  return { ...template, containers, revisionSuffix };
}
