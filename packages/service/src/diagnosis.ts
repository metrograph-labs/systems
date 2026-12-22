// @mark1russell7/service/diagnosis: the cause of a failure and its action, for the recovery of a loop (SYS-139 part 1).
// The core names no topic. An add-on fills the port: it reads a failure, and it gives a cause and one action of a closed
// set. The runner asks the port one time for each key, holds the verdict, and applies the floors. A loop keeps its own
// backoff at each fault of the port. The entry imports no node: module and no zod.

import type { Quantity } from "@mark1russell7/quantity";
import { convertible, valueIn } from "@mark1russell7/quantity";
import type { Clock } from "./clock.ts";
import { realClock } from "./clock.ts";
import type { ContractCase } from "./contract.ts";
import type { RoundFailure } from "./loop.ts";
import type { Scope } from "./scope.ts";

/** A failure is what the core knows of a failed check, call or connection. */
export interface Failure {
  readonly source: { readonly kind: "check" | "call" | "connection"; readonly name: string };
  readonly target: { readonly scheme: string; readonly host: string; readonly port: number } | null;
  /** This text is the text of the failure. */
  readonly cause: string;
  /** This code is an errno or a status, for example `ECONNREFUSED` or `http 503`. */
  readonly code: string | null;
  readonly timedOut: boolean;
  readonly took: Quantity;
  /** This count is the number of failures in sequence of the source, with this failure. */
  readonly sequence: number;
  /** This scope is the scope of the failed round or request: its trace and its identity. */
  readonly scope: Scope;
}

/** An action is one of a closed set. A new member breaks each exhaustive switch, thus the set is whole from the first release. */
export type Action =
  /** A short fault: one more try at once. */
  | { readonly kind: "retry" }
  /** A load or a limit: the next try waits at least this time. */
  | { readonly kind: "back-off"; readonly least: Quantity }
  /** A bad route: the transport dials another address, of the class `prefer` if it knows the label. */
  | { readonly kind: "change-path"; readonly prefer?: string | undefined }
  /** A bad copy: the transport takes another copy. */
  | { readonly kind: "change-copy" }
  /** The local network is down: each loop on this key waits. */
  | { readonly kind: "wait-network"; readonly key: string }
  /** A permanent fault: the source stops, for this time at most. */
  | { readonly kind: "stop"; readonly until: Quantity | null }
  /** No cause: the recovery stays as it is without a port. */
  | { readonly kind: "none" };

/** These are the kinds of an action. */
export type ActionKind = Action["kind"];

/** A verdict is the answer of a port. */
export interface Verdict {
  /** This id is a cause of the catalog of the add-on. Only the add-on reads it. */
  readonly cause: string;
  /** This number from 0 to 1 is the confidence in the cause. */
  readonly confidence: number;
  readonly action: Action;
  /** This time on the clock, in milliseconds, is the time at which the facts are old. */
  readonly until: number;
  readonly facts: readonly string[];
}

/** A probe budget bounds one diagnosis. */
export interface ProbeBudget {
  /** This signal aborts at the deadline, at the close of the runner and at the end of the diagnosis. */
  readonly signal: AbortSignal;
  /** This time on the clock, in milliseconds, is the deadline. */
  readonly deadline: number;
  /** This method takes one probe of this count of bytes. It gives false when the budget has no place for it: then do not send the probe. */
  spend(bytes: number): boolean;
}

/** An add-on fills this port. */
export interface DiagnosisPort {
  /** This method gives the key of a failure. The failures with one key share one diagnosis. */
  key(failure: Failure): string;
  diagnose(failure: Failure, budget: ProbeBudget): Promise<Verdict>;
  /** This method is the probe of a wait on the network: true when the network of the key is back. */
  recovered(key: string, budget: ProbeBudget): Promise<boolean>;
}

/** These options are data. Each one is necessary. */
export interface PortOptions {
  /** These numbers from 0 to 1 are the least confidence that takes each action. */
  readonly floors: { readonly [K in Exclude<ActionKind, "none">]: number };
  /** This time is the longest time that one verdict holds, and the longest delay that it adds. */
  readonly park: Quantity;
  /** These bounds are the budget of one diagnosis. */
  readonly budget: { readonly time: Quantity; readonly probes: number; readonly bytes: number };
}

