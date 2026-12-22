import { median } from "@mark1russell7/rigor-statistics";
import { valueIn } from "@mark1russell7/quantity";
import type { Cell, Run } from "./cell.ts";
import type { Manifest } from "./lab.ts";
import { measure, type Outcome } from "./observe.ts";
import type { VmFaults, VmLeaseSystem, VmLoss } from "./vm-faults.ts";
import type { VmGroup, VmGroupLeaseSystem, VmGroupSubject } from "./vm-group.ts";
import type { VmBoot } from "./vm.ts";

/**
 * The gate of the VM tier of layer E4 (`vm.ts`). The workflow `vm.yml` operates one arm `e4`: QEMU boots the pinned
 * kernel, and the cells of T01 operate in the guest. Each cell applies its fault in the lab of the guest.
 *
 * This file reads the records of that arm, and gives each difference from the cases of the self-test as data. A
 * control case examines the boot and the guest. A fault case examines the measure of each run of one cell.
 *
 * After the cells, the arm applies the faults that need the kernel of the guest (`vm-faults.ts`). A loss case examines
 * the acknowledged writes of one server after a power-off or a failed fsync. A lease case examines the time that a
 * lease holds when the wall clock steps.
 *
 * Then the arm applies a power-off and a step of the clock to one member of a group in a second guest (`vm-group.ts`).
 * A group-loss case examines one side of the group. A group-stall case examines the time with no acknowledgement. A
 * group-lease case examines a lease while the clock of the other guest steps.
 */

/** The kinds of fault that the cells of the arm apply in the guest. */
export type VmFaultKind = "blackhole" | "stall";

/** The kinds of fault that the gate of the VM tier examines. */
export const VM_TIER_FAULTS: readonly VmFaultKind[] = ["blackhole", "stall"];

/** The kinds of fault that the arm applies to the guest itself. Each word is a fault of the rig map, with its layer. */
export type VmGuestFaultKind = "disk-lose-unsynced" | "disk-fsync-error" | "clock-step";

/** The kinds of fault of the guest that the gate examines, each with its layer in the rig map. */
export const VM_GUEST_FAULTS: Readonly<Record<VmGuestFaultKind, "disk" | "clock">> = { "disk-lose-unsynced": "disk", "disk-fsync-error": "disk", "clock-step": "clock" };

/** The format of the boot record. The type holds it equal to the format that `vm.ts` writes, with no import of `vm.ts`. */
const BOOT_FORMAT: VmBoot["format"] = "harness-vm-boot/1";

/** The format of the record of a cell, as the cells write it. */
export const CELL_RECORD_FORMAT = "loom.cell-record/1";

/** These are the parts of the record of a cell that the gate reads. */
export interface VmCellRecord {
  readonly format: string;
  readonly cell: Cell;
  readonly manifests: readonly Pick<Manifest, "kernel" | "substrate">[];
  readonly runs: readonly Run[];
}

/** The records of one arm `e4`: its boot record, or null when the guest did not boot, and the record of each cell. */
export interface VmArm {
  readonly boot: VmBoot | null;
  readonly records: readonly VmCellRecord[];
  /** This value is the record of the faults of the guest, or null when the arm has none. */
  readonly faults?: VmFaults | null;
  /** This value is the record of the faults of a group in two guests, or null when the arm has none. */
  readonly group?: VmGroup | null;
}

/** The control case: the guest operates the pinned kernel, boots in its time, and the host takes little of its CPU. */
export interface VmControlCase {
  readonly kind: "control";
  readonly name: string;
  /** This text is the release of the pinned kernel, the version of `vm/linux.json`. */
  readonly kernel: string;
  /** The boot to Docker must take this time in ms or less. */
  readonly bootMaxMs: number;
  /** The steal of each run, the share of the CPU that the host took, must be this share or less. */
  readonly stealMax: number;
}

/** A fault case: the measure of each run of one cell of the arm, against the result that the case expects. */
export interface VmFaultCase {
  readonly kind: "fault";
  readonly name: string;
  /** This text is the name of the cell. */
  readonly cell: string;
  readonly fault: VmFaultKind;
  /** Each counted run must end with this outcome. An `error` also needs `errno`. */
  readonly outcome: "error" | "answered";
  readonly errno?: string;
  /** The count of the runs that are not void must be this count or more. */
  readonly runsMin: number;
  /** The median of the measured times in s must be in this range. */
  readonly median?: readonly [number, number];
  /** The measured time in s of each counted run must be in this range. */
  readonly each?: readonly [number, number];
}

