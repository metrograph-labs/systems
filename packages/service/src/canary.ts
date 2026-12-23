// @mark1russell7/service/canary: the canary of a change, with three outcomes. A canary does real work on the new
// version. The outcome is `ok`, `failed` or `indeterminate`. A gate goes on at `ok` only. `indeterminate` tells that the
// trials did not decide: too few trials, an interval that holds the limit, or a baseline that fails too. The interval is
// the Wilson interval of rigor-statistics. The entry imports no `node:` module and no zod.

import type { Machine } from "@mark1russell7/automata";
import type { Transition } from "@mark1russell7/automata/replay";
import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import { wilson, Z95 } from "@mark1russell7/rigor-statistics";
import type { Cancel, Clock } from "./clock.ts";
import { realClock } from "./clock.ts";
import type { Outcome } from "./latch.ts";
import { loop, type Loop } from "./loop.ts";

/** An arm is one of the two versions: the new one (`canary`) or the one that works today (`baseline`). */
export type Arm = "canary" | "baseline";

/** This declaration tells when a canary passes. Each field is necessary, except `z`. */
export interface CanarySpec {
  readonly name: string;
  /** This whole number from 1 is the count of trials of each arm that decide. An `indeterminate` trial does not count. */
  readonly trials: number;
  /** This fraction from 0 to 1 is the largest failure rate that is good. */
  readonly limit: number;
  /** This time bounds the canary. At it, a canary with no answer is `indeterminate`. */
  readonly deadline: Quantity;
  /**
   * `required`: a canary fails only when the baseline passes in the same time. Thus a fault that hits the two versions
   * does not blame the new one. `none`: the trials of the canary alone decide.
   */
  readonly baseline: "required" | "none";
  /** This z is the width of the interval. The default is the z of 95 %. */
  readonly z?: number | undefined;
}

export type CanaryOutcome = "ok" | "failed" | "indeterminate";

/**
 * A reason tells why a canary has its outcome.
 * - `under-limit`: the interval of the failure rate is under the limit.
 * - `over-limit`: the interval is over the limit.
 * - `holds-limit`: the limit is in the interval, thus the trials did not decide.
 * - `baseline-differs`: the canary is over the limit, but the baseline did not pass.
 * - `deadline`: the trials did not come in time.
 * - `stopped`: the owner stopped the canary.
 */
export type CanaryReason = "under-limit" | "over-limit" | "holds-limit" | "baseline-differs" | "deadline" | "stopped";

/** This record holds the trials of one arm, with the 95 % interval of its failure rate (or the interval of `z`). */
export interface ArmTrials {
  readonly passed: number;
  readonly failed: number;
  readonly indeterminate: number;
  readonly low: number;
  readonly high: number;
}

/** This record is the answer of a canary, with its evidence. */
export interface CanaryVerdict {
  readonly name: string;
  readonly outcome: CanaryOutcome;
  readonly reason: CanaryReason;
  readonly canary: ArmTrials;
  readonly baseline: ArmTrials;
  /** This time is how long the canary took, in milliseconds. */
  readonly took: number;
}

