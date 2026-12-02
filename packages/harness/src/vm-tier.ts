import { median } from "@mark1russell7/rigor-statistics";
import { valueIn } from "@mark1russell7/quantity";
import type { Cell, Run } from "./cell.ts";
import type { Manifest } from "./lab.ts";
import { measure, type Outcome } from "./observe.ts";
import type { VmBoot } from "./vm.ts";

/**
 * The gate of the VM tier of layer E4 (`vm.ts`). The workflow `vm.yml` operates one arm `e4`: QEMU boots the pinned
 * kernel, and the cells of T01 operate in the guest. Each cell applies its fault in the lab of the guest.
 *
 * This file reads the records of that arm, and gives each difference from the cases of the self-test as data. A
 * control case examines the boot and the guest. A fault case examines the measure of each run of one cell.
 */

/** The kinds of fault that the cells of the arm apply in the guest. */
export type VmFaultKind = "blackhole" | "stall";

/** The kinds of fault that the gate of the VM tier examines. */
export const VM_TIER_FAULTS: readonly VmFaultKind[] = ["blackhole", "stall"];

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

/** One case of the self-test of the VM tier. */
export type VmCase = VmControlCase | VmFaultCase;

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

/**
 * This function gives each difference between the records of an arm `e4` and the result that a case expects. An arm
 * with no boot record, no record of the cell or no counted run gives a problem: a void arm does not pass.
 */
export const vmArmProblems = (arm: VmArm, cases: readonly VmCase[]): string[] =>
  cases.flatMap((each) => (each.kind === "control" ? controlProblems(arm, each) : faultProblems(arm, each)).map((problem) => `${each.name}: ${problem}`));
