import { median } from "@mark1russell7/rigor-statistics";
import { valueIn } from "@mark1russell7/quantity";
import type { Cell, Run } from "./cell.ts";
import type { Manifest } from "./lab.ts";
import { measure, type Outcome } from "./observe.ts";
import type { VmFaults, VmLeaseSystem, VmLoss } from "./vm-faults.ts";
import type { VmGroup, VmGroupLeaseSystem, VmGroupSubject } from "./vm-group.ts";
import { VM_NIC_MACS, type VmHost, type VmNicPhaseName, type VmServiceSubject, type VmSharedFault } from "./vm-host.ts";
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
 *
 * At the end, the arm tests the parts of a host (`vm-host.ts`). These are a NIC with a virtual function and a standby, a
 * service on a volume of the network, and a group with one store. The kind of each of these cases starts with `host-`.
 */

/** The kinds of fault that the cells of the arm apply in the guest. */
export type VmFaultKind = "blackhole" | "stall";

/** The kinds of fault that the gate of the VM tier examines. */
export const VM_TIER_FAULTS: readonly VmFaultKind[] = ["blackhole", "stall"];

/** The kinds of fault that the arm applies to the guest itself. Each word is a fault of the rig map, with its layer. */
export type VmGuestFaultKind = "disk-lose-unsynced" | "disk-fsync-error" | "clock-step";

/** The kinds of fault of the guest that the gate examines, each with its layer in the rig map. */
export const VM_GUEST_FAULTS: Readonly<Record<VmGuestFaultKind, "disk" | "clock">> = { "disk-lose-unsynced": "disk", "disk-fsync-error": "disk", "clock-step": "clock" };

/** The kinds of fault that the arm applies to a host or to its store. */
export type VmHostFaultKind = "disk-slow" | "node-loss";

/**
 * The kinds of fault of a host that the gate examines, each with its layer in the rig map. A store that stops is the
 * slowest disk. The map has no word for the loss of a NIC.
 */
export const VM_HOST_FAULTS: Readonly<Record<VmHostFaultKind, "disk" | "process">> = { "disk-slow": "disk", "node-loss": "process" };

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
  /** This value is the record of the parts of a host, or null when the arm has none. */
  readonly host?: VmHost | null;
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

/** A path case: the device that sends the packets in one phase of the failover of the NIC. */
export interface VmHostPathCase {
  readonly kind: "host-path";
  readonly name: string;
  readonly runsMin: number;
  readonly phase: VmNicPhaseName;
  /** This device must send each packet of the phase, but for a share of 0.05. The other device must send that share or less. */
  readonly by: "primary" | "standby";
}

/** A gap case: the longest time with no echo at one change of the NIC, and the one TCP connection of the round. */
export interface VmHostGapCase {
  readonly kind: "host-gap";
  readonly name: string;
  readonly runsMin: number;
  readonly at: "control" | "gone" | "back";
  readonly gapMaxMs: number;
}

/** A link case: the pause of a new function is the time that the function has no link, with no other wait. */
export interface VmHostLinkCase {
  readonly kind: "host-link";
  readonly name: string;
  readonly runsMin: number;
  /** The pause has this time or less more than the time with no link, in ms. */
  readonly moreMs: number;
  /** After the link is up, no pause is longer than this time, in ms. */
  readonly afterMs: number;
}

/** A stream case: one TCP connection stays open in the full round, and it gives an echo of each line. */
export interface VmHostStreamCase {
  readonly kind: "host-stream";
  readonly name: string;
  readonly runsMin: number;
}

/** A switch case: the switch learns the new port of the shared MAC address when the function goes, and again when it returns. */
export interface VmHostSwitchCase {
  readonly kind: "host-switch";
  readonly name: string;
  readonly runsMin: number;
}

/** A host-loss case: the acknowledged writes that a server does not have after its host failed and another host has its volume. */
export interface VmHostLossCase extends Pick<VmLossCase, "name" | "runsMin" | "ackedMin" | "lostMs"> {
  readonly kind: "host-loss";
  readonly subject: VmServiceSubject;
}

/** An outage case: the time from the power-off of a host to the first acknowledged write of each server on the other host. */
export interface VmHostOutageCase {
  readonly kind: "host-outage";
  readonly name: string;
  readonly runsMin: number;
  readonly outageMs: readonly [number, number];
}

/** A shared case: one fault that takes the majority of a group. The group has no acknowledgement until the fault ends. */
export interface VmHostSharedCase {
  readonly kind: "host-shared";
  readonly name: string;
  readonly fault: VmSharedFault["kind"];
  readonly runsMin: number;
  readonly ackedMin: number;
  /** The time with no acknowledgement can be longer than the fault by this time in ms or less. It cannot be shorter. */
  readonly afterMaxMs: number;
}

/** The cases of the parts of a host. */
export type VmHostCase = VmHostPathCase | VmHostGapCase | VmHostLinkCase | VmHostStreamCase | VmHostSwitchCase | VmHostLossCase | VmHostOutageCase | VmHostSharedCase;

/** One case of the self-test of the VM tier. */
export type VmCase = VmControlCase | VmFaultCase | VmLossCase | VmLeaseCase | VmGroupLossCase | VmGroupStallCase | VmGroupLeaseCase | VmHostCase;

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

/** One device sends the packets of a phase, and the other device can send this share of them, for example its neighbor messages. */
const PATH_SHARE = 0.05;
/** The last acknowledgement before a fault and the start of the fault differ by the time of one write and one line of ssh. */
const FAULT_EDGE_MS = 100;

