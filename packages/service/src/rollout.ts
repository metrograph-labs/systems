// @mark1russell7/service/rollout: a new version goes to one cell first (SYS-168). The canary of the entry `/canary` is the gate
// of each cell, and the next cell gets the version only after `ok`. The plan is data, and so is each event. The next step is a
// pure function of the plan and of the events, thus a rollout goes on after a restart of the program that does it. The entry
// imports no `node:` module and no zod.

import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import type { CanaryOptions, CanarySpec, CanaryVerdict } from "./canary.ts";
import { canaryProblems, runCanary } from "./canary.ts";
import type { Clock } from "./clock.ts";
import { realClock } from "./clock.ts";
import type { Outcome } from "./latch.ts";
import { settleWithin } from "./units.ts";

/** This is the format of a rollout plan. */
export const ROLLOUT_FORMAT = "mark1russell7.rollout/1";

/**
 * An undo tells which cells get the old version back when a gate does not pass.
 * - `none`: each cell keeps the version that it has.
 * - `cell`: the cell of the gate gets the old version.
 * - `all`: each cell with the new version gets the old version, the last one first.
 */
export type RolloutUndo = "none" | "cell" | "all";

/** These are the kinds of an undo. */
export const ROLLOUT_UNDOS: readonly RolloutUndo[] = ["none", "cell", "all"];

/** The gate of each cell: the declaration of its canary, and the times of its trials. */
export interface RolloutGate extends Omit<CanarySpec, "name"> {
  /** This time is the interval between the starts of two trials of an arm. */
  readonly every: Quantity;
  /** This time bounds one trial. */
  readonly timeout: Quantity;
}

/** A rollout plan tells how a version goes from cell to cell, as data. */
export interface RolloutPlan {
  readonly format: typeof ROLLOUT_FORMAT;
  readonly name: string;
  /** This version is the one that each cell has before the rollout. */
  readonly from: string;
  readonly to: string;
  /** The cells, in their sequence. A cell is a group that fails alone, for example one host. */
  readonly cells: readonly string[];
  /** This time bounds one deploy. */
  readonly deploy: Quantity;
  /**
   * The gate of each cell. Its baseline is the next cell, which has the old version. The last cell has no cell beside it with
   * the old version, thus its canary decides alone.
   */
  readonly gate: RolloutGate;
  readonly undo: RolloutUndo;
}

/** A rollout event is one step that ended. The events of a rollout are its record. */
export type RolloutEvent =
  | { readonly ev: "deploy"; readonly cell: string; readonly version: string; readonly outcome: "ok" | "failed"; readonly error: string | null }
  | { readonly ev: "gate"; readonly cell: string; readonly verdict: CanaryVerdict };

/** The end of a rollout: each cell has the new version (`done`), a gate refused it (`refused`), or an undo failed (`stuck`). */
export type RolloutEnd = "done" | "refused" | "stuck";

/** The next step of a rollout. A deploy of the version `from` is an undo. */
export type RolloutStep =
  | { readonly do: "deploy"; readonly cell: string; readonly version: string }
  | { readonly do: "gate"; readonly cell: string; readonly baseline: string | null }
  | { readonly do: "end"; readonly outcome: RolloutEnd; readonly cell: string | null; readonly reason: string | null };

/** The state of a rollout: the version of each cell and the next step. */
export interface RolloutState {
  /** The version of each cell, or null for a cell whose deploy failed: nobody knows its version. */
  readonly versions: Readonly<Record<string, string | null>>;
  readonly next: RolloutStep;
}

/** This function gives the declaration of the canary of a cell. */
const specOf = (plan: RolloutPlan, cell: string, baseline: string | null): CanarySpec => {
  const { every: _every, timeout: _timeout, ...spec } = plan.gate;
  return { ...spec, name: `${plan.name}/${cell}`, baseline: baseline === null ? "none" : spec.baseline };
};

