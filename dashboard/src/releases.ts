// Reads releases from Temporal and sends approval decisions. No release logic lives here: the
// workflow's releaseState query is the source of truth whenever a worker can answer it.
import {
  Client,
  WorkflowFailedError,
  WorkflowUpdateFailedError,
  type WorkflowExecutionDescription,
} from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import {
  SA_AWAITING_APPROVAL,
  SA_COMMIT,
  SA_STAGE,
  type ApprovalDecisionInput,
  type ReleaseOutcome,
  type ReleaseResult,
  type ReleaseState,
} from '../../orchestrator/src/shared';
import { pendingSteps, stagesFromServer, type PendingStep, type Stages } from './view';

export interface ReleaseSummary {
  id: string;
  commit?: string;
  stage?: string;
  awaitingApproval: boolean;
  status: string;
  startTime: string;
  closeTime?: string;
}

export interface ReleaseView extends ReleaseSummary {
  /** Did a worker answer the releaseState query in time? */
  worker: 'online' | 'offline';
  /** live: from the worker just now; cached: a closed release's last live state; server: the fallback. */
  source: 'live' | 'cached' | 'server';
  state?: ReleaseState;
  stages: Stages;
  outcome?: ReleaseOutcome;
  pending: PendingStep[];
}

export interface ReleasesOptions {
  queryTimeoutMs?: number;
  updateTimeoutMs?: number;
}

export class Releases {
  /** A closed release's state never changes, so one successful query is enough. */
  private readonly closedStates = new Map<string, ReleaseState>();
  private readonly outcomes = new Map<string, ReleaseOutcome | undefined>();
  private readonly queryTimeoutMs: number;
  private readonly updateTimeoutMs: number;

  constructor(
    private readonly client: Client,
    opts: ReleasesOptions = {},
  ) {
    this.queryTimeoutMs = opts.queryTimeoutMs ?? 2000;
    this.updateTimeoutMs = opts.updateTimeoutMs ?? 10_000;
  }

  async list(limit = 15): Promise<ReleaseSummary[]> {
    const out: ReleaseSummary[] = [];
    for await (const wf of this.client.workflow.list({
      query: `WorkflowType = 'releasePipeline'`,
      pageSize: limit,
    })) {
      out.push(summaryOf(wf));
      if (out.length >= limit) break;
    }
    return out.sort((a, b) => b.startTime.localeCompare(a.startTime));
  }

  async get(id: string): Promise<ReleaseView> {
    const handle = this.client.workflow.getHandle(id);
    const desc = await handle.describe();
    const summary = summaryOf(desc);
    const pending = pendingSteps(desc.raw.pendingActivities);
    const closed = summary.status !== 'RUNNING';

    let state: ReleaseState | undefined;
    let worker: ReleaseView['worker'] = 'offline';
    try {
      state = await this.client.connection.withDeadline(Date.now() + this.queryTimeoutMs, () =>
        handle.query<ReleaseState>('releaseState'),
      );
      worker = 'online';
      if (closed) this.closedStates.set(id, state);
    } catch {
      // No worker answered in time (or none is polling): fall back to the server's record.
    }

    if (state)
      return {
        ...summary,
        worker,
        source: 'live',
        state,
        stages: state.stages,
        outcome: state.outcome,
        pending,
      };
    const cached = this.closedStates.get(id);
    if (cached)
      return {
        ...summary,
        worker,
        source: 'cached',
        state: cached,
        stages: cached.stages,
        outcome: cached.outcome,
        pending,
      };

    const outcome = closed ? await this.outcomeOf(id) : undefined;
    return {
      ...summary,
      worker,
      source: 'server',
      stages: stagesFromServer(summary.stage, summary.status, outcome),
      outcome,
      pending,
    };
  }

  /** Approve or reject. Returns the validator's message when the workflow refuses the decision. */
  async decide(
    id: string,
    decision: ApprovalDecisionInput,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const handle = this.client.workflow.getHandle(id);
    try {
      await this.client.connection.withDeadline(Date.now() + this.updateTimeoutMs, () =>
        handle.executeUpdate('approveRelease', { args: [decision] }),
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof WorkflowUpdateFailedError)
        return { ok: false, error: err.cause?.message ?? err.message };
      const msg = err instanceof Error ? err.message : String(err);
      if (/deadline/i.test(msg)) return { ok: false, error: 'No worker answered. Is the worker running?' };
      return { ok: false, error: msg };
    }
  }

  /** A closed release's outcome, from its result or its failure's details (no worker needed). */
  private async outcomeOf(id: string): Promise<ReleaseOutcome | undefined> {
    if (this.outcomes.has(id)) return this.outcomes.get(id);
    let outcome: ReleaseOutcome | undefined;
    try {
      outcome = ((await this.client.workflow.getHandle(id).result()) as ReleaseResult)?.outcome;
    } catch (err) {
      const cause = err instanceof WorkflowFailedError ? err.cause : undefined;
      if (cause instanceof ApplicationFailure) outcome = cause.details?.[0] as ReleaseOutcome | undefined;
    }
    this.outcomes.set(id, outcome);
    return outcome;
  }
}

function summaryOf(
  wf: Pick<
    WorkflowExecutionDescription,
    'workflowId' | 'status' | 'startTime' | 'closeTime' | 'typedSearchAttributes'
  >,
): ReleaseSummary {
  const sa = wf.typedSearchAttributes;
  return {
    id: wf.workflowId,
    commit: sa.get(SA_COMMIT),
    stage: sa.get(SA_STAGE),
    awaitingApproval: sa.get(SA_AWAITING_APPROVAL) ?? false,
    status: wf.status.name,
    startTime: wf.startTime.toISOString(),
    closeTime: wf.closeTime?.toISOString(),
  };
}
