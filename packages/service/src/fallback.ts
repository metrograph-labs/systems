// @mark1russell7/service/fallback: one message over some paths, one after another, until a path confirms it.
// The runner knows no path and no order. The caller gives the next path at each step, for example from `deliveryOrder` of
// `@mark1russell7/stack-risk` with the parts that are down at that time. The entry imports no node: module and no zod.

import type { Machine, TransitionDef } from "@mark1russell7/automata";
import type { Transition } from "@mark1russell7/automata/replay";
import type { Quantity } from "@mark1russell7/quantity";
import { convertible, valueIn } from "@mark1russell7/quantity";
import type { Cancel, Clock } from "./clock.ts";
import { realClock } from "./clock.ts";

/** One path of a message, for one try. */
export interface FallbackPath {
  /** The name of the path. A message uses each name one time at most. It is an attribute of the metrics, thus the names are a small set. */
  readonly name: string;
  /** This time is the wait for a confirmation. After it, the next path starts, and this path stays open. */
  readonly timeout: Quantity;
  /**
   * This function sends the message on the path. Its promise fulfills when the path confirms the message, and it
   * rejects when the path refuses it. The signal aborts when a different path confirms, or when the message ends.
   */
  readonly send: (signal: AbortSignal) => Promise<unknown>;
}

/**
 * How one try ended.
 *
 * - `confirmed`: the path confirmed in its time-out.
 * - `late`: the path confirmed after its time-out, while a later path was open.
 * - `refused`: the path rejected the message.
 * - `dropped`: the message ended before the path settled.
 */
export type TryEnd = "confirmed" | "late" | "refused" | "dropped";

/** One try of a message on one path. Each time is in milliseconds on the clock of the runner. */
export interface FallbackTry {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly result: TryEnd;
  /** This text is the text of the refusal, or null. */
  readonly error: string | null;
}

/** The end of one message. */
export interface FallbackResult {
  /** `delivered`: a path confirmed. `exhausted`: no path is left. `stopped`: the signal of the caller aborted. */
  readonly state: "delivered" | "exhausted" | "stopped";
  /** This name is the name of the path that confirmed, or null. */
  readonly path: string | null;
  /** The tries, in the sequence of their starts. */
  readonly tries: readonly FallbackTry[];
  /** This time is from the start to the end of the message, in milliseconds. */
  readonly took: number;
  /** This text names the fault of `next`: a throw, a name that comes two times or a time-out that is not valid. Else it is null. */
  readonly fault: string | null;
}

/** The record of one message, for the telemetry. */
export interface FallbackRecord extends FallbackResult {
  /** The name of the kind of the message, from the options. */
  readonly name: string;
  /** This value is the trace of the options. */
  readonly trace: unknown;
}

