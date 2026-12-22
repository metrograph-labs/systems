import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Command, VmBoot } from "./vm.ts";

/**
 * This file applies three faults that need the kernel of a guest: a power-off, a failed fsync and a step of the clock.
 * The command `arm` of `vm.ts` uses it after the cells. The gate of the tier (`vm-tier.ts`) reads its record.
 *
 * - **A power-off.** Writers in the guest write to ten servers, and each acknowledged write goes to the runner at once.
 *   Then SIGKILL stops QEMU: the page cache of the guest is lost, and its disk keeps only what a flush put there. The
 *   guest boots again on the same disk, and the servers start on their files. A write that the runner has as
 *   acknowledged and that its server does not have is lost. A write whose acknowledgement did not leave the guest does
 *   not count.
 * - **A failed fsync.** The files of the servers are on a device of the device mapper. At the fault, `dm-flakey` fails
 *   each write of that device with an I/O error. Then the servers stop, the device heals and they start again.
 * - **A step of the clock.** A holder takes a lease of 10 s in three systems, and a contender asks for it each 50 ms.
 *   After 2 s, the wall clock of the guest steps. The record has the time that each lease held, on the monotonic clock.
 *
 * The runner starts this file with Node, and Node removes the types. Thus this file imports only the modules of Node.
 * The side of the guest is `vm/faults-guest.ts`: the guest has the modules of the workspace.
 */

/** The format of the record of the faults of an arm. */
export const VM_FAULTS_FORMAT: VmFaults["format"] = "harness-vm-faults/1";

/** The servers of the faults. The file `vm/servers.json` gives the image of each one. */
export type VmServer = "redis" | "postgres" | "etcd" | "mongodb";

/** One server with one durability setting, as the power-off and the failed fsync operate it. */
export interface VmSubject {
  readonly id: string;
  readonly server: VmServer;
  readonly port: number;
  /** These words are the arguments of the server. */
  readonly args: readonly string[];
  /** This value is the option `j` of each write of MongoDB. The durability of that server is a setting of the write. */
  readonly journal?: boolean;
}

const redis = (id: string, port: number, fsync: string): VmSubject => ({
  id,
  server: "redis",
  port,
  args: ["redis-server", "--port", String(port), "--save", "", "--appendonly", "yes", "--appendfsync", fsync],
});

const postgres = (id: string, port: number, settings: readonly string[]): VmSubject => ({
  id,
  server: "postgres",
  port,
  args: ["postgres", "-p", String(port), ...settings.flatMap((setting) => ["-c", setting])],
});

