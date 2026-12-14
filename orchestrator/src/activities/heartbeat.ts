// Every activity heartbeats, so one heartbeat timeout covers them all: a lost worker is noticed within
// that timeout whatever step it was running, and cancellation reaches any running activity.
import { Context } from '@temporalio/activity';

/** Activities that already heartbeat with progress details; the wrapper leaves those details alone. */
export const SELF_HEARTBEATING: ReadonlySet<string> = new Set([
  'awaitBuild',
  'awaitRevisionReady',
  'watchHealth',
]);

/** Wrap each activity so it heartbeats every `intervalMs` while it runs. */
export function withHeartbeats<T extends object>(activities: T, intervalMs = 10_000): T {
  return Object.fromEntries(
    Object.entries(activities).map(([name, fn]) => {
      if (SELF_HEARTBEATING.has(name)) return [name, fn];
      const wrapped = async (...args: unknown[]) => {
        const ctx = Context.current();
        const timer = setInterval(() => ctx.heartbeat(), intervalMs);
        try {
          return await (fn as (...a: unknown[]) => Promise<unknown>)(...args);
        } finally {
          clearInterval(timer);
        }
      };
      return [name, wrapped];
    }),
  ) as T;
}