/** This function gives the problems of a plan. */
export const rolloutProblems = (plan: RolloutPlan): string[] => {
  const problems: string[] = [];
  if (plan.format !== ROLLOUT_FORMAT) problems.push(`the format is ${JSON.stringify(plan.format)}, not ${ROLLOUT_FORMAT}`);
  if (plan.name === "") problems.push("the rollout has no name");
  if (plan.from === plan.to) problems.push(`the versions from and to are the same: ${plan.to}`);
  if (new Set(plan.cells).size !== plan.cells.length) problems.push("a cell is two times in the plan");
  if (plan.cells.length < 2) problems.push("the plan has less than two cells, thus no cell keeps the old version while the first one tries the new one");
  if (!ROLLOUT_UNDOS.includes(plan.undo)) problems.push(`undo is ${String(plan.undo)}, not one of ${ROLLOUT_UNDOS.join(", ")}`);
  for (const [name, time] of [["deploy", plan.deploy], ["gate.every", plan.gate.every], ["gate.timeout", plan.gate.timeout]] as const)
    if (!(valueIn(time, "ms") > 0)) problems.push(`${name} is not above zero`);
  problems.push(...canaryProblems(specOf(plan, "", null)).map((problem) => `gate: ${problem}`));
  return problems;
};

/** This function gives the next step after events that agree with the plan. */
const nextOf = (plan: RolloutPlan, events: readonly RolloutEvent[]): RolloutStep => {
  const refused = events.findIndex((event) => (event.ev === "gate" ? event.verdict.outcome !== "ok" : event.outcome === "failed"));
  if (refused < 0) {
    const at = events.length;
    const cell = plan.cells[Math.floor(at / 2)];
    if (cell === undefined) return { do: "end", outcome: "done", cell: null, reason: null };
    return at % 2 === 0 ? { do: "deploy", cell, version: plan.to } : { do: "gate", cell, baseline: plan.cells[Math.floor(at / 2) + 1] ?? null };
  }
  const event = events[refused]!;
  const { cell } = event;
  const reason = event.ev === "gate" ? `the canary is ${event.verdict.outcome}: ${event.verdict.reason}` : `the deploy failed: ${event.error ?? "no error"}`;
  const undone = events.slice(refused + 1);
  const last = undone.at(-1);
  if (last?.ev === "deploy" && last.outcome === "failed") return { do: "end", outcome: "stuck", cell: last.cell, reason: `the undo failed: ${last.error ?? "no error"}` };
  const reached = plan.cells.slice(0, plan.cells.indexOf(cell) + 1).reverse();
  const back = (plan.undo === "none" ? [] : plan.undo === "cell" ? [cell] : reached)[undone.length];
  return back === undefined ? { do: "end", outcome: "refused", cell, reason } : { do: "deploy", cell: back, version: plan.from };
};

const agrees = (step: RolloutStep, event: RolloutEvent): boolean =>
  step.do === event.ev && step.cell === event.cell && (step.do !== "deploy" || event.ev !== "deploy" || step.version === event.version);

/**
 * This function gives the state of a rollout from its plan and its events. It does no input or output. It throws a
 * `RangeError` for a plan with problems, and for an event that is not the step that the plan gives at that place.
 */
export const rolloutState = (plan: RolloutPlan, events: readonly RolloutEvent[]): RolloutState => {
  const problems = rolloutProblems(plan);
  if (problems.length > 0) throw new RangeError(`the rollout ${plan.name} has problems: ${problems.join("; ")}`);
  const versions: Record<string, string | null> = Object.fromEntries(plan.cells.map((cell) => [cell, plan.from]));
  events.forEach((event, at) => {
    const step = nextOf(plan, events.slice(0, at));
    if (!agrees(step, event)) throw new RangeError(`the event ${at} of the rollout ${plan.name} is the ${event.ev} of ${event.cell}, but the plan gives ${JSON.stringify(step)}`);
    if (event.ev === "deploy") versions[event.cell] = event.outcome === "ok" ? event.version : null;
  });
  return { versions, next: nextOf(plan, events) };
};

/** The telemetry of a rollout: a span for the rollout and one for each step. `rolloutTelemetry` of the entry `/otel` gives it. */
export interface RolloutTelemetry {
  rollout(plan: RolloutPlan, run: () => Promise<RolloutResult>): Promise<RolloutResult>;
  step(plan: RolloutPlan, step: Exclude<RolloutStep, { readonly do: "end" }>, run: () => Promise<RolloutEvent | null>): Promise<RolloutEvent | null>;
}

