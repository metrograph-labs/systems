// The checks of one node (SYS-178). Each check has a poller and a latch, as a check of `run()`. A readiness check that does not
// pass is a cause of its node, and a liveness check that trips is a failure of its node.

import type { Clock } from "../clock.ts";
import { latch } from "../latch.ts";
import { poller } from "../poller.ts";
import type { OwnReason } from "./readiness.ts";
import type { NodeCheck, NodeCheckReport } from "./types.ts";

/** The checks of one life of a node. */
export interface NodeChecks {
  /** This flag is false when a liveness check trips. */
  readonly alive: boolean;
  /** The readiness checks that do not pass. A check with no answer yet does not pass. */
  own(): readonly OwnReason[];
  reports(): readonly NodeCheckReport[];
  start(): void;
  stop(): void;
}

/** The owner of the checks of a node. */
export interface CheckOwner {
  readonly node: string;
  readonly clock: Clock;
  readonly random: () => number;
  /** This function gets the report of a check each time its state changes. */
  changed(report: NodeCheckReport): void;
  /** This function gets the error of a liveness check that trips. */
  tripped(error: Error): void;
}

/** The state of one check: its latch, its last cause and its poller. */
interface Entry {
  readonly check: NodeCheck;
  report(): NodeCheckReport;
  start(): void;
  stop(): void;
}

const entryOf = (check: NodeCheck, owner: CheckOwner): Entry => {
  const { clock } = owner;
  // a readiness check starts tripped: a node with no answer yet is not ready
  const held = latch({ type: "debounce", interval: check.poll.interval, failAfter: check.failAfter ?? 3, recoverAfter: check.recoverAfter ?? 1 }, clock, check.gates === "readiness", () => {});
  let answered = false;
  let cause: string | null = null;
  const report = (): NodeCheckReport => ({ name: check.name, gates: check.gates, state: !answered ? "pending" : held.tripped ? "failing" : "passing", since: held.since, cause: held.tripped ? cause : null });
  const loop = poller({
    name: `${owner.node}/${check.name}`,
    poll: check.poll,
    run: check.run,
    clock,
    random: owner.random,
    forced: () => false,
    // the parts of the graph keep the process alive, not the checks of them
    unrefLoop: true,
    record: (result) => {
      const before = report().state;
      if (result.outcome !== "indeterminate") {
        answered = true;
        cause = result.outcome === "ok" ? null : result.cause;
      }
      held.record(result);
      const after = report();
      if (after.state === before) return;
      owner.changed(after);
      if (check.gates === "liveness" && after.state === "failing") owner.tripped(new Error(`the check ${check.name} of the node ${owner.node} failed: ${cause ?? "no cause"}`));
    },
  });
  return { check, report, start: () => loop.start(0), stop: () => (loop.stop(), held.stop()) };
};

/** This function makes the checks of a node. `start` polls each check at once, and then at the interval of its poll. */
export const nodeChecks = (checks: readonly NodeCheck[], owner: CheckOwner): NodeChecks => {
  const entries = checks.map((check) => entryOf(check, owner));
  return {
    get alive() {
      return entries.every(({ check, report }) => check.gates !== "liveness" || report().state !== "failing");
    },
    own: () =>
      entries
        .filter(({ check, report }) => check.gates === "readiness" && report().state !== "passing")
        .map(({ check, report }) => ({ check: check.name, since: report().since })),
    reports: () => entries.map(({ report }) => report()),
    start: () => entries.forEach(({ start }) => start()),
    stop: () => entries.forEach(({ stop }) => stop()),
  };
};