/**
 * This text tells why the runner did not take the action of a verdict:
 *
 * - `floor`: the confidence is below the floor of the action.
 * - `cannot-take`: the source or its transport does not have the action.
 * - `retry-spent`: a retry at once is for the first failure of a sequence only.
 * - `late`: the next try of the source started before the verdict.
 * - `fault`: the port, or the transport that took the action, had a fault.
 */
export type DeclineReason = "floor" | "cannot-take" | "retry-spent" | "late" | "fault";

/** A diagnosis record tells one failure, its verdict and what the runner did. */
export interface DiagnosisRecord {
  readonly failure: Failure;
  /** This key is `null` when the port gave no key. */
  readonly key: string | null;
  readonly verdict: Verdict;
  /** This kind is the action that the runner took. It is `none` for each declined action. */
  readonly taken: ActionKind;
  readonly reason: DeclineReason | null;
  /** This label of a `change-path` is a label that the transport does not know. */
  readonly droppedLabel: string | null;
  /** This text is the fault of the port or of the transport. */
  readonly fault: string | null;
  /** `true`: the verdict came from the diagnosis of another failure with the same key. */
  readonly shared: boolean;
  /** This time is the time from the failure to the verdict, in milliseconds. */
  readonly took: number;
  /** This count is the number of probes that the diagnosis spent. It is zero for a shared verdict. */
  readonly probes: number;
}

/** A recovery is the side of a source: the actions that it can take. */
export interface Recovery {
  readonly actions: readonly ActionKind[];
  /** These labels are the values of `prefer` that the transport knows. */
  readonly labels?: readonly string[] | undefined;
  /** This method takes an action of `actions`. It gives false when the action is too late. */
  take(action: Action): boolean;
}

/** These options tell where a runner operates and where its records go. */
export interface DiagnosisOptions extends PortOptions {
  readonly clock?: Clock | undefined;
  /** This function gets each record. An error of it goes to the host, and the recovery goes on. */
  readonly record?: ((record: DiagnosisRecord) => void) | undefined;
}

/** A diagnosis asks a port and applies its verdicts. */
export interface Diagnosis {
  readonly park: number;
  /** This method asks the port about a failure and gives the action to the recovery. It does not reject. */
  recover(failure: Failure, recovery: Recovery): Promise<DiagnosisRecord>;
  /** This method aborts each diagnosis in flight. Each later failure gets the action `none`. */
  close(): void;
}

const NO_VERDICT: Verdict = { cause: "none", confidence: 0, action: { kind: "none" }, until: 0, facts: [] };

/** This port knows no cause: each verdict is `none`. A service with it operates as a service without a port. */
export const nullPort: DiagnosisPort = {
  key: () => "none",
  diagnose: () => Promise.resolve(NO_VERDICT),
  recovered: () => Promise.resolve(true),
};

const messageOf = (error: unknown): string => {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "a value with no text";
  }
};

/** This function gives a time in milliseconds, or undefined for a value that is not a time from zero with a bound. */
const timeOf = (value: unknown): number | undefined => {
  const amount = value as Partial<Quantity> | null | undefined;
  if (typeof amount?.value !== "number" || typeof amount.unit !== "string") return undefined;
  try {
    if (!convertible(amount.unit, "s")) return undefined;
    const ms = valueIn(amount as Quantity, "ms");
    return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
  } catch {
    return undefined;
  }
};

const isFraction = (value: unknown): boolean => typeof value === "number" && value >= 0 && value <= 1;

const actionProblem = (value: unknown): string | null => {
  const action = value as { readonly [field: string]: unknown } | null | undefined;
  switch (action?.["kind"] as ActionKind | undefined) {
    case "retry":
    case "change-copy":
    case "none":
      return null;
    case "back-off":
      return timeOf(action!["least"]) === undefined ? "the least time of the back-off is not a time" : null;
    case "change-path":
      return action!["prefer"] === undefined || typeof action!["prefer"] === "string" ? null : "the label of the change-path is not a text";
    case "wait-network":
      return typeof action!["key"] === "string" ? null : "the key of the wait-network is not a text";
    case "stop":
      return action!["until"] === null || timeOf(action!["until"]) !== undefined ? null : "the time of the stop is not a time or null";
    default:
      return "the action has no known kind";
  }
};