/** These options tell where a canary gets its time and where its answer goes. */
export interface CanaryOptions {
  readonly clock?: Clock | undefined;
  /** This function gets the answer one time. */
  readonly onVerdict?: ((verdict: CanaryVerdict) => void) | undefined;
  /** This function gets each transition, for `replay` of `@mark1russell7/automata/replay`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
}

/** A canary counts trials until it has its answer. */
export interface Canary {
  /** This method counts one trial. After the answer, it counts nothing. */
  record(arm: Arm, outcome: Outcome): void;
  /** This value is the answer, or null while the canary operates. */
  readonly verdict: CanaryVerdict | null;
  /** This promise resolves with the answer. It does not reject. */
  readonly settled: Promise<CanaryVerdict>;
  /** This method ends the canary as `indeterminate`. After the answer, it does nothing. */
  stop(): void;
}

/** This document is the machine of a canary. */
export const CANARY_MACHINE: Machine = {
  format: "mark1russell7.machine/1",
  id: "service.machine.canary",
  title: "The canary of a change",
  layer: "self",
  version: "0.1.0",
  sources: [{ ref: "packages/service/src/canary.ts (the canary implements this document)", rung: "implemented" }],
  states: { trying: { initial: true }, ok: { final: true }, failed: { final: true }, indeterminate: { final: true } },
  events: { trial: { kind: "local" }, decide: { kind: "local" }, stop: { kind: "local" }, deadline: { kind: "timer" } },
  knobs: { deadline: { key: "deadline", scope: "service", unit: "s", default: null } },
  timers: {
    deadline: { duration: { knob: "deadline", unit: "s" }, arms: ["enter:trying"], cancels: ["decide", "stop"], fires: "deadline" },
  },
  transitions: [
    { id: "count", from: "trying", on: "trial", to: "trying", guard: "the trials do not decide" },
    { id: "pass", from: "trying", on: "decide", to: "ok", guard: "the interval of the canary is under the limit" },
    { id: "fail", from: "trying", on: "decide", to: "failed", guard: "the interval of the canary is over the limit, and the baseline passes" },
    { id: "no-read", from: "trying", on: "decide", to: "indeterminate", guard: "each trial came, and they do not decide" },
    { id: "late", from: "trying", on: "deadline", to: "indeterminate", timer: "deadline" },
    { id: "stop", from: "trying", on: "stop", to: "indeterminate" },
  ],
};

type Judged = "ok" | "failed" | "holds" | "open";

/** This function gives the problems of a declaration. A canary with problems throws when it is made. */
export const canaryProblems = (spec: CanarySpec): string[] => {
  const problems: string[] = [];
  const z = spec.z ?? Z95;
  if (!Number.isInteger(spec.trials) || spec.trials < 1) problems.push(`trials is ${spec.trials}, not a whole number above zero`);
  if (!(spec.limit >= 0 && spec.limit <= 1)) problems.push(`limit is ${spec.limit}, not a fraction from 0 to 1`);
  if (!(z > 0 && Number.isFinite(z))) problems.push(`z is ${z}, not a number above zero`);
  if (!(valueIn(spec.deadline, "ms") > 0)) problems.push("deadline is not above zero");
  if (problems.length > 0) return problems;
  // a gate that cannot pass, or cannot fail, is no gate
  const best = wilson(0, spec.trials, z).high;
  if (best > spec.limit) problems.push(`${spec.trials} trials cannot pass: with no failure, the interval goes up to ${best.toFixed(3)}, over the limit ${spec.limit}`);
  if (wilson(spec.trials, spec.trials, z).low <= spec.limit) problems.push(`${spec.trials} trials cannot fail at the limit ${spec.limit}`);
  return problems;
};

/**
 * This function makes a canary. Its deadline starts at once.
 *
 * The canary decides on a fixed count of trials, thus a look after each trial does not make a false answer more
 * probable. It decides sooner only when the trials that did not come cannot change the answer.
 */
export const canary = (spec: CanarySpec, options: CanaryOptions = {}): Canary => {
  const problems = canaryProblems(spec);
  if (problems.length > 0) throw new RangeError(`the canary ${spec.name} has problems: ${problems.join("; ")}`);
  const z = spec.z ?? Z95;
  const clock = options.clock ?? realClock;
  const started = clock.now();
  const counts: Record<Arm, { passed: number; failed: number; indeterminate: number }> = {
    canary: { passed: 0, failed: 0, indeterminate: 0 },
    baseline: { passed: 0, failed: 0, indeterminate: 0 },
  };
  let verdict: CanaryVerdict | null = null;
  let settle!: (verdict: CanaryVerdict) => void;
  const settled = new Promise<CanaryVerdict>((resolve) => (settle = resolve));

  /** This function judges an arm: with the rest of its trials as passes, and with the rest as failures. */
  const judge = (arm: Arm): Judged => {
    const { passed, failed } = counts[arm];
    const rest = spec.trials - passed - failed;
    if (wilson(failed, spec.trials, z).low > spec.limit) return "failed";
    if (wilson(failed + rest, spec.trials, z).high <= spec.limit) return "ok";
    return rest === 0 ? "holds" : "open";
  };

  const trialsOf = (arm: Arm): ArmTrials => {
    const { passed, failed, indeterminate } = counts[arm];
    return { passed, failed, indeterminate, ...wilson(failed, passed + failed, z) };
  };

  const move = (to: string, on: string): void => options.onTransition?.({ at: clock.now(), instance: spec.name, from: "trying", to, on });

  const end = (outcome: CanaryOutcome, reason: CanaryReason, on: string): void => {
    cancel();
    verdict = { name: spec.name, outcome, reason, canary: trialsOf("canary"), baseline: trialsOf("baseline"), took: clock.now() - started };
    move(outcome, on);
    options.onVerdict?.(verdict);
    settle(verdict);
  };

  const cancel: Cancel = clock.after(valueIn(spec.deadline, "ms"), () => {
    if (verdict === null) end("indeterminate", "deadline", "deadline");
  });

  const decide = (): void => {
    const judged = judge("canary");
    if (judged === "ok") return end("ok", "under-limit", "decide");
    if (judged === "holds") return end("indeterminate", "holds-limit", "decide");
    if (judged === "failed") {
      if (spec.baseline === "none") return end("failed", "over-limit", "decide");
      const other = judge("baseline");
      if (other === "ok") return end("failed", "over-limit", "decide");
      if (other !== "open") return end("indeterminate", "baseline-differs", "decide");
    }
    move("trying", "trial");
  };

  return {
    record(arm, outcome) {
      if (verdict !== null) return;
      const count = counts[arm];
      if (outcome === "indeterminate") count.indeterminate += 1;
      // the count of trials of an arm is fixed: a trial after the last one does not count
      else if (count.passed + count.failed === spec.trials) return;
      else if (outcome === "ok") count.passed += 1;
      else count.failed += 1;
      decide();
    },
    get verdict() {
      return verdict;
    },
    settled,
    stop() {
      if (verdict === null) end("indeterminate", "stopped", "stop");
    },
  };
};

/** A trial does one piece of real work on one arm. No value is a pass, and a throw is a failure. */
export type Trial = (signal: AbortSignal) => Outcome | void | Promise<Outcome | void>;

/** These options start the trials of a canary. */
export interface RunCanaryOptions extends CanaryOptions {
  readonly canary: Trial;
  /** This trial is necessary when the declaration has the baseline `required`. */
  readonly baseline?: Trial | undefined;
  /** This time is the interval between the starts of two trials of an arm. */
  readonly every: Quantity;
  /** This time bounds one trial. A trial past it told nothing: it is `indeterminate`. */
  readonly timeout: Quantity;
  /** This signal stops the canary, and the outcome is then `indeterminate`. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * This function starts the trials of a canary and gives its answer. Each arm has its loop of the loop core. The trials of
 * the two arms start at the same times, thus the arms meet the same faults of the environment.
 */
export const runCanary = async (spec: CanarySpec, options: RunCanaryOptions): Promise<CanaryVerdict> => {
  if (spec.baseline === "required" && options.baseline === undefined) throw new Error(`the canary ${spec.name} needs a trial of its baseline`);
  const made = canary(spec, options);
  const loopOf = (arm: Arm, trial: Trial): Loop =>
    loop(
      { from: "start", period: options.every, jitter: 0, first: { value: 0, unit: "s" }, timeout: options.timeout, backoff: null, overlap: "skip", lanes: 1, budget: null, hold: true, stable: null },
      async ({ signal }) => {
        // a trial that ignores its abort does not hold the loop of its arm
        const cut = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
        const outcome = await Promise.race([
          (async () => (await trial(signal)) ?? "ok")().catch((): Outcome => "error"),
          cut,
        ]);
        // a trial past its timeout counts at the timeout, below
        if (outcome !== null && !signal.aborted) made.record(arm, outcome);
      },
      {
        name: `${spec.name}/${arm}`,
        clock: options.clock ?? realClock,
        record: (record) => {
          if (record.kind === "end" && record.timedOut) made.record(arm, "indeterminate");
        },
      },
    );
  const loops = [loopOf("canary", options.canary), ...(options.baseline === undefined ? [] : [loopOf("baseline", options.baseline)])];
  const stop = (): void => made.stop();
  if (options.signal?.aborted === true) stop();
  else options.signal?.addEventListener("abort", stop, { once: true });
  if (made.verdict === null) for (const each of loops) each.start();
  const verdict = await made.settled;
  options.signal?.removeEventListener("abort", stop);
  await Promise.all(loops.map((each) => each.stop()));
  return verdict;
};
