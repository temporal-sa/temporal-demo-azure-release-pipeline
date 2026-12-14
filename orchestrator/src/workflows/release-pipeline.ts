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
import type { Duration, SearchAttributeUpdatePair } from '@temporalio/common';
import { msToNumber } from '@temporalio/common/lib/time';
import type { ReleaseActivities } from '../activities/contract';
import {
  ApprovalDecisionInput,
  DEFAULT_CONFIG,
  ErrorTypes,
  ReleaseConfig,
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

function initialState(input: ReleaseInput): ReleaseState {
  return {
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
}

// --- Workflow --------------------------------------------------------------------------------------

export async function releasePipeline(input: ReleaseInput): Promise<ReleaseResult> {
  return new Release(input).run();
}

type ApprovalResult = 'approved' | 'rejected' | 'expired';

/** One release. Holds the queryable state; each step of the pipeline is a method. */
class Release {
  private readonly config: ReleaseConfig;
  private readonly sha: string;
  private readonly state: ReleaseState;
  private decision: ApprovalDecisionInput | undefined;

  constructor(private readonly input: ReleaseInput) {
    this.config = { ...DEFAULT_CONFIG, ...input.config };
    this.sha = shortSha(input.commitSha);
    this.state = initialState(input);
    // Handlers are registered before the first await, so no query or update is missed.
    this.registerHandlers();
  }

  async run(): Promise<ReleaseResult> {
    this.initSearchAttributes();
    try {
      const imageRef = await this.buildImage();
      await this.checkAndSignImage(imageRef);
      await this.deployAndCheckStaging(imageRef);

      const approval = await this.awaitApproval();
      if (approval !== 'approved') return this.finishWithoutApproval(approval);

      await this.verifyAndRollOutToProd(imageRef);
      return this.finish({ status: 'succeeded' });
    } catch (err) {
      throw this.recordFailure(err);
    }
  }

  // --- Search attributes ----------------------------------------------------------------------------

  private initSearchAttributes(): void {
    this.setSearchAttributes({
      service: this.input.service,
      commit: this.input.commitSha,
      stage: 'build',
      awaitingApproval: false,
    });
  }

  /** Updates only the search attributes given; the others keep their values. */
  private setSearchAttributes(fields: {
    service?: string;
    commit?: string;
    stage?: string;
    awaitingApproval?: boolean;
  }): void {
    const updates: SearchAttributeUpdatePair[] = [];
    if (fields.service !== undefined) updates.push({ key: SA_SERVICE, value: fields.service });
    if (fields.commit !== undefined) updates.push({ key: SA_COMMIT, value: fields.commit });
    if (fields.stage !== undefined) updates.push({ key: SA_STAGE, value: fields.stage });
    if (fields.awaitingApproval !== undefined) {
      updates.push({ key: SA_AWAITING_APPROVAL, value: fields.awaitingApproval });
    }
    upsertSearchAttributes(updates);
  }

  // --- Handlers -------------------------------------------------------------------------------------

  private registerHandlers(): void {
    const { state } = this;
    setHandler(releaseStateQuery, () => state);
    setHandler(
      approveReleaseUpdate,
      (d) => {
        this.decision = d;
        state.approval.reviewer = d.reviewer;
        state.approval.decision = d.decision;
        state.approval.reason = d.reason;
        state.approval.awaiting = false;
        return state.approval;
      },
      {
        // Validators are read-only: a rejected update never reaches history as a decision.
        validator: (d) => {
          if (!state.approval.awaiting || this.decision !== undefined) {
            throw new Error(`Release is not awaiting approval (current stage: ${state.stage})`);
          }
          if (!d?.reviewer?.trim()) throw new Error('A reviewer is required');
          if (d.decision !== 'approve' && d.decision !== 'reject') {
            throw new Error('Decision must be "approve" or "reject"');
          }
          if (d.reviewer.trim().toLowerCase() === this.input.author.trim().toLowerCase()) {
            throw new Error(`Self-approval is not allowed: ${d.reviewer} authored this change`);
          }
        },
      },
    );
  }

  // --- Stage bookkeeping ----------------------------------------------------------------------------

  /** Runs one stage, recording its status and timings and updating the stage search attribute. */
  private async runStage<T>(name: StageName, fn: () => Promise<T>): Promise<T> {
    const { state } = this;
    state.stage = name;
    state.stages[name] = { status: 'running', startedAt: nowIso() };
    this.setSearchAttributes({ stage: name });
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

  private finish(outcome: ReleaseOutcome): ReleaseResult {
    const { state } = this;
    state.outcome = outcome;
    state.stage = 'done';
    for (const s of STAGES) if (state.stages[s].status === 'pending') state.stages[s].status = 'skipped';
    this.setSearchAttributes({ stage: outcome.status, awaitingApproval: false });
    return { outcome, imageRef: state.imageRef, prodRevision: state.prod.newRevision };
  }

  /** Records a cancelled or failed release and returns the error the workflow should throw. */
  private recordFailure(err: unknown): unknown {
    const failedStage = this.state.stage === 'done' ? undefined : this.state.stage;
    if (isCancellation(err)) {
      this.finish({ status: 'cancelled', stage: failedStage, reason: 'Release cancelled' });
      return err;
    }
    const reason = failureReason(err);
    this.finish({ status: 'failed', stage: failedStage, reason });
    log.warn('Release failed', { stage: failedStage, reason });
    return ApplicationFailure.create({
      type: ErrorTypes.ReleaseFailed,
      message: `Release failed at ${failedStage}: ${reason}`,
      details: [this.state.outcome],
      cause: err instanceof Error ? err : undefined,
    });
  }

  // --- 1. Build -------------------------------------------------------------------------------------

  /** Builds on an ephemeral server, which is always torn down as soon as the build ends. */
  private async buildImage(): Promise<string> {
    const { input, state } = this;
    const serverName = buildServerName(input.service, input.commitSha);
    state.build = { state: 'provisioning', serverName, startedAt: nowIso() };
    // Bounds the whole build, including new attempts after a lost worker; enforced by awaitBuild.
    const buildDeadline = new Date(Date.now() + this.config.buildTimeoutSeconds * 1000).toISOString();
    await this.runStage('build', async () => {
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
    return state.imageRef!;
  }

  // --- 2. Supply chain ------------------------------------------------------------------------------

  /** Vulnerability gate, sign, and verify before staging. */
  private async checkAndSignImage(imageRef: string): Promise<void> {
    await this.runStage('scan', async () => {
      const { summary } = await activities.scanImage({ imageRef, severity: this.config.scanSeverity });
      this.state.scanSummary = summary;
    });
    await this.runStage('sign', () => activities.signImage({ imageRef }));
    await this.runStage('verify-staging', () => activities.verifyImage({ imageRef }));
  }

  // --- 3. Staging -----------------------------------------------------------------------------------

  private async deployAndCheckStaging(imageRef: string): Promise<void> {
    const { staging } = this.state;
    await this.runStage('staging-deploy', async () => {
      const { revisionName } = await activities.deployStaging({ imageRef, revisionSuffix: this.sha });
      const ready = await activities.awaitRevisionReady({ app: 'staging', revisionName });
      staging.url = ready.appUrl;
      // Check the new revision directly: right after it's ready, the app URL can still route to the
      // previous revision for a few seconds.
      staging.revisionUrl = `https://${ready.revisionFqdn}`;
    });
    await this.runStage('staging-checks', async () => {
      const results = await activities.runChecks({ baseUrl: staging.revisionUrl! });
      staging.checks = results;
      const failed = results.filter((r) => !r.passed);
      if (failed.length > 0) {
        throw ApplicationFailure.create({
          type: ErrorTypes.CheckFailed,
          message: `Staging check failed: ${failed.map((f) => `${f.name} (${f.detail})`).join('; ')}`,
        });
      }
    });
  }

  // --- 4. Approval ----------------------------------------------------------------------------------

  /** A durable wait for a decision, cheap for hours or days. */
  private async awaitApproval(): Promise<ApprovalResult> {
    const { state } = this;
    const result = await this.runStage('approval', async (): Promise<ApprovalResult> => {
      const timeoutMs = msToNumber(this.config.approvalTimeout as Duration);
      state.approval = { awaiting: true, deadline: new Date(Date.now() + timeoutMs).toISOString() };
      this.setSearchAttributes({ awaitingApproval: true });
      const decided = await condition(() => this.decision !== undefined, timeoutMs);
      state.approval.awaiting = false;
      this.setSearchAttributes({ awaitingApproval: false });
      if (!decided) return 'expired';
      return this.decision!.decision === 'approve' ? 'approved' : 'rejected';
    });
    if (result === 'approved') state.stages.approval.detail = `approved by ${this.decision!.reviewer}`;
    return result;
  }

  private finishWithoutApproval(result: 'rejected' | 'expired'): ReleaseResult {
    const { state } = this;
    if (result === 'expired') {
      state.stages.approval.detail = 'expired without a decision';
      return this.finish({ status: 'expired', stage: 'approval', reason: 'No decision before the deadline' });
    }
    const { reviewer, reason } = this.decision!;
    state.stages.approval.detail = `rejected by ${reviewer}`;
    return this.finish({
      status: 'rejected',
      stage: 'approval',
      reason: reason ?? `Rejected by ${reviewer}`,
    });
  }

  // --- 5. Production --------------------------------------------------------------------------------

  /** Verifies the image again, then rolls it out progressively. */
  private async verifyAndRollOutToProd(imageRef: string): Promise<void> {
    await this.runStage('verify-prod', () => activities.verifyImage({ imageRef }));
    await this.runStage('prod-rollout', () => this.rollOutToProd(imageRef));
  }

  /** Progressive rollout with health watches; any failure rolls back to the previous revision. */
  private async rollOutToProd(imageRef: string): Promise<void> {
    const { prod } = this.state;
    const previous = await activities.getActiveProdRevision();
    prod.previousRevision = previous?.revisionName;

    try {
      const { revisionName } = await activities.createProdRevision({ imageRef, revisionSuffix: this.sha });
      prod.newRevision = revisionName;
      const ready = await activities.awaitRevisionReady({ app: 'prod', revisionName });
      prod.newRevisionFqdn = ready.revisionFqdn;
      prod.url = ready.appUrl;

      if (!previous) {
        // First release: nothing to shift from. Check health before sending it all the traffic.
        await this.watchHealth(revisionName, ready.revisionFqdn, this.config.healthCheckIntervalSeconds * 3);
        await activities.setTraffic({ weights: [{ revisionName, weight: 100 }] });
        prod.weight = 100;
        return;
      }

      for (const weight of this.config.trafficWeights) {
        await activities.setTraffic({
          weights: [
            { revisionName, weight },
            { revisionName: previous.revisionName, weight: 100 - weight },
          ],
        });
        prod.weight = weight;
        if (weight < 100)
          await this.watchHealth(revisionName, ready.revisionFqdn, this.config.watchWindowSeconds);
      }
      await activities.deactivateRevision({ revisionName: previous.revisionName });
    } catch (err) {
      await CancellationScope.nonCancellable(() => this.rollback(previous?.revisionName));
      throw err;
    }
  }

  private async watchHealth(revisionName: string, fqdn: string, windowSeconds: number): Promise<void> {
    const { prod } = this.state;
    prod.watchEndsAt = new Date(Date.now() + windowSeconds * 1000).toISOString();
    const result = await activities.watchHealth({
      revisionFqdn: fqdn,
      windowSeconds,
      intervalSeconds: this.config.healthCheckIntervalSeconds,
      failureThreshold: this.config.healthFailureThreshold,
    });
    prod.lastHealth = {
      healthy: true,
      consecutiveFailures: result.consecutiveFailures,
      checks: result.checks,
    };
    prod.watchEndsAt = undefined;
    log.info('Health watch passed', { revisionName, ...result });
  }

  private async rollback(previousRevision: string | undefined): Promise<void> {
    const { state } = this;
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
