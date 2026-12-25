import { setTimeout as sleep } from "node:timers/promises";
import type { Command, VmBoot } from "./vm.ts";
import { askGuest, lossOf, startWriters, type VmAck, type VmCommand, type VmLoss, type VmPresent, type VmWriters } from "./vm-faults.ts";
import { stallOf, type VmMember } from "./vm-group.ts";
import type { VmPortFault, VmPortMove } from "./vm-switch.ts";

/**
 * This file tests the parts of a host: its NIC, its block storage and the fate that its members share. The command `arm`
 * of `vm.ts` uses it after the faults of a group. The gate of the tier (`vm-tier.ts`) reads its record.
 *
 * - **The NIC.** One guest has an emulated card with SR-IOV (`igb` of QEMU). The module `net_failover` of Linux joins a
 *   virtual function of that card with a virtio NIC of the same MAC address. The guest removes the virtual function under
 *   traffic, and it makes the function again. A switch joins the NICs (`vm-switch.ts`), and it learns the new port of the
 *   address each time. The card is not real silicon, thus the record tells nothing on its times.
 * - **The failover of a host.** Three servers of the guest `fault` have their files on a volume of the network. SIGKILL
 *   stops the QEMU of `fault`. Then the guest `base` mounts the volume and starts the servers on the same files. The
 *   runner knows of the fault, thus the measured time has no time to detect it.
 * - **The shared fate.** Three members of etcd are in the two guests, and their files are on one store. The first fault
 *   stops the store, and each host stays up. The second fault cuts the power of the guest that has two of the members.
 *
 * The store is one process of `qemu-nbd` on the runner. The two guests have it as their second disk, and each volume has
 * its own part of that disk. The runner starts this file with Node, and Node removes the types. Thus this file imports
 * only the modules of Node. The side of the guests is `vm/host-guest.ts`.
 */

/** The format of the record of the parts of a host. */
export const VM_HOST_FORMAT: VmHost["format"] = "harness-vm-host/1";

/** The guests of these faults: the guest with the card, and the two guests on the store. */
export type VmHostGuest = "nic" | VmMember;

/** The MAC addresses of the NICs of the guest `nic`. The virtual function takes the address of its standby. */
export const VM_NIC_MACS = { failover: "52:54:00:00:03:01", peer: "52:54:00:00:03:02", card: "52:54:00:00:03:03" } as const;

/** One NIC of the guest, as sysfs shows it. A NIC with no device has no driver, and `master` is the device that uses it. */
export interface VmNicFacts {
  readonly name: string;
  readonly address: string;
  readonly driver: string | null;
  readonly master: string | null;
}

/**
 * This function finds the card, the standby and their failover device. The failover device has the driver and the address
 * of its standby, because the kernel gives the two the same parent. Only the standby has a master.
 */
export const vmNicsOf = (nics: readonly VmNicFacts[]): { readonly card: string; readonly standby: string; readonly failover: string } => {
  const card = nics.find((nic) => nic.driver === "igb");
  const standby = nics.find((nic) => nic.driver === "virtio_net" && nic.address === VM_NIC_MACS.failover && nic.master !== null);
  if (card === undefined || standby === undefined) {
    throw new Error(`the guest does not have the card, the standby and their failover device: ${nics.map((nic) => `${nic.name} ${nic.address} ${String(nic.driver)} ${String(nic.master)}`).join("; ")}`);
  }
  return { card: card.name, standby: standby.name, failover: standby.master! };
};

/** The servers whose files are on the volume of the service. Each ID is an ID of `VM_SUBJECTS`. */
export const VM_SERVICE_SUBJECTS = ["redis-always", "redis-no", "etcd-fsync"] as const;
export type VmServiceSubject = (typeof VM_SERVICE_SUBJECTS)[number];

/** The name of the group of etcd whose members share one store. */
export const VM_SHARED_SUBJECT = "etcd-shared";

/** The size of the store in MiB. The file of the store is sparse. */
export const VM_STORE_MIB = 4096;

/** The volumes of the store: the volume of the service, and the volume of the members in each guest. */
export type VmVolume = "service" | "members-base" | "members-fault";

/** The start and the size of each volume in the store, in MiB. */
export const VM_VOLUMES: Readonly<Record<VmVolume, readonly [number, number]>> = { service: [0, 2048], "members-base": [2048, 1024], "members-fault": [3072, 1024] };