/** This function gives the problem of a verdict, or `null` for a verdict that the runner can use. */
export const verdictProblem = (value: unknown): string | null => {
  const verdict = value as Partial<Verdict> | null | undefined;
  if (typeof verdict !== "object" || verdict === null) return "the verdict is not a record";
  if (typeof verdict.cause !== "string" || verdict.cause === "") return "the cause is not a text";
  if (!isFraction(verdict.confidence)) return "the confidence is not a number from 0 to 1";
  if (typeof verdict.until !== "number" || !Number.isFinite(verdict.until)) return "the until is not a time on the clock";
  if (!Array.isArray(verdict.facts) || !verdict.facts.every((fact) => typeof fact === "string")) return "the facts are not a list of texts";
  return actionProblem(verdict.action);
};

const FLOORS = ["retry", "back-off", "change-path", "change-copy", "wait-network", "stop"] as const;

/** This function gives the problems of the options. A runner with options that have problems throws when it is made. */
export const portProblems = (options: PortOptions): string[] => {
  const problems: string[] = [];
  for (const kind of FLOORS) if (!isFraction(options.floors[kind])) problems.push(`the floor of ${kind} is not a number from 0 to 1`);
  if (!((timeOf(options.park) ?? 0) > 0)) problems.push("the park is not a time above zero with a bound");
  if (!((timeOf(options.budget.time) ?? 0) > 0)) problems.push("the time of the budget is not a time above zero with a bound");
  for (const field of ["probes", "bytes"] as const) {
    const count = options.budget[field];
    if (!(Number.isInteger(count) && count >= 0)) problems.push(`the ${field} of the budget are not a whole number from 0`);
  }
  return problems;
};

/** What one diagnosis gave: a verdict, or the text of a fault. */
interface Answer {
  readonly verdict: Verdict;
  readonly fault: string | null;
  readonly probes: number;
}

const faulty = (fault: string, probes = 0): Answer => ({ verdict: NO_VERDICT, fault, probes });

/**
 * This function makes the runner of a port. It throws for options with problems.
 *
 * - The failures with one key share one diagnosis in flight. Its verdict holds until its `until`, and at most for `park`.
 * - A throw, a verdict past the deadline or a verdict with a problem gives the action `none` and a record with the fault.
 * - A port that does not settle after its deadline keeps its key busy. Thus a key has at most one diagnosis at a time.
 * - The runner takes an action only at or above the floor of its kind.
 */
