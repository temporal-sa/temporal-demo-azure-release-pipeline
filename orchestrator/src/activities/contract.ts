// The activity contract the workflow depends on. Real implementations (Azure) and test doubles both
// implement this interface, so the workflow never imports activity code.
import type { CheckResult } from '../shared';

export interface BuildServerRef {
  name: string;
}

export interface ImageRef {
  /** Fully qualified, immutable reference: <registry>/<repo>@sha256:... */
  imageRef: string;
  digest: string;
}

export interface RevisionRef {
  revisionName: string;
  /** Revision-specific FQDN (not the app's load-balanced FQDN). */
  revisionFqdn: string;
  /** The app's public URL. */
  appUrl: string;
}

export interface HealthWatchResult {
  checks: number;
  failures: number;
  consecutiveFailures: number;
}

export interface ReleaseActivities {
  // Ephemeral build
  createBuildServer(input: {
    /** Deterministic name chosen by the workflow, so retries and teardown target the same server. */
    name: string;
    releaseId: string;
    service: string;
    commitSha: string;
    repoUrl: string;
  }): Promise<BuildServerRef>;
  /** Fails non-retryably as BuildFailed once `deadline` (ISO time) passes. */
  awaitBuild(input: { name: string; deadline: string }): Promise<{ logTail: string }>;
  resolveDigest(input: { service: string; commitSha: string }): Promise<ImageRef>;
  teardownBuildServer(input: { name: string }): Promise<void>;

  // Supply chain
  scanImage(input: { imageRef: string; severity: 'CRITICAL' | 'HIGH' }): Promise<{ summary: string }>;
  signImage(input: { imageRef: string }): Promise<void>;
  verifyImage(input: { imageRef: string }): Promise<void>;

  // Staging
  deployStaging(input: { imageRef: string; revisionSuffix: string }): Promise<{ revisionName: string }>;
  awaitRevisionReady(input: { app: 'staging' | 'prod'; revisionName: string }): Promise<RevisionRef>;
  runChecks(input: { baseUrl: string }): Promise<CheckResult[]>;

  // Production
  getActiveProdRevision(): Promise<{ revisionName: string } | null>;
  createProdRevision(input: { imageRef: string; revisionSuffix: string }): Promise<{ revisionName: string }>;
  setTraffic(input: { weights: { revisionName: string; weight: number }[] }): Promise<void>;
  watchHealth(input: {
    revisionFqdn: string;
    windowSeconds: number;
    intervalSeconds: number;
    failureThreshold: number;
  }): Promise<HealthWatchResult>;
  deactivateRevision(input: { revisionName: string }): Promise<void>;
}