/** A loss case: the acknowledged writes that one server does not have after a power-off or a failed fsync. */
export interface VmLossCase {
  readonly kind: "loss";
  readonly name: string;
  readonly fault: "disk-lose-unsynced" | "disk-fsync-error";
  /** This text is the ID of the server and its setting, from `VM_SUBJECTS`. */
  readonly subject: string;
  readonly runsMin: number;
  /** Each run must have this count of acknowledged writes or more: a run with no write tells nothing. */
  readonly ackedMin: number;
  /** `none` refuses each lost write. A range is the age in ms of the oldest lost write at the fault. A run with no lost write has the age 0. */
  readonly lostMs: "none" | readonly [number, number];
  /** The last acknowledgement must come in this time in ms after the fault: a server that has a failed fsync stops. */
  readonly lastAckMaxMs?: number;
}

/** A lease case: the time that the lease of a holder holds when the wall clock steps 2 s after its grant. */
export interface VmLeaseCase {
  readonly kind: "lease";
  readonly name: string;
  readonly system: VmLeaseSystem;
  readonly stepMs: number;
  readonly runsMin: number;
  /** The lease must hold for a time in this range, in ms, on the monotonic clock. */
  readonly heldMs: readonly [number, number];
}

/** A group-loss case: the acknowledged writes that one side of a group does not have after a power-off of the other guest. */
export interface VmGroupLossCase extends Pick<VmLossCase, "name" | "runsMin" | "ackedMin" | "lostMs"> {
  readonly kind: "group-loss";
  readonly subject: VmGroupSubject;
  /** `without` is the side that stays, while the other guest is off. `base` and `fault` are the two sides after the return. */
  readonly side: "without" | "base" | "fault";
}

/** A group-stall case: the longest time with no acknowledgement of etcd after the power-off of its leader. */
export interface VmGroupStallCase {
  readonly kind: "group-stall";
  readonly name: string;
  readonly runsMin: number;
  readonly stallMs: readonly [number, number];
}

/** A group-lease case: the time that a lease holds when the clock of the other guest steps. */
export interface VmGroupLeaseCase {
  readonly kind: "group-lease";
  readonly name: string;
  readonly system: VmGroupLeaseSystem;
  readonly stepMs: number;
  readonly runsMin: number;
  readonly heldMs: readonly [number, number];
  /** With this value, the raft term of etcd stays: the step of the clock of the leader gives no election. */
  readonly sameTerm?: true;
}

/** One case of the self-test of the VM tier. */
export type VmCase = VmControlCase | VmFaultCase | VmLossCase | VmLeaseCase | VmGroupLossCase | VmGroupStallCase | VmGroupLeaseCase;

/** The measured step of the clock can differ from the step of the case by this time, in ms. */
const STEP_TOLERANCE_MS = 100;

const wordsOf = (outcome: Outcome): string => (outcome.kind === "error" ? `the error ${outcome.errno}` : outcome.kind);

const range = ([low, high]: readonly [number, number]): string => `${low} s to ${high} s`;

const inRange = (value: number, [low, high]: readonly [number, number]): boolean => value >= low && value <= high;

const controlProblems = (arm: VmArm, expected: VmControlCase): string[] => {
  const problems: string[] = [];
  const { boot } = arm;
  if (boot === null) return ["the arm has no boot record: the guest did not boot"];
  if (boot.format !== BOOT_FORMAT) problems.push(`the boot record has the format ${String(boot.format)}, not ${BOOT_FORMAT}`);
  if (boot.kernel !== expected.kernel) problems.push(`the guest booted the kernel ${boot.kernel}, not the pinned kernel ${expected.kernel}`);
  if (!(boot.ms <= expected.bootMaxMs)) problems.push(`the boot to Docker took ${boot.ms} ms, not ${expected.bootMaxMs} ms or less`);
  if (arm.records.length === 0) problems.push("the arm has no record of a cell");
  for (const record of arm.records) {
    const name = record.cell.name;
    if (record.manifests.length === 0) problems.push(`the record of ${name} has no manifest`);
    for (const manifest of record.manifests) {
      if (manifest.kernel !== expected.kernel) problems.push(`the record of ${name} operated on the kernel ${manifest.kernel}, not ${expected.kernel}`);
      if (manifest.substrate?.layer !== "E4") problems.push(`the record of ${name} is of the layer ${String(manifest.substrate?.layer)}, not E4`);
    }
    for (const run of record.runs) {
      if (run.steal === undefined) problems.push(`the run ${run.environment}.${run.index} of ${name} has no steal`);
      else if (!(run.steal <= expected.stealMax)) problems.push(`the steal of the run ${run.environment}.${run.index} of ${name} is ${run.steal}, not ${expected.stealMax} or less`);
    }
  }
  return problems;
};

