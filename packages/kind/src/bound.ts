import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import { within } from "@mark1russell7/service/channel";
import type { Clock } from "@mark1russell7/service/clock";
import { realClock } from "@mark1russell7/service/clock";
import type { CellPhase, CellStop, KindCell, KindRun } from "./cell.ts";

/**
 * This factor of the estimate of a cell gives the bound of the cell in one environment
 * (`cellBound`). In the gate runs of 2026-12, each cell that ended took 0.85 to 1.8 times its
 * estimate. The highest was a first cell, with the setup of its cluster.
 */
export const BOUND_FACTOR = 3;

/**
 * A phase record is one line of `phase.ndjson`: the start of a phase of a cell, the end of the work of
 * the cell, or the stop of the cell at its bound. A cell has one `ended` or one `stopped`, as its last record.
 */
export interface PhaseRecord {
  readonly event: "start" | "ended" | "stopped";
  readonly phase: CellPhase;
  /** This index is the counted run of the phase `baseline` or `run`. */
  readonly run?: number | undefined;
  /** This time is from the start of the cell in the environment. */
  readonly after: Quantity;
  readonly bound: Quantity;
  /** This text is the failure of the work, on the record `ended` of a cell that failed before its bound. */
  readonly failure?: string | undefined;
}

/** A phase watch is the view of the work of a cell on its bound. */
export interface PhaseWatch {
  /** This signal aborts at the bound. Each wait of the work gives it to its timer, thus the wait ends at the stop. */
  readonly signal: AbortSignal;
  /** This is the phase of the work at this time. The first phase is `setup`. */
  readonly phase: CellPhase;
  /**
   * This method starts a phase, and records it. After the stop, it throws the reason of the signal,
   * and the phase of the stop stays.
   */
  enter(phase: CellPhase, run?: number): void;
}

/** These options give the bound of a cell, the clock of the bound, and the receiver of the phase records. */
export interface BoundCellOptions {
  readonly bound: Quantity;
  readonly clock?: Clock | undefined;
  readonly record?: ((record: PhaseRecord) => void) | undefined;
}

/**
 * The result of a bounded cell: the value of its work, or its stop at the bound. After a stop, the
 * work can still do a call that has no signal. `ended` settles when the work ends.
 */
export type BoundedCell<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly stop: CellStop; readonly ended: Promise<void> };

/**
 * This function does the work of a cell in one environment within its bound. At the bound, it aborts
 * the signal of the work and gives the stop, with the phase where the work was. A failure of the work
 * before the bound rejects the promise. A failure after the stop is caught.
 */
export const boundCell = async <T>(work: (watch: PhaseWatch) => Promise<T>, options: BoundCellOptions): Promise<BoundedCell<T>> => {
  const clock = options.clock ?? realClock;
  const began = clock.now();
  // the phase now, and its counted run: the watch changes them, and the stop reads them
  const at: { phase: CellPhase; run: number | undefined } = { phase: "setup", run: undefined };
  const where = (): Pick<CellStop, "phase" | "run"> => ({ phase: at.phase, ...(at.run === undefined ? {} : { run: at.run }) });
  const since = (): Quantity => ({ value: clock.now() - began, unit: "ms" });
  const record = (event: PhaseRecord["event"], failure?: string): void =>
    options.record?.({ event, ...where(), after: since(), bound: options.bound, ...(failure === undefined ? {} : { failure }) });
  // the work starts in the call of within: this holder keeps its promise for the end after a stop
  const holder: { work: Promise<T> | null } = { work: null };
  const result = await within<T>(
    (signal) => {
      const watch: PhaseWatch = {
        signal,
        get phase(): CellPhase {
          return at.phase;
        },
        enter(next, index) {
          signal.throwIfAborted();
          const run = next === "baseline" || next === "run" ? index : undefined;
          if (next === at.phase && run === at.run) return;
          at.phase = next;
          at.run = run;
          record("start");
        },
      };
      record("start");
      holder.work = work(watch);
      return holder.work;
    },
    valueIn(options.bound, "ms"),
    clock,
  );
  if (result.ok) {
    record("ended");
    return { ok: true, value: result.value };
  }
  if (!result.late) {
    record("ended", String(result.error));
    throw result.error;
  }
  const stop: CellStop = { ...where(), after: since(), bound: options.bound };
  record("stopped");
  const ended = Promise.resolve(holder.work).then(
    () => undefined,
    () => undefined,
  );
  return { ok: false, stop, ended };
};

/**
 * This function tells if a promise settles within `ms` milliseconds of `clock`: with its value or
 * with a failure. The lab waits so for the end of the work of a stopped cell, before it removes the
 * parts of its environment.
 */
export const endsWithin = async (work: Promise<unknown>, ms: number, clock: Clock = realClock): Promise<boolean> => {
  const result = await within(work, ms, clock);
  return result.ok || !result.late;
};

/** This function gives the text of a stop, for the log and for the void run of the stop. */
export const stopWhy = (stop: CellStop): string =>
  `the cell stopped at its bound of ${valueIn(stop.bound, "s")} s, after ${Math.round(valueIn(stop.after, "ms")) / 1000} s, in the phase ${stop.phase}${stop.run === undefined ? "" : ` of run ${stop.run}`}`;

/** This function gives a void run with no stamps and no lines. */
const voidRun = (env: number, index: number, why: string): KindRun => ({
  env,
  index,
  warmup: false,
  start: 0,
  end: 0,
  acts: { fault: null, heal: null, resume: null },
  target: null,
  paused: null,
  replicas: [],
  void: why,
  lines: [],
  dropped: {},
});

/** This function gives the void run of a stop in the environment `env`. The judge counts it as void, with the text of the stop. */
export const stopRun = (env: number, stop: CellStop): KindRun => ({ ...voidRun(env, stop.run ?? 0, stopWhy(stop)), stopped: stop });

/** This function gives the void run of a cell with no run in the environment `env`: the stop of the cell `by` ended the environment. */
export const skippedRun = (env: number, by: string): KindRun => voidRun(env, 0, `the bound of ${by} ended the environment ${env} before this cell`);

/** This function appends one phase record of a cell to `phase.ndjson` in the folder `out`. */
export const writePhase = (out: string, cell: Pick<KindCell, "id" | "name">, env: number, record: PhaseRecord): void => {
  mkdirSync(out, { recursive: true });
  appendFileSync(join(out, "phase.ndjson"), `${JSON.stringify({ id: cell.id, name: cell.name, env, ...record })}\n`);
};
