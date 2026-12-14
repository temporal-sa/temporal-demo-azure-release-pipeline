import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  isCancellation,
  log,
  proxyActivities,
  setHandler,
  upsertSearchAttributes,
  workflowInfo,
} from '@temporalio/workflow';
import type { Duration } from '@temporalio/common';
import { msToNumber } from '@temporalio/common/lib/time';
import type { ReleaseActivities } from '../activities/contract';
import {
  ApprovalDecisionInput,
  DEFAULT_CONFIG,
  ErrorTypes,
  ReleaseInput,
  ReleaseOutcome,
  ReleaseResult,
  ReleaseState,
  SA_AWAITING_APPROVAL,
  SA_COMMIT,
  SA_SERVICE,
  SA_STAGE,
  STAGES,
  StageName,
  shortSha,
} from '../shared';
import { approveReleaseUpdate, releaseStateQuery } from './definitions';

// --- Activity options ------------------------------------------------------------------------------
// Transient errors retry with backoff and no attempt limit; permanent errors are raised by activities
// as non-retryable ApplicationFailures. A step that keeps failing because of a worker bug therefore keeps
// retrying until a fixed worker is deployed (fix forward), instead of failing the release.
const retry = { initialInterval: '2s', backoffCoefficient: 2, maximumInterval: '30s' } as const;

// One set of options for every activity. Every activity heartbeats (the worker wraps them, see
// activities/heartbeat.ts), so a lost worker is noticed within ~30s whatever step it was running.
// The slowest steps (build, revision rollout) take a few minutes; 15 minutes is a generous ceiling.
const activities = proxyActivities<ReleaseActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry,
});

// --- Helpers ---------------------------------------------------------------------------------------

/** Deterministic build server name (ACI: lowercase letters, digits and hyphens, max 63 chars). */
export function buildServerName(service: string, commitSha: string): string {
  const svc = service
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 40);
  return `build-${svc}-${shortSha(commitSha)}`.replace(/-+/g, '-');
}

function failureReason(err: unknown): string {
  // Surface the innermost cause: an activity's ApplicationFailure message is more useful than the
  // "Activity task failed" wrapper.
  let e: unknown = err;
  while (e instanceof ActivityFailure && e.cause) e = e.cause;
  return e instanceof Error ? e.message : String(e);
}

function nowIso(): string {
  return new Date(Date.now()).toISOString();
}

// --- Workflow --------------------------------------------------------------------------------------

