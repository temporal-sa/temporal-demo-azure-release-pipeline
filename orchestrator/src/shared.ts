// Types and constants shared by the workflow, activities, worker, trigger and dashboard.
// Must stay free of Node.js-only imports: the workflow sandbox imports this file.
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';

export const TASK_QUEUE = 'release-orchestrator';

export const SA_SERVICE = defineSearchAttributeKey('ReleaseService', SearchAttributeType.KEYWORD);
export const SA_COMMIT = defineSearchAttributeKey('ReleaseCommit', SearchAttributeType.KEYWORD);
export const SA_STAGE = defineSearchAttributeKey('ReleaseStage', SearchAttributeType.KEYWORD);
export const SA_AWAITING_APPROVAL = defineSearchAttributeKey('AwaitingApproval', SearchAttributeType.BOOL);

export function releaseWorkflowId(service: string, commitSha: string): string {
  return `release-${service}-${commitSha}`;
}

export function shortSha(commitSha: string): string {
  return commitSha.slice(0, 7).toLowerCase();
}

export const STAGES = [
  'build',
  'scan',
  'sign',
  'verify-staging',
  'staging-deploy',
  'staging-checks',
  'approval',
  'verify-prod',
  'prod-rollout',
] as const;
export type StageName = (typeof STAGES)[number];

export type StageStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'rolled-back';

export interface StageState {
  status: StageStatus;
  startedAt?: string;
  endedAt?: string;
  detail?: string;
}

export interface ReleaseConfig {
  /** Traffic weights for the new prod revision, ending at 100. */
  trafficWeights: number[];
  /** Health-watch window held at each weight below 100. */
  watchWindowSeconds: number;
  healthCheckIntervalSeconds: number;
  /** Consecutive failed health checks that count as unhealthy. */
  healthFailureThreshold: number;
  /** How long to wait for an approval decision, e.g. "24 hours" or "45 seconds". */
  approvalTimeout: string;
  /** Upper bound for the whole build, including retries after worker loss (enforced by awaitBuild). */
  buildTimeoutSeconds: number;
  /** Lowest vulnerability severity that fails the release. */
  scanSeverity: 'CRITICAL' | 'HIGH';
}

export const DEFAULT_CONFIG: ReleaseConfig = {
  trafficWeights: [10, 50, 100],
  watchWindowSeconds: 120,
  healthCheckIntervalSeconds: 5,
  healthFailureThreshold: 3,
  approvalTimeout: '24 hours',
  buildTimeoutSeconds: 15 * 60,
  scanSeverity: 'CRITICAL',
};

/** Short timings for a live session. */
export const STAGE_PROFILE: Partial<ReleaseConfig> = {
  watchWindowSeconds: 20,
  healthCheckIntervalSeconds: 3,
  approvalTimeout: '10 minutes',
};

export interface ReleaseInput {
  service: string;
  commitSha: string;
  /** Git URL the build server clones, e.g. https://github.com/org/repo.git */
  repoUrl: string;
  /** GitHub login of the merged PR's author. */
  author: string;
  config?: Partial<ReleaseConfig>;
}

export interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

export type ReleaseOutcomeStatus = 'succeeded' | 'failed' | 'rejected' | 'expired' | 'cancelled';

export interface ReleaseOutcome {
  status: ReleaseOutcomeStatus;
  stage?: StageName;
  reason?: string;
}

export interface ApprovalState {
  awaiting: boolean;
  deadline?: string;
  reviewer?: string;
  decision?: 'approve' | 'reject';
  reason?: string;
}

export interface ProdState {
  previousRevision?: string;
  newRevision?: string;
  newRevisionFqdn?: string;
  url?: string;
  weight: number;
  watchEndsAt?: string;
  lastHealth?: { healthy: boolean; consecutiveFailures: number; checks: number };
}

export interface ReleaseState {
  releaseId: string;
  service: string;
  commitSha: string;
  author: string;
  stage: StageName | 'done';
  stages: Record<StageName, StageState>;
  build: {
    state: 'pending' | 'provisioning' | 'building' | 'finished' | 'failed';
    serverName?: string;
    startedAt?: string;
  };
  imageRef?: string;
  digest?: string;
  scanSummary?: string;
  staging: { url?: string; revisionUrl?: string; checks?: CheckResult[] };
  approval: ApprovalState;
  prod: ProdState;
  outcome?: ReleaseOutcome;
}

export interface ApprovalDecisionInput {
  reviewer: string;
  decision: 'approve' | 'reject';
  reason?: string;
}

export interface ReleaseResult {
  outcome: ReleaseOutcome;
  imageRef?: string;
  prodRevision?: string;
}

/** Error types raised by activities for permanent failures (never retried). */
export const ErrorTypes = {
  BuildFailed: 'BuildFailed',
  VulnerabilityGateFailed: 'VulnerabilityGateFailed',
  SignatureInvalid: 'SignatureInvalid',
  CheckFailed: 'CheckFailed',
  Unhealthy: 'Unhealthy',
  ReleaseFailed: 'ReleaseFailed',
} as const;

// --- Activity results ------------------------------------------------------------------------------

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

export interface TeardownResult {
  name: string;
  /** already-gone: nothing to delete (a retry after a successful delete, or never created). */
  result: 'deleted' | 'already-gone';
}

export interface SignResult {
  imageRef: string;
  /** Key Vault certificate used to sign (versionless ID). */
  keyId: string;
  signatureFormat: 'cose';
  /** notation's own confirmation line. */
  message: string;
}

export interface VerifyResult {
  imageRef: string;
  verified: true;
  /** notation's own confirmation line. */
  message: string;
}

export interface TrafficResult {
  app: string;
  traffic: { revisionName: string; weight: number }[];
}

export interface DeactivateResult {
  revisionName: string;
  result: 'deactivated' | 'not-found';
}

export interface HealthWatchResult {
  checks: number;
  failures: number;
  consecutiveFailures: number;
}