/** One member of etcd is a group of one: its vote is the majority. Its peer port is the port after its client port. */
const etcd = (id: string, port: number, flags: readonly string[]): VmSubject => {
  const [client, peer] = [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port + 1}`];
  return {
    id,
    server: "etcd",
    port,
    args: [
      ...["/usr/local/bin/etcd", "--data-dir", "/data/member", "--listen-client-urls", client, "--advertise-client-urls", client],
      ...["--listen-peer-urls", peer, "--initial-advertise-peer-urls", peer, "--initial-cluster", `default=${peer}`, ...flags],
    ],
  };
};

/** The cache has a limit, because the default is half of the memory of the guest for each server. */
const mongodb = (id: string, port: number, journal: boolean): VmSubject => ({
  id,
  server: "mongodb",
  port,
  args: ["mongod", "--port", String(port), "--bind_ip", "127.0.0.1", "--wiredTigerCacheSizeGB", "0.25"],
  journal,
});

/** The servers and their durability settings. All of them write at the same time, on one file system. */
export const VM_SUBJECTS: readonly VmSubject[] = [
  redis("redis-always", 6391, "always"),
  redis("redis-everysec", 6392, "everysec"),
  redis("redis-no", 6393, "no"),
  postgres("postgres-on", 5441, ["synchronous_commit=on"]),
  postgres("postgres-async", 5442, ["synchronous_commit=off"]),
  postgres("postgres-no-fsync", 5443, ["fsync=off"]),
  etcd("etcd-fsync", 2391, []),
  etcd("etcd-no-fsync", 2393, ["--unsafe-no-fsync"]),
  mongodb("mongodb-journal", 27_041, true),
  mongodb("mongodb-async", 27_042, false),
];

/** The systems that give a lease. Redis and PostgreSQL compare the wall clock, and etcd compares the monotonic clock. */
export type VmLeaseSystem = "redis" | "postgres" | "etcd";

/** The time to live of each lease, in ms. */
export const VM_LEASE_TTL_MS = 10_000;
/** The clock steps this time after the holders have their leases, in ms. */
export const VM_STEP_AFTER_MS = 2_000;
/** The steps of the clock, in ms. The step of 0 ms is the control. */
export const VM_CLOCK_STEPS: readonly number[] = [0, 60_000, -5_000];

/** The counts and the times of one run of the faults. A test makes them small. */
export interface VmFaultPlan {
  readonly powerOffs: number;
  readonly fsyncFails: number;
  readonly clockRounds: number;
  /** The writers write for this time before a power-off, in ms. It is less than the 30 s of `dirty_expire_centisecs`. */
  readonly writeMs: number;
  /** The device fails for this time, in ms. */
  readonly failMs: number;
}

export const VM_FAULT_PLAN: VmFaultPlan = { powerOffs: 3, fsyncFails: 2, clockRounds: 3, writeMs: 12_000, failMs: 5_000 };

/** The writes of one subject in one run: what the runner has as acknowledged, against what the server has after the fault. */
export interface VmLoss {
  readonly subject: string;
  /** This number is the count of the acknowledged writes that the runner has. */
  readonly acked: number;
  /** This number is the time from the first to the last acknowledgement, in ms. */
  readonly ackedMs: number;
  /** This number is the time from the fault to the last acknowledgement, in ms. It is negative when that came before the fault. */
  readonly lastAckMs: number | null;
  /** This number is the count of the acknowledged writes that the server does not have. */
  readonly lost: number;
  /** This number is the time from the acknowledgement of the oldest lost write to the fault, in ms, or null with no lost write. */
  readonly lostMs: number | null;
  /** This value tells if each lost write is newer than each kept write. */
  readonly tail: boolean;
  /** This value tells if the server started only after a repair of its log (`redis-check-aof --fix`). */
  readonly repaired: boolean;
  /** This text tells why the server did not start. Then each acknowledged write is lost. */
  readonly error: string | null;
}

/** One power-off of the guest. */
export interface VmPowerOff {
  readonly index: number;
  /** This number is the time of the boot after the power-off, to the first reply of Docker, in ms. */
  readonly bootMs: number;
  readonly losses: readonly VmLoss[];
}

/** One run with a failed fsync. */
export interface VmFsyncFail {
  readonly index: number;
  readonly losses: readonly VmLoss[];
}

/** One lease of one system in one step of the clock. */
export interface VmLease {
  readonly system: VmLeaseSystem;
  /** This number is the time from the request of the holder to the grant of the contender, in ms, or null with no grant. */
  readonly heldMs: number | null;
}

/** One step of the clock of the guest. Each time is a time of the monotonic clock. */
export interface VmClockStep {
  readonly index: number;
  readonly stepMs: number;
  /** This number is the change of the wall clock against the monotonic clock that the guest measured, in ms. */
  readonly measuredMs: number;
  readonly leases: readonly VmLease[];
}

/** The record of the faults of an arm. The arm writes it also after a failure, with the runs that ended. */
export interface VmFaults {
  readonly format: "harness-vm-faults/1";
  /** This text is the failure that stopped the faults, or null. */
  readonly error: string | null;
  readonly powerOffs: readonly VmPowerOff[];
  readonly fsyncFails: readonly VmFsyncFail[];
  readonly clockSteps: readonly VmClockStep[];
}

/** One acknowledged write: its number, and the time of the runner at its arrival, in ms since the epoch. */
export interface VmAck {
  readonly seq: number;
  readonly at: number;
}

/** What a server has after the fault, as the guest reads it. */
export interface VmPresent {
  readonly subject: string;
  readonly seqs: readonly number[];
  readonly repaired: boolean;
  readonly error: string | null;
}

/** This function reads one line of the writers: the subject and the number of an acknowledged write. */
export const ackOf = (line: string): { readonly subject: string; readonly seq: number } | null => {
  const match = /^ack (\S+) (\d+)$/.exec(line);
  return match === null ? null : { subject: match[1]!, seq: Number(match[2]) };
};

/** This function compares the acknowledged writes of one subject with the writes that its server has after the fault. */
export const lossOf = (subject: string, acks: readonly VmAck[], present: VmPresent | undefined, faultAt: number): VmLoss => {
  const kept = new Set(present?.seqs);
  const lost = acks.filter((ack) => !kept.has(ack.seq));
  const last = acks.at(-1);
  const newestKept = acks.reduce((most, ack) => (kept.has(ack.seq) ? Math.max(most, ack.seq) : most), -1);
  return {
    subject,
    acked: acks.length,
    ackedMs: last === undefined ? 0 : last.at - acks[0]!.at,
    lastAckMs: last === undefined ? null : last.at - faultAt,
    lost: lost.length,
    // an acknowledgement in the pipe at the fault arrives after it, and its age is 0
    lostMs: lost.length === 0 ? null : Math.max(0, faultAt - lost[0]!.at),
    tail: lost.every((ack) => ack.seq > newestKept),
    repaired: present?.repaired ?? false,
    error: present === undefined ? "the guest gave no read of this server" : present.error,
  };
};

/** The guest, as the faults use it. The command `arm` gives the guest of QEMU, and a test gives a program of its own. */
export interface VmFaultHost {
  /** This function gives the argv that operates one command of `vm/faults-guest.ts` in the guest. */
  readonly command: (words: readonly string[]) => Command;
  /** This function boots the guest on its disk. */
  readonly boot: () => Promise<VmBoot>;
  /** This function stops QEMU with SIGKILL, and it returns after the end of the process. */
  readonly cut: () => Promise<void>;
}

/** Each command of the guest must end in this time. The longest one pulls the images of the servers. */
const COMMAND_LIMIT_MS = 300_000;
/** The last acknowledgements can be in the pipe of ssh when the guest stops. The runner reads for this time more. */
const DRAIN_MS = 500;

/** This function gives the argv that operates one command of a program in a guest. */
export type VmCommand = VmFaultHost["command"];

/** This function operates one command in a guest, with no block of the event loop, and gives its last line as JSON. */
export const askGuest = (command: VmCommand, ...words: readonly string[]): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const [file, ...args] = command(words);
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "inherit"], timeout: COMMAND_LIMIT_MS });
    let last = "null";
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line !== "") last = line;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`the command ${words.join(" ")} of the guest gave status ${String(code)}`));
      try {
        resolve(JSON.parse(last));
      } catch {
        reject(new Error(`the command ${words.join(" ")} of the guest gave no JSON: ${last}`));
      }
    });
  });

const ask = (host: VmFaultHost, ...words: readonly string[]): Promise<unknown> => askGuest(host.command, ...words);

/** The writers in a guest, as the runner reads them. */
export interface VmWriters {
  readonly acks: ReadonlyMap<string, readonly VmAck[]>;
  readonly end: () => Promise<void>;
}

/** This function starts the command `write` in a guest, and keeps the arrival time of each acknowledgement of these subjects. */
export const startWriters = async (command: VmCommand, subjects: readonly string[]): Promise<VmWriters> => {
  const [file, ...args] = command(["write"]);
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "inherit"] });
  const acks = new Map<string, VmAck[]>(subjects.map((id) => [id, []]));
  const ended = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });
  const ready = new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const at = Date.now();
      const ack = ackOf(line);
      if (ack !== null) acks.get(ack.subject)?.push({ seq: ack.seq, at });
      else if (line === "ready") resolve(true);
      // a writer that stops tells the reason
      else process.stdout.write(`writers: ${line}\n`);
    });
    void ended.then(() => resolve(false));
  });
  if (!(await ready)) throw new Error("the writers of the guest did not start");
  return {
    acks,
    end: async () => {
      await sleep(DRAIN_MS);
      child.kill("SIGKILL");
      await ended;
    },
  };
};

const SUBJECT_IDS = VM_SUBJECTS.map(({ id }) => id);

const lossesOf = (writers: VmWriters, present: unknown, faultAt: number): readonly VmLoss[] => {
  const reads = present as readonly VmPresent[];
  return VM_SUBJECTS.map(({ id }) => lossOf(id, writers.acks.get(id) ?? [], reads.find((each) => each.subject === id), faultAt));
};

const powerOff = async (host: VmFaultHost, plan: VmFaultPlan, index: number): Promise<VmPowerOff> => {
  await ask(host, "up", "disk");
  const writers = await startWriters(host.command, SUBJECT_IDS);
  await sleep(plan.writeMs);
  const cutAt = Date.now();
  await host.cut();
  await writers.end();
  const boot = await host.boot();
  return { index, bootMs: boot.ms, losses: lossesOf(writers, await ask(host, "read"), cutAt) };
};

const fsyncFail = async (host: VmFaultHost, plan: VmFaultPlan, index: number): Promise<VmFsyncFail> => {
  await ask(host, "device");
  await ask(host, "up", "device");
  const writers = await startWriters(host.command, SUBJECT_IDS);
  await sleep(plan.failMs);
  // the switch of the device drains its queue first, thus an acknowledgement before its reply is before the fault
  await ask(host, "fail");
  const failedAt = Date.now();
  await sleep(plan.failMs);
  await writers.end();
  await ask(host, "heal");
  return { index, losses: lossesOf(writers, await ask(host, "read"), failedAt) };
};

/** This function applies each fault of the plan in the guest, one after the other. The record keeps each run that ended. */
export const runVmFaults = async (host: VmFaultHost, plan: VmFaultPlan = VM_FAULT_PLAN): Promise<VmFaults> => {
  const powerOffs: VmPowerOff[] = [];
  const fsyncFails: VmFsyncFail[] = [];
  const clockSteps: VmClockStep[] = [];
  let error: string | null = null;
  const note = (fault: string, value: unknown): void => void process.stdout.write(`${fault}: ${JSON.stringify(value)}\n`);
  // a fault that fails does not hide the two others: each one has its own cases in the gate
  const each = async (fault: string, operate: () => Promise<void>): Promise<void> => {
    try {
      await operate();
    } catch (thrown) {
      const text = `${fault}: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
      error = error === null ? text : `${error}, ${text}`;
      note(fault, text);
    }
  };
  await each("clock step", async () => {
    await ask(host, "leases");
    for (let index = 0; index < plan.clockRounds; index++) {
      for (const stepMs of VM_CLOCK_STEPS) {
        const step = (await ask(host, "step", String(stepMs))) as Omit<VmClockStep, "index">;
        clockSteps.push({ index, ...step });
        note("clock step", clockSteps.at(-1));
      }
    }
  });
  await each("failed fsync", async () => {
    for (let index = 0; index < plan.fsyncFails; index++) {
      fsyncFails.push(await fsyncFail(host, plan, index));
      note("failed fsync", fsyncFails.at(-1));
    }
  });
  await each("power-off", async () => {
    for (let index = 0; index < plan.powerOffs; index++) {
      powerOffs.push(await powerOff(host, plan, index));
      note("power-off", powerOffs.at(-1));
    }
  });
  return { format: VM_FAULTS_FORMAT, error, powerOffs, fsyncFails, clockSteps };
};
