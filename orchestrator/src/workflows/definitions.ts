import { defineQuery, defineUpdate } from '@temporalio/workflow';
import type { ApprovalDecisionInput, ReleaseState } from '../shared';

export const releaseStateQuery = defineQuery<ReleaseState>('releaseState');
export const approveReleaseUpdate = defineUpdate<ReleaseState['approval'], [ApprovalDecisionInput]>(
  'approveRelease',
);