export const diagnosis = (port: DiagnosisPort, options: DiagnosisOptions): Diagnosis => {
  const problems = portProblems(options);
  if (problems.length > 0) throw new Error(`the options of the diagnosis have problems: ${problems.join("; ")}`);
  const clock = options.clock ?? realClock;
  const park = timeOf(options.park)!;
  const time = timeOf(options.budget.time)!;
  const held = new Map<string, { readonly answer: Answer; readonly until: number }>();
  const asking = new Map<string, { readonly answer: Promise<Answer>; late: boolean }>();
  const open = new Set<AbortController>();
  let closed = false;

  const ask = (key: string, failure: Failure): Promise<Answer> => {
    const control = new AbortController();
    open.add(control);
    let probes = 0;
    let bytes = 0;
    const budget: ProbeBudget = {
      signal: control.signal,
      deadline: clock.now() + time,
      spend: (size) => {
        if (control.signal.aborted || !(size >= 0) || probes >= options.budget.probes || bytes + size > options.budget.bytes) return false;
        probes += 1;
        bytes += size;
        return true;
      },
    };
    let entry: { readonly answer: Promise<Answer>; late: boolean } | undefined;
    const answer = new Promise<Answer>((resolve) => {
      const end = (result: Answer): void => {
        cancel();
        resolve(result);
        open.delete(control);
        control.abort(new Error("The diagnosis ended."));
      };
      const cancel = clock.after(time, () => {
        if (entry !== undefined) entry.late = true;
        end(faulty("the port gave no verdict in its time", probes));
      });
      cancel.unref?.();
      control.signal.addEventListener("abort", () => end(faulty("the runner closed", probes)), { once: true });
      void Promise.resolve()
        .then(() => port.diagnose(failure, budget))
        .then(
          (verdict) => {
            const problem = verdictProblem(verdict);
            const now = clock.now();
            if (problem === null && !control.signal.aborted) {
              for (const [old, { until }] of held) if (until <= now) held.delete(old);
              const until = Math.min(verdict.until, now + park);
              if (until > now) held.set(key, { answer: { verdict, fault: null, probes: 0 }, until });
            }
            end(problem === null ? { verdict, fault: null, probes } : faulty(problem, probes));
          },
          (error: unknown) => end(faulty(`the port threw: ${messageOf(error)}`, probes)),
        )
        // a port that ignores its deadline keeps its key until here
        .then(() => asking.delete(key));
    });
    entry = { answer, late: false };
    asking.set(key, entry);
    return answer;
  };

  const answerOf = async (failure: Failure): Promise<{ readonly key: string | null; readonly shared: boolean; readonly answer: Answer }> => {
    if (closed) return { key: null, shared: false, answer: faulty("the runner closed") };
    let key: string;
    try {
      key = port.key(failure);
    } catch (error) {
      return { key: null, shared: false, answer: faulty(`the port threw: ${messageOf(error)}`) };
    }
    if (typeof key !== "string") return { key: null, shared: false, answer: faulty("the key is not a text") };
    const old = held.get(key);
    if (old !== undefined && old.until > clock.now()) return { key, shared: true, answer: old.answer };
    const running = asking.get(key);
    if (running === undefined) return { key, shared: false, answer: await ask(key, failure) };
    if (running.late) return { key, shared: true, answer: faulty("the port did not settle its last diagnosis") };
    return { key, shared: true, answer: { ...(await running.answer), probes: 0 } };
  };

  /** This function gives the action to the recovery: what it took, and the reason when it took nothing. */
  const apply = (failure: Failure, verdict: Verdict, recovery: Recovery): Pick<DiagnosisRecord, "taken" | "reason" | "droppedLabel" | "fault"> => {
    const declined = (reason: DeclineReason, fault: string | null = null) => ({ taken: "none" as const, reason, droppedLabel: null, fault });
    const { action } = verdict;
    if (action.kind === "none") return { taken: "none", reason: null, droppedLabel: null, fault: null };
    if (verdict.confidence < options.floors[action.kind]) return declined("floor");
    if (!recovery.actions.includes(action.kind)) return declined("cannot-take");
    if (action.kind === "retry" && failure.sequence > 1) return declined("retry-spent");
    const label = action.kind === "change-path" ? action.prefer : undefined;
    const droppedLabel = label !== undefined && recovery.labels?.includes(label) !== true ? label : null;
    try {
      if (!recovery.take(droppedLabel === null ? action : { kind: "change-path" })) return declined("late");
    } catch (error) {
      return declined("fault", `the recovery threw: ${messageOf(error)}`);
    }
    return { taken: action.kind, reason: null, droppedLabel, fault: null };
  };

  return {
    park,
    recover: async (failure, recovery) => {
      const start = clock.now();
      const { key, shared, answer } = await answerOf(failure);
      const { verdict, probes } = answer;
      const outcome =
        answer.fault === null ? apply(failure, verdict, recovery) : { taken: "none" as const, reason: "fault" as const, droppedLabel: null, fault: answer.fault };
      const record: DiagnosisRecord = { failure, key, verdict, ...outcome, shared, took: clock.now() - start, probes };
      try {
        options.record?.(record);
      } catch (error) {
        // an error of a reader is the reader's: the host gets it, and the recovery goes on
        queueMicrotask(() => {
          throw error;
        });
      }
      return record;
    },
    close: () => {
      closed = true;
      held.clear();
      for (const control of [...open]) control.abort(new Error("The runner closed."));
    },
  };
};

/** These options name the source of a loop. */
export interface LoopSource {
  readonly kind: Failure["source"]["kind"];
  readonly name: string;
  readonly target?: Failure["target"] | undefined;
  /** This recovery is the transport of the source, for the actions `change-path` and `change-copy`. */
  readonly transport?: Recovery | undefined;
}

/** This function gives the code of an error: its `code`, or the status of an HTTP answer. */
const codeOf = (error: unknown): string | null => {
  if (typeof error !== "object" || error === null) return null;
  const { code, status } = error as { readonly code?: unknown; readonly status?: unknown };
  if (typeof code === "string" && code !== "") return code;
  return typeof status === "number" ? `http ${status}` : null;
};

const LOOP_ACTIONS: readonly ActionKind[] = ["retry", "back-off"];
const TRANSPORT_ACTIONS: readonly ActionKind[] = ["change-path", "change-copy"];

/**
 * This function gives the option `onFailure` of `loop()`. Each failed round asks the port while its backoff runs, thus a
 * slow port does not make the loop slower.
 *
 * - `retry` starts the next round at once, in place of the backoff.
 * - `back-off` keeps the next round back for its least time after the failure, and at most for the `park`.
 * - `change-path` and `change-copy` go to the transport of the source. The next round still waits its backoff.
 * - A loop with no backoff takes no `retry` and no `back-off`: its rounds keep their period.
 */
