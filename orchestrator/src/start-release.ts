// Starts one release for one commit. Used by the trigger and by hand:
//   npx tsx orchestrator/src/start-release.ts --sha <commit> --author <login> [--profile stage] [--git-ref refs/heads/main]
// The workflow ID is derived from the commit, so a second start for the same commit is refused
// and the existing release is reported instead.
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { parseArgs } from 'node:util';
import { temporalSettings } from './connection';
import {
  TASK_QUEUE,
  STAGE_PROFILE,
  SA_SERVICE,
  SA_COMMIT,
  SA_STAGE,
  SA_AWAITING_APPROVAL,
  releaseWorkflowId,
  type ReleaseInput,
} from './shared';

const DEFAULT_REPO_URL = 'https://github.com/temporal-sa/temporal-demo-azure-release-pipeline';

async function main() {
  const { values } = parseArgs({
    options: {
      sha: { type: 'string' },
      author: { type: 'string' },
      service: { type: 'string', default: 'service' },
      profile: { type: 'string', default: process.env.RELEASE_PROFILE ?? 'default' },
      'repo-url': { type: 'string', default: process.env.RELEASE_REPO_URL ?? DEFAULT_REPO_URL },
    },
  });
  if (!values.sha || !values.author)
    throw new Error('usage: start-release --sha <commit> --author <login> [--profile stage]');
  if (!/^[0-9a-f]{40}$/.test(values.sha)) throw new Error(`--sha must be a full 40-character commit SHA`);

  const input: ReleaseInput = {
    service: values.service!,
    commitSha: values.sha,
    repoUrl: values['repo-url']!,
    author: values.author,
    config: values.profile === 'stage' ? STAGE_PROFILE : undefined,
  };
  const workflowId = releaseWorkflowId(input.service, input.commitSha);

  const t = temporalSettings();
  const connection = await Connection.connect({ address: t.address, tls: t.tls, apiKey: t.apiKey });
  const client = new Client({ connection, namespace: t.namespace });
  try {
    await client.workflow.start('releasePipeline', {
      taskQueue: TASK_QUEUE,
      workflowId,
      args: [input],
      typedSearchAttributes: [
        { key: SA_SERVICE, value: input.service },
        { key: SA_COMMIT, value: input.commitSha },
        { key: SA_STAGE, value: 'build' },
        { key: SA_AWAITING_APPROVAL, value: false },
      ],
    });
    console.log(`Started release ${workflowId} (profile: ${values.profile})`);
  } catch (err) {
    if (err instanceof WorkflowExecutionAlreadyStartedError) {
      const existing = await client.workflow.getHandle(workflowId).describe();
      console.log(
        `Release ${workflowId} already exists (status: ${existing.status.name}); not starting another.`,
      );
    } else {
      throw err;
    }
  } finally {
    await connection.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