const faultProblems = (arm: VmArm, expected: VmFaultCase): string[] => {
  const record = arm.records.find((each) => each.cell.name === expected.cell);
  if (record === undefined) return [`the arm has no record of the cell ${expected.cell}`];
  const problems: string[] = [];
  if (record.cell.fault !== expected.fault) problems.push(`the cell ${expected.cell} applies ${record.cell.fault}, not ${expected.fault}`);
  const counted = record.runs.map((run) => ({ run, read: measure(record.cell, run) })).filter(({ read }) => read.void === null);
  if (counted.length < expected.runsMin) problems.push(`the cell ${expected.cell} has ${counted.length} runs that are not void, not ${expected.runsMin} or more`);
  const times: number[] = [];
  for (const { run, read } of counted) {
    const id = `the run ${run.environment}.${run.index}`;
    const { outcome } = read;
    const matches = outcome.kind === expected.outcome && (outcome.kind !== "error" || outcome.errno === expected.errno);
    if (!matches) problems.push(`${id} ended with ${wordsOf(outcome)}, not ${expected.outcome === "error" ? `the error ${String(expected.errno)}` : expected.outcome}`);
    if (read.elapsed === null || read.elapsed === undefined) {
      problems.push(`${id} has no measured time`);
      continue;
    }
    const seconds = valueIn(read.elapsed, "s");
    times.push(seconds);
    if (expected.each !== undefined && !inRange(seconds, expected.each)) problems.push(`${id} took ${seconds} s, not ${range(expected.each)}`);
  }
  if (expected.median !== undefined && times.length > 0) {
    const middle = median(times);
    if (!inRange(middle, expected.median)) problems.push(`the median of the cell ${expected.cell} is ${middle} s, not ${range(expected.median)}`);
  }
  return problems;
};

const ms = ([low, high]: readonly [number, number]): string => `${low} ms to ${high} ms`;

const faultsOf = (arm: VmArm): VmFaults | string => arm.faults ?? "the arm has no record of the faults of the guest";

const oneLossProblems = (loss: VmLoss, expected: Pick<VmLossCase, "ackedMin" | "lostMs" | "lastAckMaxMs">): string[] => {
  const problems: string[] = [];
  if (loss.acked < expected.ackedMin) problems.push(`has ${loss.acked} acknowledged writes, not ${expected.ackedMin} or more`);
  if (expected.lostMs === "none") {
    if (loss.lost > 0) problems.push(`lost ${loss.lost} of ${loss.acked} acknowledged writes${loss.error === null ? "" : `: ${loss.error}`}`);
  } else if (!inRange(loss.lostMs ?? 0, expected.lostMs)) {
    problems.push(`lost ${loss.lost} writes, the oldest ${loss.lostMs ?? 0} ms before the fault, not ${ms(expected.lostMs)}`);
  }
  if (expected.lastAckMaxMs !== undefined && !(loss.lastAckMs !== null && loss.lastAckMs <= expected.lastAckMaxMs)) {
    problems.push(`acknowledged a write ${String(loss.lastAckMs)} ms after the fault, not ${expected.lastAckMaxMs} ms or less`);
  }
  return problems;
};

const lossProblems = (arm: VmArm, expected: VmLossCase): string[] => {
  const faults = faultsOf(arm);
  if (typeof faults === "string") return [faults];
  const runs = expected.fault === "disk-lose-unsynced" ? faults.powerOffs : faults.fsyncFails;
  const problems = runs.length >= expected.runsMin ? [] : [`the arm has ${runs.length} runs of ${expected.fault}, not ${expected.runsMin} or more`];
  for (const run of runs) {
    const loss = run.losses.find((each) => each.subject === expected.subject);
    const found = loss === undefined ? [`has no writes of ${expected.subject}`] : oneLossProblems(loss, expected);
    problems.push(...found.map((problem) => `the run ${run.index} ${problem}`));
  }
  return problems;
};

