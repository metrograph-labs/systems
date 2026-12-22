import { setTimeout as sleep } from "node:timers/promises";
import type { Command, VmBoot } from "./vm.ts";
import { VM_CLOCK_STEPS, VM_STEP_AFTER_MS, askGuest, lossOf, startWriters, type VmAck, type VmLoss, type VmPresent } from "./vm-faults.ts";

/**
 * This file applies two faults to one member of a replicated group: a power-off and a step of the clock. The members
 * are in two guests of QEMU, thus the fault stops one kernel or steps one clock, and the other members keep theirs.
 * The command `arm` of `vm.ts` uses it after the faults of one guest. The gate of the tier (`vm-tier.ts`) reads its record.
 *
 * - **The guests.** The guest `base` has the majority, and the guest `fault` gets each fault. A link of QEMU joins them.
 * - **The groups.** etcd has two members in `base` and one in `fault`, and the member in `fault` leads. For the
 *   power-off, a primary of Redis is in `fault` and its replica is in `base`, at two settings of `appendfsync`.
 * - **The power-off.** Writers in `base` write to each group, and SIGKILL stops the QEMU of `fault`. The writers go on,
 *   then `base` reads what it has. The guest `fault` boots again on its disk and its servers join their groups. Then the
 *   two guests read their members.
 * - **The step of the clock.** A holder takes a lease of 10 s in etcd and in a primary of Redis in `base`. After 2 s, the
 *   clock of `fault` steps. That clock is the clock of the leader of etcd and of the replica of Redis.
 *
 * The runner starts this file with Node, and Node removes the types. Thus this file imports only the modules of Node.
 * The side of the guests is `vm/group-guest.ts`.
 */

/** The format of the record of the faults of a group. */
export const VM_GROUP_FORMAT: VmGroup["format"] = "harness-vm-group/1";

/** The two guests of a group. */
export type VmMember = "base" | "fault";

/** The address of each guest on the link. */
export const VM_GROUP_ADDRESS: Readonly<Record<VmMember, string>> = { base: "192.168.101.1", fault: "192.168.101.2" };

/** The groups that take writes before a power-off. */
export type VmGroupSubject = "etcd-group" | "redis-group-always" | "redis-group-no";
export const VM_GROUP_SUBJECTS: readonly VmGroupSubject[] = ["etcd-group", "redis-group-always", "redis-group-no"];

/** The leases of a step of the clock. `redis-replica` is the same lease of Redis, as a read of the replica shows it. */
export type VmGroupLeaseSystem = "etcd-group" | "redis-primary" | "redis-replica";
export const VM_GROUP_LEASE_SYSTEMS: readonly VmGroupLeaseSystem[] = ["etcd-group", "redis-primary", "redis-replica"];

/** The counts and the times of one run of the faults of a group. A test makes them small. */
export interface VmGroupPlan {
  readonly powerOffs: number;
  readonly clockRounds: number;
  /** The writers write for this time before the power-off, in ms. It is less than the 30 s of `dirty_expire_centisecs`. */
  readonly writeMs: number;
  /** The writers go on for this time after the power-off, in ms. */
  readonly afterMs: number;
}

export const VM_GROUP_PLAN: VmGroupPlan = { powerOffs: 2, clockRounds: 2, writeMs: 12_000, afterMs: 10_000 };

/** One power-off of the guest `fault`. Each list has one value for each group. */
export interface VmGroupPowerOff {
  readonly index: number;
  /** This number is the time of the boot after the power-off, in ms. */
  readonly bootMs: number;
  /** This number is the longest time with no acknowledgement of etcd, from the last one before the power-off, in ms. */
  readonly stallMs: number;
  /** These losses compare the acknowledged writes with the members in `base` while the guest `fault` is off. */
  readonly without: readonly VmLoss[];
  /** These losses compare the acknowledged writes with the members in `base` after the return of the guest `fault`. */
  readonly base: readonly VmLoss[];
  /** These losses compare the acknowledged writes with the members in the guest `fault` after its return. */
  readonly fault: readonly VmLoss[];
}

/** One lease of one system in one step of the clock of the guest `fault`. */
export interface VmGroupLease {
  readonly system: VmGroupLeaseSystem;
  /** This number is the time from the request of the holder to the end of its lease, in ms, or null with no end. */
  readonly heldMs: number | null;
}

/** One step of the clock of the guest `fault`. The guest `base` measures each lease on its monotonic clock. */
export interface VmGroupClockStep {
  readonly index: number;
  readonly stepMs: number;
  /** This number is the change of the wall clock against the monotonic clock that the guest `fault` measured, in ms. */
  readonly measuredMs: number;
  readonly leases: readonly VmGroupLease[];
  /** These numbers are the raft term of etcd before and after the step. An election gives a new term. */
  readonly terms: readonly [number, number];
}

/** The record of the faults of a group. The arm writes it also after a failure, with the runs that ended. */
export interface VmGroup {
  readonly format: "harness-vm-group/1";
  /** This text is the failure that stopped a fault, or null. */
  readonly error: string | null;
  readonly boots: readonly VmBoot[];
  readonly clockSteps: readonly VmGroupClockStep[];
  readonly powerOffs: readonly VmGroupPowerOff[];
}

/** The two guests, as the faults use them. The command `arm` gives the guests of QEMU, and a test gives its own programs. */
export interface VmGroupHost {
  /** This function gives the argv that operates one command of `vm/group-guest.ts` in a guest. */
  readonly command: (member: VmMember, words: readonly string[]) => Command;
  /** This function boots a guest on its disk. */
  readonly boot: (member: VmMember) => Promise<VmBoot>;
  /** This function stops the QEMU of a guest with SIGKILL, and it returns after the end of the process. */
  readonly cut: (member: VmMember) => Promise<void>;
}