const hostProblems = (host: VmHost, expected: VmHostCase): string[] => {
  switch (expected.kind) {
    case "host-path":
      return [
        ...fewProblems(host.nics.length, expected.runsMin, "rounds of the NIC"),
        ...host.nics.flatMap((run) => {
          const phase = run.phases.find((each) => each.name === expected.phase);
          if (phase === undefined || phase.sent === 0) return [`the round ${run.index} has no packets of the phase ${expected.phase}`];
          const [own, other] = expected.by === "primary" ? [phase.primaryTx, phase.standbyTx] : [phase.standbyTx, phase.primaryTx];
          const good = own >= phase.sent * (1 - PATH_SHARE) && other <= phase.sent * PATH_SHARE;
          return good ? [] : [`the ${expected.by} device sent ${own} of ${phase.sent} packets of the round ${run.index}, and the other device sent ${other}`];
        }),
      ];
    case "host-gap":
      return [
        ...fewProblems(host.nics.length, expected.runsMin, "rounds of the NIC"),
        ...host.nics.flatMap((run) => (run.gapsMs[expected.at] <= expected.gapMaxMs ? [] : [`the round ${run.index} had no echo for ${run.gapsMs[expected.at]} ms, not ${expected.gapMaxMs} ms or less`])),
      ];
    case "host-link":
      return [
        ...fewProblems(host.nics.length, expected.runsMin, "rounds of the NIC"),
        ...host.nics.flatMap(({ index, gapsMs, link }) => {
          if (link === undefined) return [`the round ${index} has no times of the link`];
          const limit = link.noLinkMs + expected.moreMs;
          return [
            ...(gapsMs.back <= limit ? [] : [`the round ${index} had no echo for ${gapsMs.back} ms, and the function had no link for ${link.noLinkMs} ms`]),
            ...(link.afterMs === null ? [`the function of the round ${index} had no link at the end`] : link.afterMs <= expected.afterMs ? [] : [`the round ${index} had no echo for ${link.afterMs} ms after the link was up, not ${expected.afterMs} ms or less`]),
          ];
        }),
      ];
    case "host-stream":
      return [
        ...fewProblems(host.nics.length, expected.runsMin, "rounds of the NIC"),
        ...host.nics.flatMap(({ index, stream }) =>
          stream.error === null && stream.sent > 0 && stream.echoed === stream.sent ? [] : [`the connection of the round ${index} gave ${stream.echoed} echoes of ${stream.sent} lines${stream.error === null ? "" : `: ${stream.error}`}`],
        ),
      ];
    case "host-switch":
      return [
        ...fewProblems(host.nics.length, expected.runsMin, "rounds of the NIC"),
        ...host.nics.flatMap(({ index, moves = [], faults = [] }) => {
          const path = moves.filter((move) => move.mac === VM_NIC_MACS.failover).map((move) => move.to);
          const others = [...new Set(moves.filter((move) => move.mac !== VM_NIC_MACS.failover).map((move) => move.mac))];
          return [
            // A neighbor message of the standby can move the address for one packet, also as the last frame of the round. Thus
            // the count of the moves has no limit, and the last port is not in this case: `host-path` has the port of the traffic.
            ...(path.includes("standby") && path.lastIndexOf("card") > path.indexOf("standby") ? [] : [`the switch of the round ${index} learned the ports ${path.join(", ") || "of no move"}, not the standby and then the card`]),
            ...others.map((mac) => `the address ${mac} changed its port in the round ${index}, and its NIC did not`),
            ...faults.map(({ port, why, frames }) => `the port ${port} of the switch dropped ${frames} frames in the round ${index}: ${why}`),
          ];
        }),
      ];
    case "host-loss":
      return [
        ...fewProblems(host.takeovers.length, expected.runsMin, "failovers of the host"),
        ...host.takeovers.flatMap((run) => {
          const loss = run.losses.find((each) => each.subject === expected.subject);
          const found = loss === undefined ? [`has no writes of ${expected.subject}`] : oneLossProblems(loss, expected);
          return found.map((problem) => `the run ${run.index} ${problem}`);
        }),
      ];
    case "host-outage":
      return [
        ...fewProblems(host.takeovers.length, expected.runsMin, "failovers of the host"),
        ...host.takeovers.flatMap((run) => (inRange(run.outageMs, expected.outageMs) ? [] : [`the outage of the run ${run.index} was ${run.outageMs} ms, not ${ms(expected.outageMs)}`])),
      ];
    case "host-shared": {
      const runs = host.shared.filter((run) => run.kind === expected.fault);
      return [
        ...fewProblems(runs.length, expected.runsMin, `faults of the ${expected.fault}`),
        ...runs.flatMap((run) => {
          const stall = [run.faultMs - FAULT_EDGE_MS, run.faultMs + expected.afterMaxMs] as const;
          return [
            ...(inRange(run.stallMs, stall) ? [] : [`the run ${run.index} had no acknowledgement for ${run.stallMs} ms, not ${ms(stall)}`]),
            ...(run.ackedAfter > 0 ? [] : [`the run ${run.index} has no acknowledged write after the fault`]),
            ...oneLossProblems(run.loss, { ackedMin: expected.ackedMin, lostMs: "none" }).map((problem) => `the run ${run.index} ${problem}`),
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
    case "host-path":
    case "host-gap":
    case "host-link":
    case "host-stream":
    case "host-switch":
    case "host-loss":
    case "host-outage":
    case "host-shared":
      return arm.host == null ? ["the arm has no record of the parts of a host"] : hostProblems(arm.host, expected);
  }
};

/**
 * This function gives each difference between the records of an arm `e4` and the result that a case expects. An arm
 * with no boot record, no record of the cell or no counted run gives a problem: a void arm does not pass.
 */
export const vmArmProblems = (arm: VmArm, cases: readonly VmCase[]): string[] =>
  cases.flatMap((each) => problemsOf(arm, each).map((problem) => `${each.name}: ${problem}`));