const leaseProblems = (arm: VmArm, expected: VmLeaseCase): string[] => {
  const faults = faultsOf(arm);
  if (typeof faults === "string") return [faults];
  const runs = faults.clockSteps.filter((step) => step.stepMs === expected.stepMs);
  const problems = runs.length >= expected.runsMin ? [] : [`the arm has ${runs.length} steps of ${expected.stepMs} ms, not ${expected.runsMin} or more`];
  for (const run of runs) {
    // a lease of etcd holds the same time with no step, thus the step itself is a part of the case
    if (!(Math.abs(run.measuredMs - expected.stepMs) <= STEP_TOLERANCE_MS)) problems.push(`the clock of the run ${run.index} stepped ${run.measuredMs} ms, not ${expected.stepMs} ms`);
    const held = run.leases.find((lease) => lease.system === expected.system)?.heldMs ?? null;
    if (held === null) problems.push(`the contender of the run ${run.index} got no lease of ${expected.system}`);
    else if (!inRange(held, expected.heldMs)) problems.push(`the lease of the run ${run.index} held ${held} ms, not ${ms(expected.heldMs)}`);
  }
  return problems;
};

const fewProblems = (count: number, runsMin: number, what: string): string[] => (count >= runsMin ? [] : [`the arm has ${count} ${what}, not ${runsMin} or more`]);

const groupProblems = (group: VmGroup, expected: VmGroupLossCase | VmGroupStallCase | VmGroupLeaseCase): string[] => {
  switch (expected.kind) {
    case "group-loss":
      return [
        ...fewProblems(group.powerOffs.length, expected.runsMin, "power-offs of a member"),
        ...group.powerOffs.flatMap((run) => {
          const loss = run[expected.side].find((each) => each.subject === expected.subject);
          const found = loss === undefined ? [`has no writes of ${expected.subject}`] : oneLossProblems(loss, expected);
          return found.map((problem) => `the run ${run.index} ${problem}`);
        }),
      ];
    case "group-stall":
      return [
        ...fewProblems(group.powerOffs.length, expected.runsMin, "power-offs of a member"),
        ...group.powerOffs.flatMap((run) => (inRange(run.stallMs, expected.stallMs) ? [] : [`the run ${run.index} had no acknowledgement for ${run.stallMs} ms, not ${ms(expected.stallMs)}`])),
      ];
    case "group-lease": {
      const runs = group.clockSteps.filter((step) => step.stepMs === expected.stepMs);
      return [
        ...fewProblems(runs.length, expected.runsMin, `steps of ${expected.stepMs} ms of a member`),
        ...runs.flatMap((run) => {
          const held = run.leases.find((lease) => lease.system === expected.system)?.heldMs ?? null;
          const [before, after] = run.terms;
          return [
            ...(Math.abs(run.measuredMs - expected.stepMs) <= STEP_TOLERANCE_MS ? [] : [`the clock of the run ${run.index} stepped ${run.measuredMs} ms, not ${expected.stepMs} ms`]),
            ...(held === null ? [`the lease of ${expected.system} of the run ${run.index} did not end`] : inRange(held, expected.heldMs) ? [] : [`the lease of the run ${run.index} held ${held} ms, not ${ms(expected.heldMs)}`]),
            ...(expected.sameTerm === undefined || before === after ? [] : [`the run ${run.index} had an election: the term went from ${before} to ${after}`]),
          ];
        }),
      ];
    }
  }
};

const problemsOf = (arm: VmArm, expected: VmCase): string[] => {
  switch (expected.kind) {
    case "control":
      return controlProblems(arm, expected);
    case "fault":
      return faultProblems(arm, expected);
    case "loss":
      return lossProblems(arm, expected);
    case "lease":
      return leaseProblems(arm, expected);
    case "group-loss":
    case "group-stall":
    case "group-lease":
      return arm.group == null ? ["the arm has no record of the faults of a group"] : groupProblems(arm.group, expected);
  }
};

/**
 * This function gives each difference between the records of an arm `e4` and the result that a case expects. An arm
 * with no boot record, no record of the cell or no counted run gives a problem: a void arm does not pass.
 */
export const vmArmProblems = (arm: VmArm, cases: readonly VmCase[]): string[] =>
  cases.flatMap((each) => problemsOf(arm, each).map((problem) => `${each.name}: ${problem}`));