/** The counts and the times of one run. A test makes them small. */
export interface VmHostPlan {
  readonly nicRounds: number;
  readonly takeovers: number;
  readonly storeStops: number;
  readonly majorityCuts: number;
  /** The writers write for this time before a power-off of a host, in ms. It is less than the 30 s of `dirty_expire_centisecs`. */
  readonly writeMs: number;
  /** The writers of the group write for this time before a fault, and for this time after its end, in ms. */
  readonly groupMs: number;
  /** The store stops for this time, in ms. The host with the majority is off for this time before its boot. */
  readonly stopMs: number;
}

export const VM_HOST_PLAN: VmHostPlan = { nicRounds: 3, takeovers: 2, storeStops: 2, majorityCuts: 1, writeMs: 12_000, groupMs: 5_000, stopMs: 10_000 };

/** The phases of one round of the NIC: with the function, without the function, and with the new function. */
export type VmNicPhaseName = "primary" | "standby" | "back";
export const VM_NIC_PHASES: readonly VmNicPhaseName[] = ["primary", "standby", "back"];

/** The packets of one phase, after the phase is stable. */
export interface VmNicPhase {
  readonly name: VmNicPhaseName;
  /** This number is the count of the UDP packets that the probe sent. */
  readonly sent: number;
  /** This number is the count of the packets that the virtual function sent, or 0 when the guest has none. */
  readonly primaryTx: number;
  /** This number is the count of the packets that the virtio NIC sent. */
  readonly standbyTx: number;
}

/** One look at the virtual function: it is not the primary device, or it is the primary device with no link or with its link. */
export interface VmLinkLook {
  readonly at: number;
  readonly state: "none" | "down" | "up";
}

/**
 * The link of the new function. The prediction: `net_failover` makes the function its primary device before the function has
 * a link. In that time the standby sends the packets, and the kernel drops each frame that the standby receives.
 */
export interface VmNicLink {
  /** This number is the longest time that the function was the primary device with no link, in ms. */
  readonly noLinkMs: number;
  /** This number is the longest time with no echo after the link was up, in ms. It is null when the last look showed no link. */
  readonly afterMs: number | null;
}

/** This function gives the longest time with no link, and the time when the last link came up. A look holds until the next look. */
export const linkTimes = (looks: readonly VmLinkLook[]): { readonly noLinkMs: number; readonly upAt: number | null } => {
  let [noLinkMs, since, upAt]: [number, number | null, number | null] = [0, null, null];
  for (const [index, { at, state }] of looks.entries()) {
    if (since !== null) noLinkMs = Math.max(noLinkMs, at - since);
    if (state === "down") since ??= at;
    else since = null;
    if (state !== "up") upAt = null;
    else if (looks[index - 1]?.state !== "up") upAt = at;
  }
  return { noLinkMs, upAt };
};

/** This function gives the link of a new function from its looks, and from the echoes of the round until `endAt`. */
export const linkOf = (looks: readonly VmLinkLook[], echoes: readonly VmAck[], endAt: number): VmNicLink => {
  const { noLinkMs, upAt } = linkTimes(looks);
  // the pause before the link is in the gap `back`, thus this one starts at the link
  return { noLinkMs, afterMs: upAt === null ? null : stallOf(echoes.filter((each) => each.at >= upAt), upAt, endAt) };
};

/** One round of the NIC, as the guest gives it. Each gap is the longest time with no echo, in ms. */
export interface VmNicRun {
  readonly index: number;
  readonly phases: readonly VmNicPhase[];
  /** `control` is the first phase, with no fault. `gone` starts at the removal, and `back` starts when the function returns. */
  readonly gapsMs: Readonly<Record<"control" | "gone" | "back", number>>;
  /** The link of the function that returned. A record before the switch does not have it. */
  readonly link?: VmNicLink;
  /** One TCP connection stays open in the full round. It has the count of its lines, the count of their echoes, and its error. */
  readonly stream: { readonly sent: number; readonly echoed: number; readonly error: string | null };
  /** The addresses that changed their port of the switch in the round. A record of the hub before the switch does not have it. */
  readonly moves?: readonly VmPortMove[];
  /** The faults of the switch from the end of the round before. The first round also has those of the start. */
  readonly faults?: readonly VmPortFault[];
}

/** One failover of the service from the guest `fault` to the guest `base`. */
export interface VmTakeover {
  readonly index: number;
  /**
   * This number is the time from the power-off to the first acknowledged write of each server in `base`, in ms. It
   * includes the repair of a log that Redis refused.
   */
  readonly outageMs: number;
  readonly losses: readonly VmLoss[];
}