export async function releasePipeline(input: ReleaseInput): Promise<ReleaseResult> {
  const config = { ...DEFAULT_CONFIG, ...input.config };
  const sha = shortSha(input.commitSha);

  const state: ReleaseState = {
    releaseId: workflowInfo().workflowId,
    service: input.service,
    commitSha: input.commitSha,
    author: input.author,
    stage: 'build',
    stages: Object.fromEntries(STAGES.map((s) => [s, { status: 'pending' }])) as ReleaseState['stages'],
    build: { state: 'pending' },
    staging: {},
    approval: { awaiting: false },
    prod: { weight: 0 },
  };

  let decision: ApprovalDecisionInput | undefined;

  setHandler(releaseStateQuery, () => state);
  setHandler(
    approveReleaseUpdate,
    (d) => {
      decision = d;
      state.approval.reviewer = d.reviewer;
      state.approval.decision = d.decision;
      state.approval.reason = d.reason;
      state.approval.awaiting = false;
      return state.approval;
    },
    {
      // Validators are read-only: a rejected update never reaches history as a decision.
      validator: (d) => {
        if (!state.approval.awaiting || decision !== undefined) {
          throw new Error(`Release is not awaiting approval (current stage: ${state.stage})`);
        }
        if (!d?.reviewer?.trim()) throw new Error('A reviewer is required');
        if (d.decision !== 'approve' && d.decision !== 'reject') {
          throw new Error('Decision must be "approve" or "reject"');
        }
        if (d.reviewer.trim().toLowerCase() === input.author.trim().toLowerCase()) {
          throw new Error(`Self-approval is not allowed: ${d.reviewer} authored this change`);
        }
      },
    },
  );

  upsertSearchAttributes([
    { key: SA_SERVICE, value: input.service },
    { key: SA_COMMIT, value: input.commitSha },
    { key: SA_STAGE, value: 'build' },
    { key: SA_AWAITING_APPROVAL, value: false },
  ]);

  async function stage<T>(name: StageName, fn: () => Promise<T>): Promise<T> {
    state.stage = name;
    state.stages[name] = { status: 'running', startedAt: nowIso() };
    upsertSearchAttributes([{ key: SA_STAGE, value: name }]);
    try {
      const result = await fn();
      state.stages[name] = { ...state.stages[name], status: 'succeeded', endedAt: nowIso() };
      return result;
    } catch (err) {
      state.stages[name] = {
        ...state.stages[name],
        // Keep "rolled-back" when the stage already undid its own changes.
        status: state.stages[name].status === 'rolled-back' ? 'rolled-back' : 'failed',
        endedAt: nowIso(),
        detail: isCancellation(err) ? 'cancelled' : failureReason(err),
      };
      throw err;
    }
  }

  function finish(outcome: ReleaseOutcome): ReleaseResult {
    state.outcome = outcome;
    state.stage = 'done';
    for (const s of STAGES) if (state.stages[s].status === 'pending') state.stages[s].status = 'skipped';
    upsertSearchAttributes([
      { key: SA_STAGE, value: outcome.status },
      { key: SA_AWAITING_APPROVAL, value: false },
    ]);
    return { outcome, imageRef: state.imageRef, prodRevision: state.prod.newRevision };
  }

  try {
    // 1. Build on an ephemeral server, which is always torn down as soon as the build ends.
    const serverName = buildServerName(input.service, input.commitSha);
    state.build = { state: 'provisioning', serverName, startedAt: nowIso() };
    // Bounds the whole build, including new attempts after a lost worker; enforced by awaitBuild.
    const buildDeadline = new Date(Date.now() + config.buildTimeoutSeconds * 1000).toISOString();
    await stage('build', async () => {
      try {
        await activities.createBuildServer({
          name: serverName,
          releaseId: state.releaseId,
          service: input.service,
          commitSha: input.commitSha,
          repoUrl: input.repoUrl,
        });
        state.build.state = 'building';
        await activities.awaitBuild({ name: serverName, deadline: buildDeadline });
        const image = await activities.resolveDigest({ service: input.service, commitSha: input.commitSha });
        state.imageRef = image.imageRef;
        state.digest = image.digest;
        state.build.state = 'finished';
      } catch (err) {
        state.build.state = 'failed';
        throw err;
      } finally {
        await CancellationScope.nonCancellable(() => activities.teardownBuildServer({ name: serverName }));
      }
    });
    const imageRef = state.imageRef!;

    // 2. Supply chain: vulnerability gate, sign, verify before staging.
    await stage('scan', async () => {
      const { summary } = await activities.scanImage({ imageRef, severity: config.scanSeverity });
      state.scanSummary = summary;
    });
    await stage('sign', () => activities.signImage({ imageRef }));
    await stage('verify-staging', () => activities.verifyImage({ imageRef }));

    // 3. Staging.
    await stage('staging-deploy', async () => {
      const { revisionName } = await activities.deployStaging({ imageRef, revisionSuffix: sha });
      const ready = await activities.awaitRevisionReady({ app: 'staging', revisionName });
      state.staging.url = ready.appUrl;
      // Check the new revision directly: right after it's ready, the app URL can still route to the
      // previous revision for a few seconds.
      state.staging.revisionUrl = `https://${ready.revisionFqdn}`;
    });
    await stage('staging-checks', async () => {
      const results = await activities.runChecks({ baseUrl: state.staging.revisionUrl! });
      state.staging.checks = results;
      const failed = results.filter((r) => !r.passed);
      if (failed.length > 0) {
        throw ApplicationFailure.create({
          type: ErrorTypes.CheckFailed,
          message: `Staging check failed: ${failed.map((f) => `${f.name} (${f.detail})`).join('; ')}`,
        });
      }
    });

    // 4. Approval gate: a durable wait, cheap for hours or days.
    const approved = await stage('approval', async () => {
      const timeoutMs = msToNumber(config.approvalTimeout as Duration);
      state.approval = { awaiting: true, deadline: new Date(Date.now() + timeoutMs).toISOString() };
      upsertSearchAttributes([{ key: SA_AWAITING_APPROVAL, value: true }]);
      const decided = await condition(() => decision !== undefined, timeoutMs);
      state.approval.awaiting = false;
      upsertSearchAttributes([{ key: SA_AWAITING_APPROVAL, value: false }]);
      if (!decided) return 'expired' as const;
      return decision!.decision === 'approve' ? ('approved' as const) : ('rejected' as const);
    });
    if (approved === 'expired') {
      state.stages.approval.detail = 'expired without a decision';
      return finish({ status: 'expired', stage: 'approval', reason: 'No decision before the deadline' });
    }
    if (approved === 'rejected') {
      state.stages.approval.detail = `rejected by ${decision!.reviewer}`;
      return finish({
        status: 'rejected',
        stage: 'approval',
        reason: decision!.reason ?? `Rejected by ${decision!.reviewer}`,
      });
    }
    state.stages.approval.detail = `approved by ${decision!.reviewer}`;

    // 5. Verify again, then roll out progressively with automatic rollback.
    await stage('verify-prod', () => activities.verifyImage({ imageRef }));
    await stage('prod-rollout', () => rollOutToProd(imageRef));

    return finish({ status: 'succeeded' });
  } catch (err) {
    const failedStage = state.stage === 'done' ? undefined : state.stage;
    if (isCancellation(err)) {
      finish({ status: 'cancelled', stage: failedStage, reason: 'Release cancelled' });
      throw err;
    }
    const reason = failureReason(err);
    finish({ status: 'failed', stage: failedStage, reason });
    log.warn('Release failed', { stage: failedStage, reason });
    throw ApplicationFailure.create({
      type: ErrorTypes.ReleaseFailed,
      message: `Release failed at ${failedStage}: ${reason}`,
      details: [state.outcome],
      cause: err instanceof Error ? err : undefined,
    });
  }

  async function rollOutToProd(imageRef: string): Promise<void> {
    const previous = await activities.getActiveProdRevision();
    state.prod.previousRevision = previous?.revisionName;

    try {
      const { revisionName } = await activities.createProdRevision({ imageRef, revisionSuffix: sha });
      state.prod.newRevision = revisionName;
      const ready = await activities.awaitRevisionReady({ app: 'prod', revisionName });
      state.prod.newRevisionFqdn = ready.revisionFqdn;
      state.prod.url = ready.appUrl;

      if (!previous) {
        // First release: nothing to shift from. Check health before sending it all the traffic.
        await watchHealth(revisionName, ready.revisionFqdn, config.healthCheckIntervalSeconds * 3);
        await activities.setTraffic({ weights: [{ revisionName, weight: 100 }] });
        state.prod.weight = 100;
        return;
      }

      for (const weight of config.trafficWeights) {
        await activities.setTraffic({
          weights: [
            { revisionName, weight },
            { revisionName: previous.revisionName, weight: 100 - weight },
          ],
        });
        state.prod.weight = weight;
        if (weight < 100) await watchHealth(revisionName, ready.revisionFqdn, config.watchWindowSeconds);
      }
      await activities.deactivateRevision({ revisionName: previous.revisionName });
    } catch (err) {
      await CancellationScope.nonCancellable(() => rollback(previous?.revisionName));
      throw err;
    }
  }

  async function watchHealth(revisionName: string, fqdn: string, windowSeconds: number): Promise<void> {
    state.prod.watchEndsAt = new Date(Date.now() + windowSeconds * 1000).toISOString();
    const result = await activities.watchHealth({
      revisionFqdn: fqdn,
      windowSeconds,
      intervalSeconds: config.healthCheckIntervalSeconds,
      failureThreshold: config.healthFailureThreshold,
    });
    state.prod.lastHealth = {
      healthy: true,
      consecutiveFailures: result.consecutiveFailures,
      checks: result.checks,
    };
    state.prod.watchEndsAt = undefined;
    log.info('Health watch passed', { revisionName, ...result });
  }

  async function rollback(previousRevision: string | undefined): Promise<void> {
    const newRevision = state.prod.newRevision;
    state.prod.watchEndsAt = undefined;
    if (previousRevision) {
      await activities.setTraffic({ weights: [{ revisionName: previousRevision, weight: 100 }] });
    }
    state.prod.weight = 0;
    if (newRevision) await activities.deactivateRevision({ revisionName: newRevision });
    state.stages['prod-rollout'].status = 'rolled-back';
  }
}