/** The answer of the command `hold`: the time of each request on the monotonic clock of the guest, and the term of etcd. */
export interface VmGroupHold {
  readonly askedAt: Readonly<Record<VmGroupLeaseSystem, number>>;
  readonly term: number;
}

/** The answer of the command `watch`: the end of each lease, and the term of etcd. */
export interface VmGroupWatch {
  readonly leases: readonly VmGroupLease[];
  readonly term: number;
}

/**
 * This function gives the longest time with no acknowledgement in a window, in ms. The window starts at the last
 * acknowledgement before the fault, and it ends at `endAt`. Thus a group that does not go on gives the full window.
 */
export const stallOf = (acks: readonly VmAck[], faultAt: number, endAt: number): number => {
  const before = acks.filter((ack) => ack.at <= faultAt).at(-1);
  const times = [before?.at ?? faultAt, ...acks.filter((ack) => ack.at > faultAt && ack.at < endAt).map((ack) => ack.at), endAt];
  return times.slice(1).reduce((most, at, index) => Math.max(most, at - times[index]!), 0);
};

const powerOff = async (host: VmGroupHost, plan: VmGroupPlan, index: number): Promise<VmGroupPowerOff> => {
  const ask = (member: VmMember, ...words: readonly string[]): Promise<unknown> => askGuest((argv) => host.command(member, argv), ...words);
  // a group is up when its members see each other, thus the two sides start at the same time
  await Promise.all([ask("base", "up"), ask("fault", "up")]);
  await ask("base", "lead");
  const writers = await startWriters((argv) => host.command("base", argv), VM_GROUP_SUBJECTS);
  await sleep(plan.writeMs);
  const cutAt = Date.now();
  await host.cut("fault");
  await sleep(plan.afterMs);
  const endAt = Date.now();
  await writers.end();
  const lossesOf = (reads: unknown): readonly VmLoss[] =>
    VM_GROUP_SUBJECTS.map((id) => lossOf(id, writers.acks.get(id) ?? [], (reads as readonly VmPresent[]).find((each) => each.subject === id), cutAt));
  const without = lossesOf(await ask("base", "read", "without"));
  const boot = await host.boot("fault");
  await ask("fault", "net");
  const fault = lossesOf(await ask("fault", "read", "return"));
  // the replica of Redis takes the data of its primary again, and this read waits for that
  const base = lossesOf(await ask("base", "read", "return"));
  return { index, bootMs: boot.ms, stallMs: stallOf(writers.acks.get("etcd-group") ?? [], cutAt, endAt), without, base, fault };
};

const clockStep = async (host: VmGroupHost, index: number, stepMs: number): Promise<VmGroupClockStep> => {
  const ask = (member: VmMember, ...words: readonly string[]): Promise<unknown> => askGuest((argv) => host.command(member, argv), ...words);
  const key = `step-${index}-${stepMs}`;
  const hold = (await ask("base", "hold", key)) as VmGroupHold;
  const [watch, { measuredMs }] = (await Promise.all([
    // the shell of the guest reads the words, thus the times go as plain numbers
    ask("base", "watch", key, VM_GROUP_LEASE_SYSTEMS.map((system) => hold.askedAt[system]).join(",")),
    sleep(VM_STEP_AFTER_MS).then(() => ask("fault", "step", String(stepMs))),
  ])) as [VmGroupWatch, { readonly measuredMs: number }];
  return { index, stepMs, measuredMs, leases: watch.leases, terms: [hold.term, watch.term] };
};

/** This function boots the two guests and applies each fault of the plan to the guest `fault`. The record keeps each run that ended. */
export const runVmGroup = async (host: VmGroupHost, plan: VmGroupPlan = VM_GROUP_PLAN): Promise<VmGroup> => {
  const boots: VmBoot[] = [];
  const clockSteps: VmGroupClockStep[] = [];
  const powerOffs: VmGroupPowerOff[] = [];
  let error: string | null = null;
  const note = (fault: string, value: unknown): void => void process.stdout.write(`${fault}: ${JSON.stringify(value)}\n`);
  const each = async (fault: string, operate: () => Promise<void>): Promise<boolean> => {
    try {
      await operate();
      return true;
    } catch (thrown) {
      const text = `${fault}: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
      error = error === null ? text : `${error}, ${text}`;
      note(fault, text);
      return false;
    }
  };
  const started = await each("boot of the group", async () => {
    // the guest `base` listens on the link, thus it starts first
    for (const member of ["base", "fault"] as const) {
      boots.push(await host.boot(member));
      await askGuest((argv) => host.command(member, argv), "net");
    }
  });
  if (started) {
    await each("clock step of a member", async () => {
      await Promise.all((["base", "fault"] as const).map((member) => askGuest((argv) => host.command(member, argv), "up")));
      await askGuest((argv) => host.command("base", argv), "lead");
      for (let index = 0; index < plan.clockRounds; index++) {
        for (const stepMs of VM_CLOCK_STEPS) {
          clockSteps.push(await clockStep(host, index, stepMs));
          note("clock step of a member", clockSteps.at(-1));
        }
      }
    });
    await each("power-off of a member", async () => {
      for (let index = 0; index < plan.powerOffs; index++) {
        powerOffs.push(await powerOff(host, plan, index));
        note("power-off of a member", powerOffs.at(-1));
      }
    });
  }
  return { format: VM_GROUP_FORMAT, error, boots, clockSteps, powerOffs };
};
