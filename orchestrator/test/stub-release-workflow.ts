// A stand-in releasePipeline that completes immediately, for testing how releases are started.
export async function releasePipeline(): Promise<string> {
  return 'done';
}
