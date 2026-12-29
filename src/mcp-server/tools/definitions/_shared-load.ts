/**
 * @fileoverview One call's part in a load it shares with concurrent calls. The load runs
 * under the deadline of the call that started it, which can run out while a call that
 * joined later still has time, or outlast one with less. Each call ends on its own
 * deadline here, whoever started the load. (#389)
 * @module src/mcp-server/tools/definitions/_shared-load
 */

import { type CallDeadline, isSpent, remainingMs } from '@/services/call-deadline.js';

/** A load, how it is shared, and the call that wants its result. */
interface SharedLoad<T> {
  /** Whether the load ended this way because the deadline it ran under did. */
  cutShort: (outcome: PromiseSettledResult<T>) => boolean;
  /** This call's own deadline. */
  deadline: CallDeadline;
  /** Runs the load under {@link deadline}. With that spent it must end at once, sending nothing. */
  load: (signal: AbortSignal) => Promise<T>;
  /**
   * Joins the load in progress, or runs `start` before returning when there is none.
   * `signal` ends this call's wait, not the load others wait on.
   */
  share: (start: (signal: AbortSignal) => Promise<T>, signal: AbortSignal) => Promise<T>;
  /** The caller's own cancellation. */
  signal: AbortSignal;
}

/**
 * The result of a shared load for a call with a `deadline` of its own. A load another
 * call started that is {@link SharedLoad.cutShort} is asked for again while this call has
 * time left, and the calls that ask again together share one new load. Any other outcome,
 * a failure included, is this call's as well. A call whose own time runs out first ends as
 * `load` does under a spent deadline, and the load runs on for the others.
 */
export async function joinLoad<T>({
  cutShort,
  deadline,
  load,
  share,
  signal,
}: SharedLoad<T>): Promise<T> {
  while (!isSpent(deadline)) {
    const ownTime = new AbortController();
    let started = false;
    const pending = share(
      (loadSignal) => {
        started = true;
        return load(loadSignal);
      },
      AbortSignal.any([signal, ownTime.signal]),
    );
    // A load this call started already ends on its deadline.
    const timer = started ? undefined : setTimeout(() => ownTime.abort(), remainingMs(deadline));
    const [outcome] = await Promise.allSettled([pending]);
    clearTimeout(timer);
    const ranOut = ownTime.signal.aborted && outcome.status === 'rejected';
    if (started || signal.aborted || !(ranOut || cutShort(outcome))) return await pending;
  }
  return await load(signal);
}