export const diagnosed =
  (runner: Diagnosis, source: LoopSource): ((failure: RoundFailure) => void) =>
  ({ end, scope, failures, next }) => {
    const { transport } = source;
    const failure: Failure = {
      source: { kind: source.kind, name: source.name },
      target: source.target ?? null,
      cause: messageOf(end.error),
      code: codeOf(end.error),
      timedOut: end.timedOut,
      took: { value: end.end - end.start, unit: "ms" },
      sequence: failures,
      scope,
    };
    void runner.recover(failure, {
      actions: [...(next === null ? [] : LOOP_ACTIONS), ...TRANSPORT_ACTIONS.filter((kind) => transport?.actions.includes(kind) === true)],
      labels: transport?.labels,
      take: (action) => {
        if (action.kind === "retry") return next!.retry();
        if (action.kind === "back-off") return next!.hold(end.end + Math.min(timeOf(action.least)!, runner.park));
        return transport!.take(action);
      },
    });
  };

/** These options bound the conformance cases of a port. */
export interface PortCaseOptions {
  readonly clock?: Clock | undefined;
  /** This time in milliseconds bounds each case. The default is 5000. */
  readonly within?: number | undefined;
}

/**
 * This function gives the conformance cases of a port. Give it failures of the kinds that the add-on reads. A case
 * throws on a failure. The cases hold these rules:
 *
 * - The key of a failure is a text, and it is the same each time.
 * - The verdict has no problem, and the port sends no probe after the budget refused one.
 * - A diagnosis with a budget of zero probes settles.
 * - A diagnosis settles after the abort of its budget.
 * - `recovered` gives true or false.
 */
export const portCases = (make: () => DiagnosisPort, failures: readonly Failure[], options: PortCaseOptions = {}): ContractCase[] => {
  const clock = options.clock ?? realClock;
  const within = options.within ?? 5000;
  const settled = <T>(work: Promise<T>, what: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const cancel = clock.after(within, () => reject(new Error(`${what} did not settle in ${within} ms`)));
      work.finally(cancel).then(resolve, reject);
    });
  const budgetOf = (probes: number, control = new AbortController()): ProbeBudget & { readonly refused: () => number } => {
    let left = probes;
    let refused = 0;
    return {
      signal: control.signal,
      deadline: clock.now() + within,
      spend: () => {
        if (left > 0 && !control.signal.aborted) {
          left -= 1;
          return true;
        }
        refused += 1;
        return false;
      },
      refused: () => refused,
    };
  };
  const valid = (verdict: Verdict): void => {
    const problem = verdictProblem(verdict);
    if (problem !== null) throw new Error(`the verdict has a problem: ${problem}`);
  };
  return failures.flatMap((failure, index): ContractCase[] => {
    const name = `failure ${index + 1} (${failure.code ?? failure.cause})`;
    return [
      {
        name: `${name}: the key is a text, and it is the same each time`,
        run: async () => {
          const port = make();
          const key = port.key(failure);
          if (typeof key !== "string") throw new Error("the key is not a text");
          if (port.key(failure) !== key) throw new Error("the key changes from one call to the next");
        },
      },
      {
        name: `${name}: the verdict has no problem`,
        run: async () => valid(await settled(make().diagnose(failure, budgetOf(100)), "the diagnosis")),
      },
      {
        name: `${name}: with a budget of zero probes, the diagnosis settles and stops at the first refusal`,
        run: async () => {
          const budget = budgetOf(0);
          valid(await settled(make().diagnose(failure, budget), "the diagnosis"));
          if (budget.refused() > 1) throw new Error(`the port asked for ${budget.refused()} probes after the budget refused`);
        },
      },
      {
        name: `${name}: the diagnosis settles after the abort of its budget`,
        run: async () => {
          const control = new AbortController();
          const work = make().diagnose(failure, budgetOf(100, control));
          control.abort(new Error("The case aborts the budget."));
          await settled(
            work.then(
              () => undefined,
              () => undefined,
            ),
            "the diagnosis after the abort",
          );
        },
      },
      {
        name: `${name}: recovered gives true or false`,
        run: async () => {
          const port = make();
          const back: unknown = await settled(port.recovered(port.key(failure), budgetOf(100)), "recovered");
          if (typeof back !== "boolean") throw new Error("recovered gave a value that is not true or false");
        },
      },
    ];
  });
};
