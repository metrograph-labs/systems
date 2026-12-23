// @mark1russell7/service/removal: the guard against a false removal (S6). A service has two views: the report from its
// inside and the checks of its callers from the outside. One check from one place can be wrong. The network of one
// observer, or a check that reads a shared dependency, fails while the service works. Thus the guard removes a service
// only when the two views agree. The entry imports no `node:` module and no zod. A client in a browser can use it.

import type { Machine } from "@mark1russell7/automata";
import type { Transition } from "@mark1russell7/automata/replay";
import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import type { Cancel, Clock } from "./clock.ts";
import { realClock } from "./clock.ts";
import type { Outcome } from "./latch.ts";
import type { CheckFn } from "./poller.ts";

/** A view tells where a signal comes from: the service itself, or an observer outside it. */
export type View = "inside" | "outside";

/** This declaration tells when a guard removes a service. Each field is necessary: the guard has no defaults. */
export interface RemovalSpec {
  /** This name identifies the service in each decision. */
  readonly name: string;
  /** This whole number from 1 is the count of outside places that must see the failure. */
  readonly places: number;
  /** This time is the age at which a signal tells nothing more. Make it longer than the interval of the checks. */
  readonly fresh: Quantity;
  /**
   * This verdict is the meaning of an inside report that stopped. `error`: a silent service is a failed one, and the
   * outside view alone then decides. `indeterminate`: a silent service stays, whatever the outside sees.
   */
  readonly silence: "error" | "indeterminate";
}

/** A signal is one verdict on the service from one place. */
export interface Signal {
  readonly view: View;
  /** This name is the place of the observer, for example a zone or a caller. A place has one vote: its latest signal. */
  readonly from: string;
  readonly outcome: Outcome;
}

/**
 * A reason tells why the guard decided.
 * - `agree`: the inside and the outside see the failure.
 * - `inside-only` and `outside-only`: one view fails and the other one passes.
 * - `unconfirmed`: one view fails, and the other one tells nothing.
 * - `healthy`: no view fails, and one view or more passes.
 * - `no-signal`: no view tells anything.
 */
export type RemovalReason = "agree" | "inside-only" | "outside-only" | "unconfirmed" | "healthy" | "no-signal";

/** A decision is the state of the guard at one time, with its evidence. */
export interface RemovalDecision {
  readonly service: string;
  readonly action: "keep" | "remove";
  readonly reason: RemovalReason;
  readonly inside: Outcome;
  readonly outside: Outcome;
  /** These names are the fresh outside places that see a failure, in the order of the alphabet. */
  readonly failing: readonly string[];
  /** This count is the fresh outside places that see the service work. */
  readonly passing: number;
  /** This time is on the clock of the guard, in milliseconds. */
  readonly at: number;
}

