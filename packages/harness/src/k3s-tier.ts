import type { K3sPowerOff, K3sRecord } from "./k3s.ts";

/**
 * The gate of the k3s rung of layer E4 (`k3s.ts`, SYS-85). The workflow `k3s.yml` boots two guests of QEMU, a k3s
 * server and a k3s agent, and it powers off the agent. A power-off stops the kernel of the agent, as in the loss of a
 * real node. A frozen container in kind keeps its kernel.
 *
 * This file reads the record of that arm, and gives each difference from the cases of the self-test as data. The
 * control case examines the boots, the join and a hold with no fault. The loss case and the return case examine
 * each power-off.
 */

/** The kinds of fault that the k3s rung applies. */
export type K3sFaultKind = "node-loss";

/** The kinds of fault that the gate of the k3s rung examines. */
export const K3S_TIER_FAULTS: readonly K3sFaultKind[] = ["node-loss"];

/** The format of the record. The type holds it equal to the format that `k3s.ts` writes, with no import of `k3s.ts`. */
const FORMAT: K3sRecord["format"] = "harness-k3s/1";

/** The nodes of the arm. Each needs its first boot in the record. */
const NODES = ["server", "agent"] as const;

/** The control case: two guests on the pinned kernel boot in their time, join, and stay Ready with no fault. */
export interface K3sControlCase {
  readonly kind: "control";
  readonly name: string;
  /** This text is the release of the pinned kernel, the version of `vm/linux.json`. */
  readonly kernel: string;
  /** This text is the pinned release of k3s, the version of `vm/k3s.json`. */
  readonly k3s: string;
  /** The first boot of each guest to ssh must take this time in ms or less. */
  readonly bootMaxMs: number;
  /** The two nodes must be Ready in this time in ms or less, from the start of the server. */
  readonly readyMaxMs: number;
  /** The hold must last this time in ms or more, with no change of the Ready condition of a node. */
  readonly holdMinMs: number;
}

/** The loss case: the server sets the Ready condition of the lost agent to `Unknown` in a range of time. */
export interface K3sLossCase {
  readonly kind: "loss";
  readonly name: string;
  readonly fault: K3sFaultKind;
  /** The count of the runs that are not void must be this count or more. */
  readonly runsMin: number;
  /** The time in s from the power-off to the first poll that reads `Unknown` must be in this range, for each counted run. */
  readonly unknown: readonly [number, number];
}

/** The return case: after the agent boots again, the pod of the workload has a new sandbox or a higher restart count. */
export interface K3sReturnCase {
  readonly kind: "return";
  readonly name: string;
  readonly fault: K3sFaultKind;
  /** The count of the runs that are not void must be this count or more. */
  readonly runsMin: number;
}

/** One case of the self-test of the k3s rung. */
export type K3sCase = K3sControlCase | K3sLossCase | K3sReturnCase;

const inRange = (value: number, [low, high]: readonly [number, number]): boolean => value >= low && value <= high;

const controlProblems = (record: K3sRecord, expected: K3sControlCase): string[] => {
  const problems: string[] = [];
  if (record.error !== null) problems.push(`the arm stopped: ${record.error}`);
  if (record.k3s !== expected.k3s) problems.push(`the arm operated k3s ${record.k3s}, not the pinned release ${expected.k3s}`);
  for (const node of NODES) {
    const boot = record.boots.find((each) => each.node === node);
    if (boot === undefined) {
      problems.push(`the record has no boot of the ${node}`);
      continue;
    }
    if (boot.kernel !== expected.kernel) problems.push(`the ${node} booted the kernel ${boot.kernel}, not the pinned kernel ${expected.kernel}`);
    if (!(boot.ms <= expected.bootMaxMs)) problems.push(`the boot of the ${node} took ${boot.ms} ms, not ${expected.bootMaxMs} ms or less`);
  }
  if (record.readyMs === null) problems.push("the two nodes were not Ready");
  else if (!(record.readyMs <= expected.readyMaxMs)) problems.push(`the two nodes were Ready in ${record.readyMs} ms, not ${expected.readyMaxMs} ms or less`);
  if (record.hold === null) problems.push("the record has no hold");
  else {
    if (!(record.hold.ms >= expected.holdMinMs)) problems.push(`the hold lasted ${record.hold.ms} ms, not ${expected.holdMinMs} ms or more`);
    if (record.hold.changes !== 0) problems.push(`the Ready condition of a node changed in ${record.hold.changes} of ${record.hold.polls} polls of the hold`);
  }
  return problems;
};

/** This function gives the counted runs, and a problem when they are too few. */
const countedOf = (record: K3sRecord, runsMin: number): { readonly counted: readonly K3sPowerOff[]; readonly problems: string[] } => {
  const counted = record.runs.filter((run) => run.void === null);
  return { counted, problems: counted.length < runsMin ? [`the arm has ${counted.length} power-offs that are not void, not ${runsMin} or more`] : [] };
};

const lossProblems = (record: K3sRecord, expected: K3sLossCase): string[] => {
  const { counted, problems } = countedOf(record, expected.runsMin);
  const [low, high] = expected.unknown;
  for (const run of counted) {
    const id = `the power-off ${run.index}`;
    if (run.killedAt === null) problems.push(`${id} has no time of the power-off`);
    else if (run.unknownAt === null) problems.push(`${id} gave no Ready condition Unknown`);
    else {
      const seconds = (run.unknownAt - run.killedAt) / 1000;
      if (!inRange(seconds, expected.unknown)) problems.push(`${id} gave Unknown after ${seconds} s, not ${low} s to ${high} s`);
    }
  }
  return problems;
};

const returnProblems = (record: K3sRecord, expected: K3sReturnCase): string[] => {
  const { counted, problems } = countedOf(record, expected.runsMin);
  for (const run of counted) {
    const id = `the power-off ${run.index}`;
    const { before, after } = run;
    if (run.readyAt === null) problems.push(`${id}: the agent was not Ready again`);
    if (before === null || after === null) {
      problems.push(`${id} has no pod ${before === null ? "before the power-off" : "after the return"}`);
      continue;
    }
    if (after.sandbox === "") problems.push(`${id}: the pod has no ready sandbox after the return`);
    else if (after.sandbox === before.sandbox && !(after.restarts > before.restarts)) {
      problems.push(`${id}: the pod kept its sandbox ${before.sandbox.slice(0, 12)} and its restart count ${before.restarts}`);
    }
  }
  return problems;
};

/**
 * This function gives each difference between the record of an arm of the k3s rung and the result that a case
 * expects. No record, a record of another format or no counted run gives a problem: a void arm does not pass.
 */
export const k3sArmProblems = (record: K3sRecord | null, cases: readonly K3sCase[]): string[] =>
  cases.flatMap((each) => {
    const problems =
      record === null
        ? ["the arm has no record"]
        : record.format !== FORMAT
          ? [`the record has the format ${String(record.format)}, not ${FORMAT}`]
          : each.kind === "control"
            ? controlProblems(record, each)
            : each.kind === "loss"
              ? lossProblems(record, each)
              : returnProblems(record, each);
    return problems.map((problem) => `${each.name}: ${problem}`);
  });