/** The options of `fallback`. */
export interface FallbackOptions {
  /** The name of the kind of the message, for example `alert`. It is an attribute of the metrics. */
  readonly name: string;
  /**
   * This function gives the next path, or null when no path is left. It gets the names of the paths that this message
   * used before. The runner calls it at each step, thus the state at that time decides the order.
   */
  readonly next: (tried: readonly string[]) => FallbackPath | null;
  /** This clock starts the time-outs. The default is the real clock. */
  readonly clock?: Clock | undefined;
  /** The abort of this signal ends the message, for example the signal of a scope with a deadline. */
  readonly signal?: AbortSignal | undefined;
  /** This value is the trace of the message, for example `trace` of its scope. */
  readonly trace?: unknown;
  /** This function gets the record of the message at its end. `fallbackTelemetry()` of the entry `/otel` gives it. */
  readonly record?: ((record: FallbackRecord) => void) | undefined;
  /** This function gets each transition of the message, for a replay on `FALLBACK_MACHINE`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
}

const t = (id: string, on: string, to: string, extra: Partial<TransitionDef> = {}): TransitionDef => ({ id, from: "trying", on, to, ...extra });

/** The machine of one message over its paths. A test replays the transitions of `fallback` on it. */
export const FALLBACK_MACHINE: Machine = {
  format: "mark1russell7.machine/1",
  id: "service.machine.fallback",
  title: "One message over some paths, until a path confirms it",
  layer: "self",
  version: "0.1.0",
  sources: [{ ref: "packages/service/src/fallback.ts (the runtime implements this document)", rung: "implemented" }],
  states: {
    trying: { initial: true, note: "the newest path is in its time-out, and each path before it that did not settle stays open" },
    delivered: { final: true },
    exhausted: { final: true, note: "the newest path had its time, and no path is left" },
    stopped: { final: true },
  },
  events: {
    expire: { kind: "timer", note: "the end of the time-out of the newest path" },
    refuse: { kind: "local", note: "the newest path rejects the message" },
    confirm: { kind: "local", note: "an open path confirms the message" },
    none: { kind: "local", note: "the caller has no path at the start" },
    stop: { kind: "local", note: "the abort of the signal of the caller" },
  },
  knobs: { timeout: { key: "path.timeout", scope: "path", unit: "s", default: null } },
  timers: {
    path: { duration: { knob: "timeout", unit: "s" }, arms: ["enter:trying"], cancels: ["refuse", "confirm", "stop"], fires: "expire" },
  },
  transitions: [
    t("expire", "expire", "trying", { guard: "a path is left", timer: "path" }),
    t("refuse", "refuse", "trying", { guard: "a path is left" }),
    t("confirm", "confirm", "delivered"),
    t("expire-last", "expire", "exhausted", { guard: "no path is left", timer: "path" }),
    t("refuse-last", "refuse", "exhausted", { guard: "no path is left" }),
    t("none", "none", "exhausted"),
    t("stop", "stop", "stopped"),
  ],
};

const textOfError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** This function gives the milliseconds of a time-out, or null when it is not a time of 0 or more. */
const timeOf = (timeout: Quantity): number | null => {
  if (!convertible(timeout.unit, "ms")) return null;
  const value = valueIn(timeout, "ms");
  return value >= 0 && Number.isFinite(value) ? value : null;
};

interface Open {
  readonly path: string;
  readonly start: number;
  readonly control: AbortController;
  expired: boolean;
  settled: { readonly end: number; readonly result: TryEnd; readonly error: string | null } | null;
}

/**
 * This function sends one message over the paths of `next`, one after another, until a path confirms it.
 *
 * - The next path starts when the newest path refuses the message, or when its time-out ends.
 * - A path stays open after its time-out: its late confirmation ends the message too. Thus a slow path is not lost, and
 *   the reader can get the message two times. Give each message an id that the reader can compare.
 * - The first confirmation ends the message, and the signal of each other path aborts.
 * - When no path is left, the message ends at the end of the newest path, also when an older path is open.
 * - A fault of `next` ends the message as `exhausted`, and `fault` names it. The promise of the function does not reject.
 *
 * The function does not try one path two times. For more tries of one path, use the backoff in its `send`.
 */
export const fallback = (options: FallbackOptions): Promise<FallbackResult> =>
  new Promise((resolve) => {
    const { name, next, clock = realClock, signal } = options;
    const begin = clock.now();
    const open: Open[] = [];
    let timer: Cancel | null = null;
    let ended = false;
    let fault: string | null = null;

    /** This function gives a value to an observer. A fault of the observer does not change the message. */
    const tell = <T>(observer: ((value: T) => void) | undefined, value: T): void => {
      try {
        observer?.(value);
      } catch {
        // the message has its own result, and its caller waits for it
      }
    };

    const finish = (state: FallbackResult["state"], on: string, path: string | null): void => {
      ended = true;
      timer?.();
      signal?.removeEventListener("abort", stop);
      const end = clock.now();
      const tries = open.map((one): FallbackTry => ({ path: one.path, start: one.start, ...(one.settled ?? { end, result: "dropped" as const, error: null }) }));
      for (const one of open) if (one.settled === null) one.control.abort(new Error(`the message ended: ${state}`));
      tell(options.onTransition, { machine: "fallback", instance: name, from: "trying", on, to: state, at: end });
      const result: FallbackResult = { state, path, tries, took: end - begin, fault };
      tell(options.record, { ...result, name, trace: options.trace });
      resolve(result);
    };
    const stop = (): void => {
      if (!ended) finish("stopped", "stop", null);
    };

    /** This function asks for the next path. A fault gives null, and `fault` names it. */
    const ask = (): { readonly path: FallbackPath; readonly timeout: number } | null => {
      const tried = open.map((one) => one.path);
      try {
        const path = next(tried);
        if (path === null) return null;
        const timeout = timeOf(path.timeout);
        if (timeout === null) fault = `the time-out of the path "${path.name}" is not a time of 0 or more`;
        else if (tried.includes(path.name)) fault = `the path "${path.name}" comes two times`;
        else return { path, timeout };
      } catch (error) {
        fault = `next threw: ${textOfError(error)}`;
      }
      return null;
    };

    const advance = (on: "none" | "expire" | "refuse"): void => {
      timer?.();
      timer = null;
      const found = ask();
      if (found === null) return finish("exhausted", on, null);
      if (on !== "none") tell(options.onTransition, { machine: "fallback", instance: name, from: "trying", on, to: "trying", at: clock.now() });
      const one: Open = { path: found.path.name, start: clock.now(), control: new AbortController(), expired: false, settled: null };
      open.push(one);
      timer = clock.after(found.timeout, () => {
        one.expired = true;
        if (!ended) advance("expire");
      });
      const settle = (result: TryEnd, error: string | null): boolean => {
        if (ended) return false;
        one.settled = { end: clock.now(), result, error };
        return true;
      };
      let sent: Promise<unknown>;
      try {
        sent = Promise.resolve(found.path.send(one.control.signal));
      } catch (error) {
        sent = Promise.reject(error);
      }
      sent.then(
        () => {
          if (settle(one.expired ? "late" : "confirmed", null)) finish("delivered", "confirm", one.path);
        },
        (error: unknown) => {
          // the refusal of an older path changes nothing: a later path has the message
          if (settle("refused", textOfError(error)) && !one.expired) advance("refuse");
        },
      );
    };

    if (signal?.aborted === true) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    advance("none");
  });