/** These options tell where a guard gets its time and where its decisions go. */
export interface RemovalOptions {
  readonly clock?: Clock | undefined;
  /** This function gets the first decision, and each decision with another action or another reason. */
  readonly onDecision?: ((decision: RemovalDecision) => void) | undefined;
  /** This function gets each transition, for `replay` of `@mark1russell7/automata/replay`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
}

/** A guard holds the latest signal of each place, and decides if the service leaves its callers. */
export interface RemovalGuard {
  /** This method records a signal and gives the decision after it. */
  report(signal: Signal): RemovalDecision;
  /** This method decides again from the signals that are fresh. */
  decision(): RemovalDecision;
  /**
   * This method puts the guard in front of a readiness check. The outcome of the check is the inside signal. The guarded
   * check then fails only when the guard removes the service. Before its first pass, the outcome goes through with no
   * change, because a service must earn its readiness.
   *
   * `within` bounds the check. Make it shorter than the timeout of the poll. The runtime counts a poll at its timeout as a
   * failure, and the guard cannot change that result.
   */
  check(run: CheckFn, within: Quantity): CheckFn;
}

/** This document is the machine of the guard. A removed service comes back on evidence, not on silence. */
export const REMOVAL_MACHINE: Machine = {
  format: "mark1russell7.machine/1",
  id: "service.machine.removal",
  title: "The guard against a false removal",
  layer: "self",
  version: "0.1.0",
  sources: [{ ref: "packages/service/src/removal.ts (the guard implements this document)", rung: "implemented" }],
  states: { kept: { initial: true }, removed: {} },
  events: { agree: { kind: "local" }, differ: { kind: "local" }, recovered: { kind: "local" } },
  knobs: {
    places: { key: "places", scope: "service", unit: "count", default: null },
    fresh: { key: "fresh", scope: "service", unit: "s", default: null },
  },
  timers: {},
  transitions: [
    { id: "keep", from: "kept", on: ["differ", "recovered"], to: "kept" },
    { id: "remove", from: "kept", on: "agree", to: "removed", guard: "the inside fails and places outside observers or more see it" },
    { id: "stay", from: "removed", on: ["agree", "differ"], to: "removed" },
    { id: "return", from: "removed", on: "recovered", to: "kept", guard: "the inside passes and the outside does not fail" },
  ],
};

interface Held {
  readonly outcome: Outcome;
  readonly at: number;
}

/**
 * This function makes a guard. The outside view fails when `places` observers or more see the failure, and they are more
 * than the observers that see the service work. The inside view fails when one fresh report or more fails.
 *
 * - The guard removes the service only when the two views fail.
 * - A removed service comes back when its inside passes and the outside does not fail. Silence does not bring it back.
 * - A signal older than `fresh` leaves the guard. Thus the memory of the guard is the count of its live observers.
 * - The guard has no timer. A signal goes stale at the next `report()` or `decision()`.
 */
export const removalGuard = (spec: RemovalSpec, options: RemovalOptions = {}): RemovalGuard => {
  const fresh = valueIn(spec.fresh, "ms");
  if (!Number.isInteger(spec.places) || spec.places < 1)
    throw new RangeError(`the guard of ${spec.name} needs a whole number of places above zero, not ${spec.places}`);
  if (!(fresh > 0)) throw new RangeError(`the guard of ${spec.name} needs a time above zero for fresh, not ${fresh} ms`);
  const clock = options.clock ?? realClock;
  const held: Record<View, Map<string, Held>> = { inside: new Map(), outside: new Map() };
  let reported = false;
  let removed = false;
  let last: RemovalDecision | null = null;

  /** This function drops the stale signals of a view, and gives the fresh ones. */
  const live = (view: View, now: number): [string, Held][] => {
    for (const [from, signal] of held[view]) if (now - signal.at > fresh) held[view].delete(from);
    return [...held[view]];
  };

  const insideOf = (now: number): Outcome => {
    const signals = live("inside", now);
    if (signals.length === 0) return reported ? spec.silence : "indeterminate";
    if (signals.some(([, signal]) => signal.outcome === "error")) return "error";
    return signals.some(([, signal]) => signal.outcome === "ok") ? "ok" : "indeterminate";
  };

  const reasonOf = (inside: Outcome, outside: Outcome): RemovalReason => {
    if (inside === "error" && outside === "error") return "agree";
    if (inside === "error") return outside === "ok" ? "inside-only" : "unconfirmed";
    if (outside === "error") return inside === "ok" ? "outside-only" : "unconfirmed";
    return inside === "ok" || outside === "ok" ? "healthy" : "no-signal";
  };

  const decide = (): RemovalDecision => {
    const now = clock.now();
    const inside = insideOf(now);
    const seen = live("outside", now);
    const failing = seen.flatMap(([from, signal]) => (signal.outcome === "error" ? [from] : [])).sort();
    const passing = seen.filter(([, signal]) => signal.outcome === "ok").length;
    const outside: Outcome = failing.length >= spec.places && failing.length > passing ? "error" : passing > 0 ? "ok" : "indeterminate";
    const reason = reasonOf(inside, outside);
    const on = reason === "agree" ? "agree" : inside === "ok" && outside !== "error" ? "recovered" : "differ";
    const from = removed ? "removed" : "kept";
    if (on === "agree") removed = true;
    if (on === "recovered") removed = false;
    const decision: RemovalDecision = { service: spec.name, action: removed ? "remove" : "keep", reason, inside, outside, failing, passing, at: now };
    options.onTransition?.({ at: now, instance: spec.name, from, to: removed ? "removed" : "kept", on });
    if (last?.action !== decision.action || last.reason !== decision.reason) options.onDecision?.(decision);
    last = decision;
    return decision;
  };

  const report = (signal: Signal): RemovalDecision => {
    if (signal.view === "inside") reported = true;
    // the last write of a place is its vote
    held[signal.view].set(signal.from, { outcome: signal.outcome, at: clock.now() });
    return decide();
  };

  return {
    report,
    decision: decide,
    check: (run, within) => {
      const bound = valueIn(within, "ms");
      if (!(bound > 0)) throw new RangeError(`the guarded check of ${spec.name} needs a bound above zero, not ${bound} ms`);
      let earned = false;
      return async (signal) => {
        const inner = new AbortController();
        const abort = (): void => inner.abort(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        let cancel: Cancel | undefined;
        const late = new Promise<never>((_, reject) => {
          cancel = clock.after(bound, () => {
            const reason = new DOMException(`The check had no answer in ${bound} ms.`, "TimeoutError");
            reject(reason);
            inner.abort(reason);
          });
        });
        let outcome: Outcome;
        let thrown: { readonly error: unknown } | null = null;
        try {
          outcome = (await Promise.race([(async () => run(inner.signal))(), late])) ?? "ok";
        } catch (error) {
          outcome = "error";
          thrown = { error };
        } finally {
          cancel?.();
          signal.removeEventListener("abort", abort);
        }
        const { action } = report({ view: "inside", from: spec.name, outcome });
        if (outcome === "ok") earned = true;
        if (earned && action === "keep") return outcome === "error" ? "ok" : outcome;
        if (thrown !== null) throw thrown.error;
        return earned ? "error" : outcome;
      };
    },
  };
};
