// Pure mapping from what the Temporal service records to what the dashboard shows. Used when no
// worker answers the releaseState query, so the view keeps showing progress (design D9).
import { STAGES, type StageName, type StageState, type ReleaseOutcome } from '../../orchestrator/src/shared';

export type Stages = Record<StageName, StageState>;

export interface PendingStep {
  activity: string;
  /** scheduled = waiting for a worker to pick it up; started = a worker has it. */
  state: 'scheduled' | 'started' | 'other';
  attempt: number;
  lastFailure?: string;
  lastHeartbeat?: string;
}

const isStage = (s: string | undefined): s is StageName => STAGES.includes(s as StageName);

/**
 * Stage statuses from the ReleaseStage search attribute, which the workflow sets as each stage
 * starts and sets to the outcome when it ends. `outcome` (from the closed workflow's result or
 * failure) says which stage a failed release stopped at.
 */
export function stagesFromServer(
  stageAttr: string | undefined,
  workflowStatus: string,
  outcome?: ReleaseOutcome,
): Stages {
  const stages = Object.fromEntries(STAGES.map((s) => [s, { status: 'pending' }])) as Stages;
  const mark = (upTo: number, at: StageState['status'] | undefined) => {
    STAGES.forEach((s, i) => {
      if (i < upTo) stages[s].status = 'succeeded';
      else if (i === upTo && at) stages[s].status = at;
      else if (workflowStatus !== 'RUNNING') stages[s].status = 'skipped';
    });
  };

  if (isStage(stageAttr)) {
    // Still running, or closed without the workflow recording an outcome (terminated, timed out).
    mark(STAGES.indexOf(stageAttr), workflowStatus === 'RUNNING' ? 'running' : 'failed');
  } else if (stageAttr === 'succeeded') {
    mark(STAGES.length, undefined);
  } else if (stageAttr === 'rejected' || stageAttr === 'expired') {
    mark(STAGES.indexOf('approval'), 'failed');
  } else if (outcome?.stage && isStage(outcome.stage)) {
    mark(STAGES.indexOf(outcome.stage), 'failed');
  }
  if (outcome?.stage && isStage(outcome.stage) && outcome.reason)
    stages[outcome.stage].detail = outcome.reason;
  return stages;
}

/** The describe() response's pending activities, in the shape the page shows. */
export function pendingSteps(
  raw:
    | {
        activityType?: { name?: string | null } | null;
        state?: number | null;
        attempt?: number | null;
        lastFailure?: { message?: string | null } | null;
        lastHeartbeatTime?: { seconds?: unknown; nanos?: number | null } | null;
      }[]
    | null
    | undefined,
): PendingStep[] {
  return (raw ?? []).map((a) => ({
    activity: a.activityType?.name ?? 'unknown',
    // PendingActivityState: 1 = SCHEDULED, 2 = STARTED.
    state: a.state === 1 ? 'scheduled' : a.state === 2 ? 'started' : 'other',
    attempt: a.attempt ?? 1,
    lastFailure: a.lastFailure?.message ?? undefined,
    lastHeartbeat: timestampToIso(a.lastHeartbeatTime),
  }));
}

function timestampToIso(ts: { seconds?: unknown; nanos?: number | null } | null | undefined) {
  if (!ts || ts.seconds == null) return undefined;
  // protobuf int64 fields arrive as Long objects.
  const s = ts.seconds as { toNumber?: () => number };
  const seconds = typeof s?.toNumber === 'function' ? s.toNumber() : Number(ts.seconds);
  return seconds > 0 ? new Date(seconds * 1000 + Math.floor((ts.nanos ?? 0) / 1e6)).toISOString() : undefined;
}