/** The answer of a rollout. `stopped` tells that its owner stopped it: a later start with the events as `history` goes on. */
export interface RolloutResult extends Omit<RolloutState, "next"> {
  readonly outcome: RolloutEnd | "stopped";
  /** The cell of the gate or of the deploy that ended the rollout. */
  readonly cell: string | null;
  readonly reason: string | null;
  readonly events: readonly RolloutEvent[];
}

/** These options are the parts of a program that a rollout uses. */
export interface RolloutOptions {
  /**
   * This function puts a version on a cell, and ends when the cell operates with it. It ends the same when the cell has the
   * version already, because a rollout that starts again repeats its last step. It obeys the signal.
   */
  readonly deploy: (cell: string, version: string, signal: AbortSignal) => Promise<void>;
  /** This function does one piece of real work on a cell. No value is a pass, and a throw is a failure. */
  readonly trial: (cell: string, signal: AbortSignal) => Outcome | void | Promise<Outcome | void>;
  /** This function keeps an event. The next step starts after it, thus the record has each step that ended. */
  readonly record?: ((event: RolloutEvent) => void | Promise<void>) | undefined;
  /** The events of an earlier start of the same plan. */
  readonly history?: readonly RolloutEvent[] | undefined;
  readonly clock?: Clock | undefined;
  /** This signal stops the rollout after the step in flight, which leaves no event. */
  readonly signal?: AbortSignal | undefined;
  readonly telemetry?: RolloutTelemetry | undefined;
  readonly onVerdict?: CanaryOptions["onVerdict"];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * This function does a rollout. It puts the new version on one cell and waits for the canary of that cell. The next cell gets
 * the version only after `ok`. After another answer, the function does the undo of the plan, and no more cell gets the version.
 *
 * One program does a rollout at a time. A program with replicas takes a lease first, for example of the entry `/authority`.
 */
export const runRollout = async (plan: RolloutPlan, options: RolloutOptions): Promise<RolloutResult> => {
  const clock = options.clock ?? realClock;
  const owner = options.signal ?? new AbortController().signal;
  const events: RolloutEvent[] = [...(options.history ?? [])];
  const { telemetry } = options;

  const deploy = async (cell: string, version: string): Promise<RolloutEvent | null> => {
    const cut = new AbortController();
    const cap = valueIn(plan.deploy, "ms");
    const end = await settleWithin(clock, cap, (async () => options.deploy(cell, version, AbortSignal.any([cut.signal, owner])))());
    if (end.kind === "bound") cut.abort(new Error(`the deploy did not end in ${cap} ms`));
    // a deploy that ended has its event, also when the owner stops the rollout in that time
    if (end.kind !== "done" && owner.aborted) return null;
    const error = end.kind === "done" ? null : end.kind === "failed" ? messageOf(end.error) : `no end in ${cap} ms`;
    return { ev: "deploy", cell, version, outcome: error === null ? "ok" : "failed", error };
  };
  const gate = async (cell: string, baseline: string | null): Promise<RolloutEvent | null> => {
    const verdict = await runCanary(specOf(plan, cell, baseline), {
      canary: (signal) => options.trial(cell, signal),
      baseline: baseline === null || plan.gate.baseline === "none" ? undefined : (signal) => options.trial(baseline, signal),
      every: plan.gate.every,
      timeout: plan.gate.timeout,
      clock,
      signal: owner,
      onVerdict: options.onVerdict,
    });
    return verdict.reason === "stopped" ? null : { ev: "gate", cell, verdict };
  };

  const run = async (): Promise<RolloutResult> => {
    for (;;) {
      const { versions, next } = rolloutState(plan, events);
      if (next.do === "end") return { outcome: next.outcome, cell: next.cell, reason: next.reason, versions, events };
      const work = (): Promise<RolloutEvent | null> => (next.do === "deploy" ? deploy(next.cell, next.version) : gate(next.cell, next.baseline));
      const event = owner.aborted ? null : await (telemetry === undefined ? work() : telemetry.step(plan, next, work));
      if (event === null) return { outcome: "stopped", cell: next.cell, reason: "the owner stopped the rollout", versions, events };
      await options.record?.(event);
      events.push(event);
    }
  };
  // a plan with problems and a wrong history throw before the first step
  rolloutState(plan, events);
  return telemetry === undefined ? run() : telemetry.rollout(plan, run);
};
