// The owner of claims on jobs. An owner that cannot renew its claims stops its jobs itself. Then the arbiter can give the
// jobs to another owner, with no message to the first one.
//
// This rule depends on a clock. The owner counts the life of a claim from the time at which it sent its question, on the
// monotonic clock. The arbiter counts from the arrival, and it adds a grace. Thus the owner stops first, when the two
// clocks have the same speed. A step of the wall clock changes nothing. A pause of a VM can stop the monotonic clock of
// the owner. Thus each write of a job sends the position of its claim, and the target refuses an older one.

import { type Clock, realClock } from "@mark1russell7/automata/clock";
import type { Logger } from "./logger.ts";

/** The reason to stop a job: no renewal in the life of its claim (`silence`), or the arbiter gave the job away (`lost`). */
export type StopReason = "silence" | "lost";

/** One record of an owner, for metrics and tests. */
export type HolderRecord = { readonly kind: "renewal"; readonly owner: string; readonly ok: boolean } | { readonly kind: "stop"; readonly owner: string; readonly job: string; readonly reason: StopReason };

/** The options of `claimHolder`. */
export interface ClaimHolderOptions {
  /** This text names the owner in the records. */
  readonly owner: string;
  /** This time is the life of a claim with no renewal, in milliseconds. It is the `ttl` of the arbiter. */
  readonly ttl: number;
  /** This time is the interval between two renewals, in milliseconds. The default is a third of the life. */
  readonly every?: number | undefined;
  /** This clock gives the monotonic time. A wall clock is not permitted, because a step of it makes a claim longer. */
  readonly clock?: Clock | undefined;
  /**
   * This function asks the arbiter for the jobs that the owner has. It gives undefined, or it rejects, when no arbiter
   * answered. The signal aborts at the end of the life of the claims.
   */
  readonly renew: (signal: AbortSignal) => Promise<readonly string[] | undefined>;
  /** This function stops a job. The job must not operate after the grace of the arbiter. */
  readonly stop: (job: string, reason: StopReason) => void;
  readonly record?: ((record: HolderRecord) => void) | undefined;
  readonly logger?: Logger | undefined;
}

/** The owner of claims: a handle with a state. */
export interface ClaimHolder {
  /**
   * This method adds a job after its claim. `asked` is the time of the clock at which the owner sent the claim. The method
   * gives false when the life of the claim is over: then the job must not start.
   */
  add(job: string, asked: number): boolean;
  /** This method removes a job that ended. */
  remove(job: string): void;
  jobs(): readonly string[];
  /** This method stops the renewals. It does not stop the jobs. */
  close(): void;
}

/** This function makes the owner of claims. It throws a `RangeError` for a time that is not above 0, or an interval that is not below the life. */
export const claimHolder = (options: ClaimHolderOptions): ClaimHolder => {
  const { owner, ttl, every = ttl / 3, clock = realClock, logger } = options;
  if (!(every > 0 && every < ttl && Number.isFinite(ttl))) throw new RangeError(`the interval of the renewals is above 0 and below the life of a claim, not ${every} for ${ttl}`);
  /** The end of the life of each claim. */
  const until = new Map<string, number>();
  const calls = new Set<AbortController>();
  let closed = false;
  let cancelEnd: (() => void) | undefined;
  let cancelTick: (() => void) | undefined;

  const halt = (job: string, reason: StopReason): void => {
    until.delete(job);
    options.record?.({ kind: "stop", owner, job, reason });
    logger?.log("warn", "the owner stops a job, because it has no claim", { owner, job, reason });
    options.stop(job, reason);
  };
  const watch = (): void => {
    cancelEnd?.();
    cancelEnd = undefined;
    for (const [job, end] of [...until]) if (end <= clock.now()) halt(job, "silence");
    if (!closed && until.size > 0) cancelEnd = clock.after(Math.min(...until.values()) - clock.now(), watch);
  };
  const renew = async (): Promise<void> => {
    const asked = clock.now();
    const before = [...until.keys()];
    const call = new AbortController();
    const cancel = clock.after(ttl, () => call.abort());
    calls.add(call);
    const jobs = await options.renew(call.signal).catch(() => undefined);
    cancel();
    calls.delete(call);
    if (closed) return;
    options.record?.({ kind: "renewal", owner, ok: jobs !== undefined });
    if (jobs === undefined) return;
    // the life of a claim that ended before this answer does not start again
    watch();
    for (const job of before) {
      const end = until.get(job);
      if (end === undefined) continue;
      if (jobs.includes(job)) until.set(job, Math.max(end, asked + ttl));
      else halt(job, "lost");
    }
    watch();
  };
  const tick = (): void => {
    cancelTick = clock.after(every, tick);
    if (until.size > 0) void renew();
  };
  cancelTick = clock.after(every, tick);

  return {
    add: (job, asked) => {
      if (closed || asked + ttl <= clock.now()) return false;
      until.set(job, Math.max(until.get(job) ?? 0, asked + ttl));
      watch();
      return true;
    },
    remove: (job) => {
      until.delete(job);
    },
    jobs: () => [...until.keys()],
    close: () => {
      closed = true;
      cancelEnd?.();
      cancelTick?.();
      for (const call of calls) call.abort();
    },
  };
};