/** One fault that the members of a group share. */
export interface VmSharedFault {
  readonly index: number;
  /** `store` stops the store of the three members. `majority` cuts the power of the host of two members. */
  readonly kind: "store" | "majority";
  /** This number is the time from the start of the fault to its end, in ms. At the end, the store goes on or the host is up. */
  readonly faultMs: number;
  /** This number is the longest time with no acknowledgement, from the last one before the fault, in ms. */
  readonly stallMs: number;
  /** This number is the count of the acknowledged writes after the end of the fault. */
  readonly ackedAfter: number;
  readonly loss: VmLoss;
}

/** The record of the parts of a host. The arm writes it also after a failure, with the runs that ended. */
export interface VmHost {
  readonly format: "harness-vm-host/1";
  /** This text is the failure that stopped a part, or null. */
  readonly error: string | null;
  readonly nics: readonly VmNicRun[];
  readonly takeovers: readonly VmTakeover[];
  readonly shared: readonly VmSharedFault[];
}

/** The guests and the store, as this file uses them. The command `arm` gives those of QEMU, and a test gives its own programs. */
export interface VmHostRig {
  /** This function gives the argv that operates one command of `vm/host-guest.ts` in a guest. */
  readonly command: (guest: VmHostGuest, words: readonly string[]) => Command;
  readonly boot: (guest: VmHostGuest) => Promise<VmBoot>;
  /** This function stops the QEMU of a guest with SIGKILL, and it returns after the end of the process. */
  readonly cut: (guest: VmHostGuest) => Promise<void>;
  /** This function gives each move of an address that the switch learned, the oldest first. */
  readonly moves: () => readonly VmPortMove[];
  /** This function gives each fault of a port of the switch, the oldest first. */
  readonly faults: () => readonly VmPortFault[];
  /** This function starts the store on new files. */
  readonly openStore: () => Promise<void>;
  /** This function stops the process of the store with SIGSTOP, or lets it go on with SIGCONT. */
  readonly holdStore: (held: boolean) => void;
}

const ask = (rig: VmHostRig, guest: VmHostGuest, ...words: readonly string[]): Promise<unknown> => askGuest((argv) => rig.command(guest, argv), ...words);

/**
 * This function does one operation while the writers of one kind operate, and ends them, also after a failure.
 * The function `startWriters` gives only the word `write`, thus this one adds the kind.
 */
const whileWriting = async <T>(rig: VmHostRig, guest: VmHostGuest, kind: "service" | "members", subjects: readonly string[], operate: () => Promise<T>): Promise<readonly [VmWriters["acks"], T]> => {
  const command: VmCommand = (words) => rig.command(guest, [...words, kind]);
  const writers = await startWriters(command, subjects);
  try {
    return [writers.acks, await operate()];
  } finally {
    await writers.end();
  }
};

const nicRun = async (rig: VmHostRig, index: number, faultsBefore: number): Promise<VmNicRun> => {
  const before = rig.moves().length;
  const run = (await ask(rig, "nic", "nic-round")) as Omit<VmNicRun, "index" | "moves" | "faults">;
  return { index, ...run, moves: rig.moves().slice(before), faults: rig.faults().slice(faultsBefore) };
};

const takeover = async (rig: VmHostRig, plan: VmHostPlan, index: number): Promise<VmTakeover> => {
  await ask(rig, "fault", "serve");
  const [written, { cutAt, outageMs, repaired }] = await whileWriting(rig, "fault", "service", VM_SERVICE_SUBJECTS, async () => {
    await sleep(plan.writeMs);
    const at = Date.now();
    await rig.cut("fault");
    // the power of `fault` is off, thus the volume has one writer at each time
    const repaired = (await ask(rig, "base", "take")) as readonly string[];
    return { cutAt: at, outageMs: Date.now() - at, repaired };
  });
  const reads = (await ask(rig, "base", "read-service")) as readonly VmPresent[];
  const losses = VM_SERVICE_SUBJECTS.map((id) => ({ ...lossOf(id, written.get(id) ?? [], reads.find((each) => each.subject === id), cutAt), repaired: repaired.includes(id) }));
  await ask(rig, "base", "release");
  await rig.boot("fault");
  await ask(rig, "fault", "net");
  return { index, outageMs, losses };
};

/** This function stops the store, lets it go on, and gives the time of its return. */
const storeStop = async (rig: VmHostRig, plan: VmHostPlan): Promise<number> => {
  rig.holdStore(true);
  try {
    await sleep(plan.stopMs);
  } finally {
    rig.holdStore(false);
  }
  return Date.now();
};

/** This function cuts the power of the host of two members, boots it again, and gives the time of its return. */
const majorityCut = async (rig: VmHostRig, plan: VmHostPlan): Promise<number> => {
  await rig.cut("fault");
  await sleep(plan.stopMs);
  await rig.boot("fault");
  const goesAt = Date.now();
  await ask(rig, "fault", "net");
  await ask(rig, "fault", "members-again");
  return goesAt;
};

/** This function applies one fault and ends it. The writers are in `base`, which stays up. */
const sharedFault = async (rig: VmHostRig, plan: VmHostPlan, index: number, kind: VmSharedFault["kind"]): Promise<VmSharedFault> => {
  // a group is up when its members see each other, thus the two sides start at the same time
  const token = `${kind}-${index}`;
  await Promise.all([ask(rig, "base", "members", token), ask(rig, "fault", "members", token)]);
  const [written, { faultAt, goesAt, endAt }] = await whileWriting(rig, "base", "members", [VM_SHARED_SUBJECT], async () => {
    await sleep(plan.groupMs);
    const from = Date.now();
    const to = await (kind === "store" ? storeStop(rig, plan) : majorityCut(rig, plan));
    await sleep(plan.groupMs);
    return { faultAt: from, goesAt: to, endAt: Date.now() };
  });
  const acks = written.get(VM_SHARED_SUBJECT) ?? [];
  const reads = (await ask(rig, "base", "read-members")) as readonly VmPresent[];
  const loss = lossOf(VM_SHARED_SUBJECT, acks, reads.find((each) => each.subject === VM_SHARED_SUBJECT), faultAt);
  return { index, kind, faultMs: goesAt - faultAt, stallMs: stallOf(acks, faultAt, endAt), ackedAfter: acks.filter((ack) => ack.at >= goesAt).length, loss };
};

/** This function tests the NIC in its own guest, then the store with two guests. The record keeps each run that ended. */
export const runVmHost = async (rig: VmHostRig, plan: VmHostPlan = VM_HOST_PLAN): Promise<VmHost> => {
  const nics: VmNicRun[] = [];
  const takeovers: VmTakeover[] = [];
  const shared: VmSharedFault[] = [];
  let error: string | null = null;
  const note = (part: string, value: unknown): void => void process.stdout.write(`${part}: ${JSON.stringify(value)}\n`);
  // a part that fails does not hide the others: each one has its own cases in the gate
  const each = async (part: string, operate: () => Promise<void>): Promise<boolean> => {
    try {
      await operate();
      return true;
    } catch (thrown) {
      const text = `${part}: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
      error = error === null ? text : `${error}, ${text}`;
      note(part, text);
      return false;
    }
  };
  await each("failover of the NIC", async () => {
    await rig.boot("nic");
    await ask(rig, "nic", "nic-up");
    for (let index = 0; index < plan.nicRounds; index++) {
      nics.push(await nicRun(rig, index, nics.reduce((sum, run) => sum + (run.faults?.length ?? 0), 0)));
      note("failover of the NIC", nics.at(-1));
    }
  });
  // the two guests on the store need the CPUs and the memory of the guest with the card
  await rig.cut("nic");
  const started = await each("boot of the guests on the store", async () => {
    await rig.openStore();
    // the guest `base` listens on the link, thus it starts first
    for (const guest of ["base", "fault"] as const) {
      await rig.boot(guest);
      await ask(rig, guest, "net");
    }
  });
  if (started) {
    await each("stop of the store", async () => {
      for (let index = 0; index < plan.storeStops; index++) {
        shared.push(await sharedFault(rig, plan, index, "store"));
        note("stop of the store", shared.at(-1));
      }
    });
    await each("power-off of the majority", async () => {
      for (let index = 0; index < plan.majorityCuts; index++) {
        shared.push(await sharedFault(rig, plan, index, "majority"));
        note("power-off of the majority", shared.at(-1));
      }
    });
    await each("failover of the host", async () => {
      for (let index = 0; index < plan.takeovers; index++) {
        takeovers.push(await takeover(rig, plan, index));
        note("failover of the host", takeovers.at(-1));
      }
    });
  }
  return { format: VM_HOST_FORMAT, error, nics, takeovers, shared };
};
