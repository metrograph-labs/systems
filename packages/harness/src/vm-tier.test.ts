import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { valueIn } from "@mark1russell7/quantity";
import type { Cell, KernelRecord, ProbeEvent, Run } from "./cell.ts";
import { measure } from "./observe.ts";
import type { Substrate } from "./substrate.ts";
import { VM_BOOT_FORMAT, bootFileOf, faultsFileOf, groupFileOf, hostFileOf, type VmBoot } from "./vm.ts";
import { VM_CLOCK_STEPS, VM_FAULTS_FORMAT, VM_FAULT_PLAN, VM_LEASE_TTL_MS, VM_STEP_AFTER_MS, VM_SUBJECTS, type VmFaults, type VmLeaseSystem, type VmLoss } from "./vm-faults.ts";
import { VM_GROUP_FORMAT, VM_GROUP_LEASE_SYSTEMS, VM_GROUP_PLAN, VM_GROUP_SUBJECTS, type VmGroup, type VmGroupLeaseSystem, type VmGroupSubject } from "./vm-group.ts";
import { VM_HOST_FORMAT, VM_HOST_PLAN, VM_NIC_MACS, VM_NIC_PHASES, VM_SERVICE_SUBJECTS, VM_SHARED_SUBJECT, type VmHost, type VmServiceSubject } from "./vm-host.ts";
import type { VmPortMove } from "./vm-switch.ts";
import { CELL_RECORD_FORMAT, VM_GUEST_FAULTS, VM_HOST_FAULTS, VM_TIER_FAULTS, vmArmProblems, type VmArm, type VmCase, type VmCellRecord, type VmGroupLeaseCase, type VmGroupLossCase, type VmHostCase, type VmLeaseCase, type VmLossCase } from "./vm-tier.ts";

/**
 * The gate of the VM tier, opt-in: `HARNESS_VM=1`. It needs KVM and QEMU, thus only the workflow `vm.yml` starts it,
 * after its arm `e4`. `HARNESS_VM_RECORDS` names the folder of the records of the arms, and `HARNESS_VM_ARM` names the arm.
 */
const RUN = process.env["HARNESS_VM"] === "1";
const RECORDS = process.env["HARNESS_VM_RECORDS"] ?? "";
const ARM = process.env["HARNESS_VM_ARM"] || "1-e4";

/** The pinned kernel of the guest: one file pins it for the workflows and for this gate. */
const PINNED = (JSON.parse(readFileSync(fileURLToPath(new URL("../vm/linux.json", import.meta.url)), "utf8")) as { readonly version: string }).version;

const IDLE_BLACKHOLE = "T01 client idle, blackhole";
const INFLIGHT_BLACKHOLE = "T01 client in flight, blackhole, tcp_retries2 = 3";
const STALL = "T01 client in flight, a 1 s stall";

/** A power-off, against one server and its durability setting. The writers write for 12 s before it. */
const powerOffCase = (subject: string, says: string, lostMs: VmLossCase["lostMs"]): VmLossCase => ({
  kind: "loss",
  name: `a power-off: ${says}`,
  fault: "disk-lose-unsynced",
  subject,
  runsMin: VM_FAULT_PLAN.powerOffs,
  ackedMin: 100,
  lostMs,
});

/** A failed fsync, against a server that acknowledges a write only after its fsync. */
const fsyncCase = (subject: string, says: string): VmLossCase => ({
  kind: "loss",
  name: `a failed fsync: ${says}`,
  fault: "disk-fsync-error",
  subject,
  runsMin: VM_FAULT_PLAN.fsyncFails,
  ackedMin: 50,
  lostMs: "none",
  // The writers go on for 5 s after the fault. ext4 goes read-only then, and that also stops a server that ignores its fsync.
  // Thus the lost writes tell which server examines its fsync, and this limit tells that the fault is real.
  lastAckMaxMs: 1_000,
});

/** A lease on the wall clock ends at the time to live less the step, but not before the step. A lease of etcd does not see the step. */
const leaseCase = (system: VmLeaseSystem, stepMs: number): VmLeaseCase => {
  const low = system === "etcd" ? VM_LEASE_TTL_MS : Math.max(VM_STEP_AFTER_MS, VM_LEASE_TTL_MS - stepMs);
  return {
    kind: "lease",
    name: `a step of the clock of ${stepMs} ms: the lease of ${system} holds for ${low / 1000} s`,
    system,
    stepMs,
    runsMin: VM_FAULT_PLAN.clockRounds,
    // The contender asks each 50 ms, and etcd looks for the ended leases each 500 ms. The rest of the second is the margin
    // of the runner. The low edge has 100 ms, because the command that sets the clock takes some ms.
    heldMs: [low - 100, low + 1_000],
  };
};

const GUEST_CASES: readonly VmCase[] = [
  powerOffCase("redis-always", "Redis with appendfsync always loses no acknowledged write", "none"),
  powerOffCase("postgres-on", "PostgreSQL with synchronous_commit on loses no acknowledged write", "none"),
  // Redis asks for an fsync each second, and a slow fsync can hold the next write for one second more (aof.c of 7.4).
  powerOffCase("redis-everysec", "Redis with appendfsync everysec loses 2.5 s of writes or less", [0, 2_500]),
  powerOffCase("etcd-fsync", "etcd loses no acknowledged write", "none"),
  powerOffCase("mongodb-journal", "MongoDB with j: true loses no acknowledged write", "none"),
  // The journal flusher of MongoDB writes each 100 ms (commitIntervalMs). The rest is the time of one flush on a busy disk.
  powerOffCase("mongodb-async", "MongoDB with j: false loses 1 s of writes or less", [0, 1_000]),
  // The WAL writer flushes in three times wal_writer_delay or less: 600 ms. The rest is the margin of the runner.
  powerOffCase("postgres-async", "PostgreSQL with synchronous_commit off loses 1.5 s of writes or less", [0, 1_500]),
  // Linux writes a dirty page back after 30 s, and the writers write for 12 s. These cases show that the page cache was lost.
  powerOffCase("redis-no", "Redis with appendfsync no loses 5 s of writes or more", [5_000, 14_000]),
  powerOffCase("postgres-no-fsync", "PostgreSQL with fsync off loses 5 s of writes or more", [5_000, 14_000]),
  powerOffCase("etcd-no-fsync", "etcd with --unsafe-no-fsync loses 5 s of writes or more", [5_000, 14_000]),
  fsyncCase("redis-always", "Redis with appendfsync always acknowledges no write after it, and loses none"),
  fsyncCase("postgres-on", "PostgreSQL with synchronous_commit on acknowledges no write after it, and loses none"),
  fsyncCase("etcd-fsync", "etcd acknowledges no write after it, and loses none"),
  fsyncCase("mongodb-journal", "MongoDB with j: true acknowledges no write after it, and loses none"),
  ...VM_CLOCK_STEPS.flatMap((stepMs) => (["redis", "postgres", "etcd"] as const).map((system) => leaseCase(system, stepMs))),
];

/** A power-off of the guest that has the leader of etcd and each primary of Redis, as one side of the group shows it. */
const groupLossCase = (subject: VmGroupSubject, side: VmGroupLossCase["side"], says: string, lostMs: VmGroupLossCase["lostMs"]): VmGroupLossCase => ({
  kind: "group-loss",
  name: `a power-off of a member: ${says}`,
  subject,
  side,
  runsMin: VM_GROUP_PLAN.powerOffs,
  ackedMin: 100,
  lostMs,
});

/** The replica of Redis tells a lease with its own clock. The other two systems tell it with a clock that did not step. */
const groupLeaseCase = (system: VmGroupLeaseSystem, stepMs: number): VmGroupLeaseCase => {
  const ends = system === "redis-replica" && stepMs > 0 ? VM_STEP_AFTER_MS : VM_LEASE_TTL_MS;
  // The clocks of two guests differ by 1 s or less, because each one starts from a clock with full seconds. The step comes
  // some seconds after its wait of 2 s, because ssh and Node start first. The margin of each other lease is the margin of one guest.
  const heldMs: VmGroupLeaseCase["heldMs"] = system !== "redis-replica" ? [ends - 100, ends + 1_000] : stepMs > 0 ? [ends - 100, ends + 5_000] : [ends - 1_100, ends + 1_000];
  return {
    kind: "group-lease",
    name: `a step of the clock of a member of ${stepMs} ms: the lease of ${system} holds for ${ends / 1_000} s${system === "redis-replica" && stepMs > 0 ? " or some seconds more" : ""}`,
    system,
    stepMs,
    runsMin: VM_GROUP_PLAN.clockRounds,
    heldMs,
    ...(system === "etcd-group" ? { sameTerm: true } : {}),
  };
};

const GROUP_CASES: readonly VmCase[] = [
  groupLossCase("etcd-group", "without", "the two other members of etcd have each acknowledged write", "none"),
  groupLossCase("etcd-group", "base", "etcd has each acknowledged write after the return", "none"),
  groupLossCase("etcd-group", "fault", "the returned member of etcd has each acknowledged write", "none"),
  // A follower starts an election after 1 s to 2 s with no heartbeat, in ticks of 100 ms. The last heartbeat is 100 ms old
  // or less at the power-off. The write in flight ends at its limit of 500 ms. A split vote gives one more election time.
  { kind: "group-stall", name: "a power-off of a member: etcd acknowledges a write again in 0.8 s to 5 s", runsMin: VM_GROUP_PLAN.powerOffs, stallMs: [800, 5_000] },
  // Redis acknowledges a write before its replica has it, thus the replica can miss the last writes at each setting.
  groupLossCase("redis-group-always", "without", "the replica of Redis misses 0.5 s of writes or less", [0, 500]),
  groupLossCase("redis-group-always", "fault", "a primary of Redis with appendfsync always returns with each acknowledged write", "none"),
  groupLossCase("redis-group-always", "base", "its replica gets each acknowledged write back", "none"),
  groupLossCase("redis-group-no", "without", "the replica of a primary with appendfsync no misses 0.5 s of writes or less", [0, 500]),
  groupLossCase("redis-group-no", "fault", "a primary of Redis with appendfsync no returns with 5 s of writes or more lost", [5_000, 14_000]),
  // The replica takes the data of its primary, thus it deletes the writes that only the replica had.
  groupLossCase("redis-group-no", "base", "its replica loses the same writes after the return", [5_000, 14_000]),
  ...VM_CLOCK_STEPS.flatMap((stepMs) => VM_GROUP_LEASE_SYSTEMS.map((system) => groupLeaseCase(system, stepMs))),
];

const NIC_ROUNDS = { runsMin: VM_HOST_PLAN.nicRounds } as const;
const hostLossCase = (subject: VmServiceSubject, says: string, lostMs: VmLossCase["lostMs"]): VmHostCase => ({
  kind: "host-loss",
  name: `a failover of a host: ${says}`,
  subject,
  runsMin: VM_HOST_PLAN.takeovers,
  ackedMin: 100,
  lostMs,
});

/** The parts of a host. No earlier run measured them: each bound comes from the mechanism, and its reason says which. */
const HOST_CASES: readonly VmHostCase[] = [
  { kind: "host-path", name: "a NIC with a virtual function: the function sends the packets", ...NIC_ROUNDS, phase: "primary", by: "primary" },
  { kind: "host-path", name: "a lost virtual function: the standby sends the packets", ...NIC_ROUNDS, phase: "standby", by: "standby" },
  { kind: "host-path", name: "a new virtual function: the function sends the packets again", ...NIC_ROUNDS, phase: "back", by: "primary" },
  // The probe sends each 5 ms. The control tells that the probe itself has no pause that a case can take for a failover.
  { kind: "host-gap", name: "the control of the NIC: no pause of 0.2 s or more", ...NIC_ROUNDS, at: "control", gapMaxMs: 200 },
  // The kernel moves the traffic when the device leaves its list. Each wait of the driver in its removal is some ms.
  { kind: "host-gap", name: "a lost virtual function: a pause of 1 s or less", ...NIC_ROUNDS, at: "gone", gapMaxMs: 1_000 },
  // The prediction: `net_failover` makes the function its primary device before the link of the function is up. The standby
  // then sends, and the kernel drops the replies that it receives. The driver looks for the link each 2 s, on a full second: 3 s or less.
  // Run 51737692008 gave 1.8 s to 2.8 s. Run 51743525684 gave 1.9 s to 2.8 s, each one the time with no link to 0.02 s.
  // The hub before the switch gave each reply to the function too, thus it hid the pause: 0.22 s to 0.28 s in 9 rounds.
  { kind: "host-gap", name: "a new virtual function: a pause of 4 s or less", ...NIC_ROUNDS, at: "back", gapMaxMs: 4_000 },
  { kind: "host-link", name: "a new virtual function: the pause is the time with no link, and 0.5 s or less more", ...NIC_ROUNDS, moreMs: 500, afterMs: 1_000 },
  { kind: "host-stream", name: "a failover of the NIC: one TCP connection stays open and loses no line", ...NIC_ROUNDS },
  // The standby and the function have one address and two ports. With no learned move, each reply goes to the lost function.
  { kind: "host-switch", name: "a failover of the NIC: the switch learns the port of the standby, and then the port of the new function", ...NIC_ROUNDS },
  hostLossCase("redis-always", "Redis with appendfsync always has each acknowledged write on the other host", "none"),
  hostLossCase("etcd-fsync", "etcd has each acknowledged write on the other host", "none"),
  // The store keeps what the host sent to it. The page cache of the lost host is gone, as with a local disk.
  hostLossCase("redis-no", "Redis with appendfsync no loses 5 s of writes or more, also with a store that did not fail", [5_000, 14_000]),
  // The time has the replay of the journal, the start of three containers and the election of etcd. A slow runner gives the rest.
  { kind: "host-outage", name: "a failover of a host: each server acknowledges a write again in 30 s or less", runsMin: VM_HOST_PLAN.takeovers, outageMs: [500, 30_000] },
  // An election of etcd takes 1 s to 2 s, and a split vote gives one more. A member with no store gives no vote.
  { kind: "host-shared", name: "a store that stops: three members on two hosts give no acknowledgement until it goes on", fault: "store", runsMin: VM_HOST_PLAN.storeStops, ackedMin: 100, afterMaxMs: 10_000 },
  // After its boot, the host mounts its volume and starts its two members. Then the group elects a leader.
  { kind: "host-shared", name: "a power-off of the host of the majority: no acknowledgement until its return", fault: "majority", runsMin: VM_HOST_PLAN.majorityCuts, ackedMin: 100, afterMaxMs: 30_000 },
];

/**
 * The self-test as data. The cells of T01 operate in the guest with their own sysctls. Eight runs of `vm.yml` on hosted
 * runners measured the values in each reason. Each bound keeps a margin on the two sides of the measured range.
 */
const SELF_TEST: readonly VmCase[] = [
  {
    kind: "control",
    name: "the control: the pinned kernel, a boot to Docker of 30 s or less, and a steal of 0.01 or less",
    kernel: PINNED,
    // Eight runs booted to Docker in 7 s. The command `arm` stops at 180 s. 30 s is four times the measured boot.
    bootMaxMs: 30_000,
    // Eight runs measured a steal of 0.0009 or less. A steal over 0.01 tells that the host took the CPUs of the guest.
    stealMax: 0.01,
  },
  {
    kind: "fault",
    name: "an idle blackhole: the keepalive gives ETIMEDOUT, with a median of 11.0 s to 12.0 s",
    cell: IDLE_BLACKHOLE,
    fault: "blackhole",
    outcome: "error",
    errno: "ETIMEDOUT",
    // The cell operates 11 runs. Nine counted runs permit two void runs.
    runsMin: 9,
    // The keepalive time is 5 s, then 3 probes at 2 s: 11 s from the last segment. No run detects before 11 s. The timer
    // wheel rounds a timer of 5 s up by as much as 512 ms. The runs measured 11.16 s to 11.65 s.
    median: [11.0, 12.0],
  },
  {
    kind: "fault",
    name: "an in-flight blackhole with tcp_retries2 = 3: ETIMEDOUT in 5.9 s to 6.5 s",
    cell: INFLIGHT_BLACKHOLE,
    fault: "blackhole",
    outcome: "error",
    errno: "ETIMEDOUT",
    runsMin: 9,
    // With tcp_retries2 = 3, the limit is 3 s. The RTO doubles from 201 ms, thus the kernel gives up at the fourth firing
    // after the first retransmission, at 6.03 s. The runs measured 6.14 s to 6.20 s. A run that gave up at the firing
    // before it (2.8 s) or after it (12.5 s) is out of the range.
    each: [5.9, 6.5],
  },
  {
    kind: "fault",
    name: "a stall of 1 s: the reply comes in 1.5 s to 1.9 s",
    cell: STALL,
    fault: "stall",
    outcome: "answered",
    runsMin: 9,
    // The loss probe fires at 0.2 s after the send, then the RTO fires at 0.4 s, 0.8 s and 1.6 s. The stall ends at 1 s,
    // thus the third RTO firing, at 1.6 s, gets the reply. The firing before it (0.8 s) is in the stall, and the firing
    // after it is at 3.2 s. The runs measured 1.625 s to 1.689 s. A stall that did nothing gives a reply in some ms.
    each: [1.5, 1.9],
  },
  ...GUEST_CASES,
  ...GROUP_CASES,
  ...HOST_CASES,
];

const s = (value: number) => ({ value, unit: "s" });
const NETNS = 4026532583;
const LOCAL = "172.21.0.3:59222";
const T = 321_053_839_197_766;
const SENT = T + 300_000_000;

const base = {
  target: { image: "redis:7.4", port: 6379, ready: "Ready to accept connections" },
  sysctls: {},
  runs: 11,
  environments: 2,
} as const;
const CELLS: Readonly<Record<string, Cell>> = {
  [IDLE_BLACKHOLE]: {
    ...base,
    name: IDLE_BLACKHOLE,
    probe: { mode: "idle", keepalive: true },
    fault: "blackhole",
    prediction: { detects: true, timer: "keepalive", errno: "ETIMEDOUT", from: "last-received", low: s(10.999), high: s(11.704) },
  },
  [INFLIGHT_BLACKHOLE]: {
    ...base,
    name: INFLIGHT_BLACKHOLE,
    probe: { mode: "inflight", keepalive: true },
    fault: "blackhole",
    prediction: { detects: true, timer: "retrans_giveup", errno: "ETIMEDOUT", from: "first-retransmission", low: s(3), high: s(6.416) },
  },
  [STALL]: {
    ...base,
    name: STALL,
    probe: { mode: "inflight", keepalive: true },
    fault: "stall",
    stall: s(1),
    prediction: { detects: false, window: s(20), recovers: { firing: 3, low: s(1.604), high: s(1.697), heal: { low: s(0.828), high: s(1.604) } } },
  },
};

/** a kernel record on the socket of the client, as the prober writes it */
const k = (ev: string, mono: number, more: Partial<KernelRecord> = {}): KernelRecord => ({
  ev,
  mono,
  cookie: 2747400,
  netns: NETNS,
  src: LOCAL,
  dst: "172.21.0.2:6379",
  err: 0,
  ...more,
});
const retrans = (mono: number, why: "tlp" | "rto", retransmits: number) =>
  k("retrans", mono, {
    why,
    tcp: { retransmits, pending: why === "tlp" ? 5 : 0, backoff: retransmits, probes_out: 0, rto: { value: 201 * 2 ** retransmits, unit: "jiffy" }, srtt: { value: 116, unit: "us" } },
  });
const client: ProbeEvent[] = [
  { ev: "connected", t: T - 2_000_000, local: LOCAL },
  { ev: "sent", t: T - 1_500_000 },
  { ev: "ready", t: T, reply: "+PONG\r\n" },
];
const reply = [k("rx", T - 1_400_000), k("rx", T - 50_000, { seg: { seq: 1, len: { value: 7, unit: "B" } } })];
const FAULT = { t0: T + 125e6, t1: T + 129e6 };
const runOf = (events: readonly ProbeEvent[], kernel: readonly KernelRecord[], more: Partial<Run> = {}): Run => ({
  environment: 0,
  index: 0,
  events,
  fault: FAULT,
  kernel,
  netns: NETNS,
  targetNetns: NETNS + 1,
  lost: 0,
  steal: 0.0002,
  ...more,
});

/** The runs of each cell as the guest gives them, and the runs of a fault that did nothing. */
const RUNS: Readonly<Record<string, { readonly real: Run; readonly noOp: Run }>> = {
  [IDLE_BLACKHOLE]: {
    // three keepalive probes with no answer, then ETIMEDOUT 11.06 s after the last segment
    real: runOf(
      [...client, { ev: "error", t: T + 11_061_100_000, errno: "ETIMEDOUT" }],
      [
        ...reply,
        k("probe", T + 5_013_000_000, { what: "keepalive" }),
        k("probe", T + 7_029_000_000, { what: "keepalive" }),
        k("probe", T + 9_045_000_000, { what: "keepalive" }),
        k("error", T + 11_061_000_000, { err: 110 }),
      ],
    ),
    // the peer answers each probe, and the connection stays up
    noOp: runOf(client, [...reply, k("probe", T + 5_013_000_000, { what: "keepalive" }), k("rx", T + 5_013_200_000), k("probe", T + 10_026_000_000, { what: "keepalive" }), k("rx", T + 10_026_200_000)]),
  },
  [INFLIGHT_BLACKHOLE]: {
    // the loss probe, four RTO firings, then ETIMEDOUT 6.16 s after the first firing
    real: runOf(
      [...client, { ev: "sent", t: SENT }, { ev: "error", t: SENT + 6_574_500_000, errno: "ETIMEDOUT" }],
      [
        ...reply,
        retrans(SENT + 205_600_000, "tlp", 0),
        retrans(SENT + 414_400_000, "rto", 1),
        retrans(SENT + 816_400_000, "rto", 2),
        retrans(SENT + 1_620_400_000, "rto", 3),
        retrans(SENT + 3_228_400_000, "rto", 4),
        k("error", SENT + 6_574_400_000, { err: 110 }),
      ],
    ),
    // the reply comes at once, and nothing retransmits
    noOp: runOf([...client, { ev: "sent", t: SENT }, { ev: "data", t: SENT + 300_000, n: 7 }], [...reply, k("rx", SENT + 200_000, { seg: { seq: 8, len: { value: 7, unit: "B" } } })]),
  },
  [STALL]: {
    // the third RTO firing after the end of the stall gets the reply, 1.66 s after the send
    real: runOf(
      [...client, { ev: "sent", t: SENT }, { ev: "data", t: SENT + 1_664_500_000, n: 7 }],
      [
        ...reply,
        retrans(SENT + 208_000_000, "tlp", 0),
        retrans(SENT + 416_000_000, "rto", 1),
        retrans(SENT + 832_000_000, "rto", 2),
        retrans(SENT + 1_664_000_000, "rto", 3),
        k("rx", SENT + 1_664_300_000, { seg: { seq: 8, len: { value: 7, unit: "B" } } }),
      ],
      { heal: { t0: SENT + 1_000_000_000, t1: SENT + 1_002_500_000 } },
    ),
    // the reply comes at once: the stall held nothing
    noOp: runOf([...client, { ev: "sent", t: SENT }, { ev: "data", t: SENT + 300_000, n: 7 }], [...reply, k("rx", SENT + 200_000, { seg: { seq: 8, len: { value: 7, unit: "B" } } })], {
      heal: { t0: SENT + 1_000_000_000, t1: SENT + 1_002_500_000 },
    }),
  },
};

const SUBSTRATE = { layer: "E4", cloud: "aws", kernel: PINNED, hz: 1000, vendor: "Amazon EC2", kvm: true, image: "ubuntu24" } as unknown as Substrate;
const cellRecordFixture = (name: string, run: Run, count = 11): VmCellRecord => ({
  format: CELL_RECORD_FORMAT,
  cell: CELLS[name]!,
  manifests: [{ kernel: PINNED, substrate: SUBSTRATE }],
  runs: Array.from({ length: count }, (_, index) => ({ ...run, index })),
});
const BOOT: VmBoot = { format: VM_BOOT_FORMAT, ms: 7_000, kernel: PINNED };

/** The losses of each server as the guest gives them, in ms before the power-off. */
const LOST_MS: Readonly<Record<string, number>> = { "redis-always": 0, "postgres-on": 0, "redis-everysec": 640, "postgres-async": 210, "redis-no": 11_990, "postgres-no-fsync": 11_990, "etcd-fsync": 0, "etcd-no-fsync": 11_990, "mongodb-journal": 0, "mongodb-async": 90 };
const lossFixture = (subject: string, more: Partial<VmLoss> = {}): VmLoss => {
  const lostMs = LOST_MS[subject]!;
  return { subject, acked: 1_200, ackedMs: 11_980, lastAckMs: -4, lost: lostMs / 10, lostMs: lostMs === 0 ? null : lostMs, tail: true, repaired: false, error: null, ...more };
};
const heldFixture = (system: VmLeaseSystem, stepMs: number): number => (system === "etcd" ? 10_320 : Math.max(2_030, 10_020 - stepMs));
const times = <T>(count: number, make: (index: number) => T): readonly T[] => Array.from({ length: count }, (_, index) => make(index));
const FAULTS: VmFaults = {
  format: VM_FAULTS_FORMAT,
  error: null,
  powerOffs: times(VM_FAULT_PLAN.powerOffs, (index) => ({ index, bootMs: 7_000, losses: VM_SUBJECTS.map(({ id }) => lossFixture(id)) })),
  fsyncFails: times(VM_FAULT_PLAN.fsyncFails, (index) => ({ index, losses: VM_SUBJECTS.map(({ id }) => lossFixture(id, { lost: 0, lostMs: null, lastAckMs: -80 })) })),
  clockSteps: times(VM_FAULT_PLAN.clockRounds, (index) => index).flatMap((index) =>
    VM_CLOCK_STEPS.map((stepMs) => ({ index, stepMs, measuredMs: stepMs - 0.4, leases: (["redis", "postgres", "etcd"] as const).map((system) => ({ system, heldMs: heldFixture(system, stepMs) })) })),
  ),
};
/** The faults that did nothing: no server lost a write, each server went on, and the clock did not step. */
const NO_OP_FAULTS: VmFaults = {
  ...FAULTS,
  powerOffs: FAULTS.powerOffs.map((run) => ({ ...run, losses: run.losses.map((loss) => ({ ...loss, lost: 0, lostMs: null })) })),
  fsyncFails: FAULTS.fsyncFails.map((run) => ({ ...run, losses: run.losses.map((loss) => ({ ...loss, lastAckMs: 4_990 })) })),
  clockSteps: FAULTS.clockSteps.map((run) => ({ ...run, measuredMs: 0.1, leases: run.leases.map((lease) => ({ ...lease, heldMs: heldFixture(lease.system, 0) })) })),
};
const groupLosses = (lost: Readonly<Record<VmGroupSubject, number>>): readonly VmLoss[] =>
  VM_GROUP_SUBJECTS.map((subject) => ({ subject, acked: 1_200, ackedMs: 11_980, lastAckMs: -4, lost: Math.ceil(lost[subject] / 10), lostMs: lost[subject] === 0 ? null : lost[subject], tail: true, repaired: false, error: null }));
const groupHeld = (system: VmGroupLeaseSystem, stepMs: number): number => (system === "etcd-group" ? 10_310 : system === "redis-replica" && stepMs > 0 ? 3_140 : 10_030);
const GROUP: VmGroup = {
  format: VM_GROUP_FORMAT,
  error: null,
  boots: [BOOT, BOOT],
  powerOffs: times(VM_GROUP_PLAN.powerOffs, (index) => ({
    index,
    bootMs: 7_000,
    stallMs: 1_830,
    without: groupLosses({ "etcd-group": 0, "redis-group-always": 2, "redis-group-no": 0 }),
    base: groupLosses({ "etcd-group": 0, "redis-group-always": 0, "redis-group-no": 11_990 }),
    fault: groupLosses({ "etcd-group": 0, "redis-group-always": 0, "redis-group-no": 11_990 }),
  })),
  clockSteps: times(VM_GROUP_PLAN.clockRounds, (index) => index).flatMap((index) =>
    VM_CLOCK_STEPS.map((stepMs) => ({ index, stepMs, measuredMs: stepMs - 0.4, terms: [4, 4] as const, leases: VM_GROUP_LEASE_SYSTEMS.map((system) => ({ system, heldMs: groupHeld(system, stepMs) })) })),
  ),
};
/** The faults of a group that did nothing: the leader stayed, no side lost a write, and the clock did not step. */
const NO_OP_GROUP: VmGroup = {
  ...GROUP,
  powerOffs: GROUP.powerOffs.map((run) => {
    const none = groupLosses({ "etcd-group": 0, "redis-group-always": 0, "redis-group-no": 0 });
    return { ...run, stallMs: 24, without: none, base: none, fault: none };
  }),
  clockSteps: GROUP.clockSteps.map((run) => ({ ...run, measuredMs: 0.1, leases: run.leases.map(({ system }) => ({ system, heldMs: groupHeld(system, 0) })) })),
};
const hostLoss = (subject: string, lostMs: number): VmLoss => ({ subject, acked: 1_200, ackedMs: 11_980, lastAckMs: -4, lost: Math.ceil(lostMs / 10), lostMs: lostMs === 0 ? null : lostMs, tail: true, repaired: false, error: null });
const moveOf = (from: string, to: string, at: number, mac: string = VM_NIC_MACS.failover): VmPortMove => ({ mac, from, to, at });
const HOST_RECORD: VmHost = {
  format: VM_HOST_FORMAT,
  error: null,
  nics: times(VM_HOST_PLAN.nicRounds, (index) => ({
    index,
    phases: VM_NIC_PHASES.map((name) => ({ name, sent: 590, primaryTx: name === "standby" ? 0 : 735, standbyTx: name === "standby" ? 736 : 1 })),
    gapsMs: { control: 11, gone: 60, back: 1_826 },
    link: { noLinkMs: 1_790, afterMs: 24 },
    stream: { sent: 640, echoed: 640, error: null },
    moves: [moveOf("card", "standby", 3_004), moveOf("standby", "card", 7_100)],
  })),
  takeovers: times(VM_HOST_PLAN.takeovers, (index) => ({ index, outageMs: 5_200, losses: VM_SERVICE_SUBJECTS.map((subject) => hostLoss(subject, subject === "redis-no" ? 11_990 : 0)) })),
  shared: [
    ...times(VM_HOST_PLAN.storeStops, (index) => ({ index, kind: "store" as const, faultMs: 10_001, stallMs: 11_600, ackedAfter: 300, loss: hostLoss(VM_SHARED_SUBJECT, 0) })),
    ...times(VM_HOST_PLAN.majorityCuts, (index) => ({ index, kind: "majority" as const, faultMs: 18_000, stallMs: 23_400, ackedAfter: 410, loss: hostLoss(VM_SHARED_SUBJECT, 0) })),
  ],
};
/** The faults of a host that did nothing: the function stayed, the host kept its power, and the store went on. */
const NO_OP_HOST: VmHost = {
  ...HOST_RECORD,
  nics: HOST_RECORD.nics.map((run) => ({ ...run, phases: run.phases.map((phase) => ({ ...phase, primaryTx: 735, standbyTx: 1 })), gapsMs: { control: 11, gone: 11, back: 11 }, moves: [] })),
  takeovers: HOST_RECORD.takeovers.map((run) => ({ ...run, outageMs: 40, losses: run.losses.map((loss) => ({ ...loss, lost: 0, lostMs: null })) })),
  shared: HOST_RECORD.shared.map((run) => ({ ...run, stallMs: 30 })),
};
const armOf = (noOp: string | null = null): VmArm => ({
  boot: BOOT,
  faults: FAULTS,
  group: GROUP,
  host: HOST_RECORD,
  records: Object.entries(RUNS).map(([name, runs]) => cellRecordFixture(name, name === noOp ? runs.noOp : runs.real)),
});
const caseOf = (name: string): VmCase => SELF_TEST.find((each) => each.kind === "fault" && each.cell === name)!;
const CONTROL = SELF_TEST[0]!;

describe("the gate of the VM tier", () => {
  it("takes the records of an arm that the guest gives", () => {
    expect(vmArmProblems(armOf(), SELF_TEST)).toEqual([]);
  });

  // A fault that does nothing must fail the gate: each fault case has a result that only a real fault gives.
  it.each([IDLE_BLACKHOLE, INFLIGHT_BLACKHOLE, STALL])("refuses a fault that does nothing for the cell %s", (name) => {
    const problems = vmArmProblems(armOf(name), [caseOf(name)]);
    expect(problems.length).toBeGreaterThan(0);
    expect(vmArmProblems(armOf(name), SELF_TEST.filter((each) => each !== caseOf(name)))).toEqual([]);
  });

  it("refuses a void arm: no boot record, or no record of a cell", () => {
    expect(vmArmProblems({ boot: null, records: [] }, SELF_TEST)).toEqual([
      `${CONTROL.name}: the arm has no boot record: the guest did not boot`,
      ...SELF_TEST.slice(1).map((each) => `${each.name}: the arm has no record of ${each.kind === "fault" ? `the cell ${each.cell}` : each.kind.startsWith("group-") ? "the faults of a group" : each.kind.startsWith("host-") ? "the parts of a host" : "the faults of the guest"}`),
    ]);
  });

  it("refuses a guest of another kernel, a slow boot, a record of the runner and a high steal", () => {
    const arm = armOf();
    const [first, ...rest] = arm.records;
    const runner: VmCellRecord = { ...first!, manifests: [{ kernel: "7.0.0-1014-aws", substrate: { ...SUBSTRATE, layer: "E1" } }] };
    const stolen: VmCellRecord = { ...rest[0]!, runs: rest[0]!.runs.map((run, index) => (index === 3 ? { ...run, steal: 0.02 } : run)) };
    expect(vmArmProblems({ boot: { ...BOOT, ms: 31_000, kernel: "6.18.59" }, records: [runner, stolen, rest[1]!] }, [CONTROL])).toEqual([
      `${CONTROL.name}: the guest booted the kernel 6.18.59, not the pinned kernel ${PINNED}`,
      `${CONTROL.name}: the boot to Docker took 31000 ms, not 30000 ms or less`,
      `${CONTROL.name}: the record of ${IDLE_BLACKHOLE} operated on the kernel 7.0.0-1014-aws, not ${PINNED}`,
      `${CONTROL.name}: the record of ${IDLE_BLACKHOLE} is of the layer E1, not E4`,
      `${CONTROL.name}: the steal of the run 0.3 of ${INFLIGHT_BLACKHOLE} is 0.02, not 0.01 or less`,
    ]);
  });

  it("refuses a cell with too few counted runs, and a time out of its range", () => {
    const few = { ...armOf(), records: [cellRecordFixture(STALL, RUNS[STALL]!.real, 8)] };
    expect(vmArmProblems(few, [caseOf(STALL)])).toEqual([`${caseOf(STALL).name}: the cell ${STALL} has 8 runs that are not void, not 9 or more`]);
    const late = runOf(RUNS[INFLIGHT_BLACKHOLE]!.real.events, [...RUNS[INFLIGHT_BLACKHOLE]!.real.kernel.slice(0, -1), k("error", SENT + 6_964_400_000, { err: 110 })]);
    expect(vmArmProblems({ ...armOf(), records: [cellRecordFixture(INFLIGHT_BLACKHOLE, late)] }, [caseOf(INFLIGHT_BLACKHOLE)])).toContain(
      `${caseOf(INFLIGHT_BLACKHOLE).name}: the run 0.0 took 6.55 s, not 5.9 s to 6.5 s`,
    );
  });

  it("refuses a power-off, a failed fsync and a step of the clock that did nothing", () => {
    const problems = vmArmProblems({ ...armOf(), faults: NO_OP_FAULTS }, GUEST_CASES);
    const failed = GUEST_CASES.filter((each) => problems.some((problem) => problem.startsWith(`${each.name}: `)));
    // a server that promises each write passes a power-off that did nothing: the three servers with no fsync show the power-off
    expect(failed.filter((each) => each.kind === "loss").map((each) => `${each.fault} ${each.subject}`)).toEqual([
      "disk-lose-unsynced redis-no",
      "disk-lose-unsynced postgres-no-fsync",
      "disk-lose-unsynced etcd-no-fsync",
      "disk-fsync-error redis-always",
      "disk-fsync-error postgres-on",
      "disk-fsync-error etcd-fsync",
      "disk-fsync-error mongodb-journal",
    ]);
    // each step that is not the control fails for the three systems, also for etcd
    expect(failed.filter((each) => each.kind === "lease").map((each) => `${each.stepMs} ${each.system}`)).toEqual(
      VM_CLOCK_STEPS.filter((stepMs) => stepMs !== 0).flatMap((stepMs) => ["redis", "postgres", "etcd"].map((system) => `${stepMs} ${system}`)),
    );
  });

  it("refuses one lost write of a server that promises each write, and a server that did not start", () => {
    const [first, ...rest] = FAULTS.powerOffs;
    const armWith = (more: Partial<VmLoss>): VmArm => ({
      ...armOf(),
      faults: { ...FAULTS, powerOffs: [{ ...first!, losses: first!.losses.map((loss) => (loss.subject === "postgres-on" ? { ...loss, ...more } : loss)) }, ...rest] },
    });
    const each = GUEST_CASES.find((one) => one.kind === "loss" && one.subject === "postgres-on")!;
    expect(vmArmProblems(armWith({ lost: 1, lostMs: 3 }), GUEST_CASES)).toEqual([`${each.name}: the run 0 lost 1 of 1200 acknowledged writes`]);
    expect(vmArmProblems(armWith({ lost: 1_200, lostMs: 11_980, error: "no start" }), GUEST_CASES)).toEqual([`${each.name}: the run 0 lost 1200 of 1200 acknowledged writes: no start`]);
    expect(vmArmProblems(armWith({ acked: 0 }), GUEST_CASES)).toEqual([`${each.name}: the run 0 has 0 acknowledged writes, not 100 or more`]);
  });

  it("judges each server that promises each write in the two faults of the disk", () => {
    const promised = ["redis-always", "postgres-on", "etcd-fsync", "mongodb-journal"];
    for (const fault of ["disk-lose-unsynced", "disk-fsync-error"]) {
      const none = GUEST_CASES.filter((each) => each.kind === "loss" && each.fault === fault && each.lostMs === "none");
      expect(none.map((each) => (each.kind === "loss" ? each.subject : "")).sort()).toEqual([...promised].sort());
    }
    // each server has a case of the power-off, thus a new subject with no prediction fails here
    const judged = GUEST_CASES.flatMap((each) => (each.kind === "loss" && each.fault === "disk-lose-unsynced" ? [each.subject] : []));
    expect(judged.sort()).toEqual(VM_SUBJECTS.map(({ id }) => id).sort());
  });

  it("refuses faults with too few runs, and a lease with no second holder", () => {
    const few = { ...armOf(), faults: { ...FAULTS, powerOffs: [], clockSteps: FAULTS.clockSteps.map((run) => ({ ...run, leases: [] })) } };
    const problems = vmArmProblems(few, GUEST_CASES);
    expect(problems).toContain(`${GUEST_CASES[0]!.name}: the arm has 0 runs of disk-lose-unsynced, not 3 or more`);
    expect(problems.filter((problem) => problem.includes("got no lease of etcd"))).toHaveLength(FAULTS.clockSteps.length);
  });

  it("refuses a power-off and a step of the clock of a member that did nothing", () => {
    const problems = vmArmProblems({ ...armOf(), group: NO_OP_GROUP }, GROUP_CASES);
    const failed = GROUP_CASES.filter((each) => problems.some((problem) => problem.startsWith(`${each.name}: `)));
    // the election and the primary with no fsync show the power-off
    expect(failed.filter((each) => each.kind !== "group-lease").map((each) => (each.kind === "group-loss" ? `${each.subject} ${each.side}` : each.kind))).toEqual(["group-stall", "redis-group-no fault", "redis-group-no base"]);
    // a lease that does not see the step fails too, because the step is a part of its case
    expect(failed.flatMap((each) => (each.kind === "group-lease" ? [`${each.stepMs} ${each.system}`] : []))).toEqual(
      VM_CLOCK_STEPS.filter((stepMs) => stepMs !== 0).flatMap((stepMs) => VM_GROUP_LEASE_SYSTEMS.map((system) => `${stepMs} ${system}`)),
    );
  });

  it("refuses an election at a step of the clock, a lease with no end, and a group with no run", () => {
    const { powerOffs, clockSteps } = GROUP;
    const elected = vmArmProblems({ ...armOf(), group: { ...GROUP, clockSteps: clockSteps.map((run, index) => (index === 1 ? { ...run, terms: [4, 5] as const } : run)) } }, GROUP_CASES);
    expect(elected).toEqual([`a step of the clock of a member of 60000 ms: the lease of etcd-group holds for 10 s: the run 0 had an election: the term went from 4 to 5`]);
    const endless = vmArmProblems({ ...armOf(), group: { ...GROUP, clockSteps: clockSteps.map((run) => ({ ...run, leases: [] })) } }, GROUP_CASES);
    expect(endless).toHaveLength(clockSteps.length * VM_GROUP_LEASE_SYSTEMS.length);
    const empty = vmArmProblems({ ...armOf(), group: { ...GROUP, powerOffs: [], clockSteps: [] } }, GROUP_CASES);
    expect(empty).toHaveLength(GROUP_CASES.length);
    // a member that did not come back lost each write
    const gone = powerOffs.map((run) => ({ ...run, fault: [] }));
    expect(vmArmProblems({ ...armOf(), group: { ...GROUP, powerOffs: gone } }, GROUP_CASES).filter((problem) => problem.endsWith("has no writes of etcd-group"))).toHaveLength(powerOffs.length);
  });

  it("refuses the faults of a host that did nothing", () => {
    const problems = vmArmProblems({ ...armOf(), host: NO_OP_HOST }, HOST_CASES);
    const failed = HOST_CASES.filter((each) => problems.some((problem) => problem.startsWith(`${each.name}: `)));
    // each fault has a case that only a real fault passes: the path of the standby, the lost page cache and the two stalls
    expect(failed.map((each) => (each.kind === "host-path" ? each.phase : each.kind === "host-loss" ? each.subject : each.kind === "host-shared" ? each.fault : each.kind))).toEqual(["standby", "host-switch", "redis-no", "host-outage", "store", "majority"]);
  });

  it("refuses each part of a host that did not go on", () => {
    const [nic, ...nics] = HOST_RECORD.nics;
    const [run, ...shared] = HOST_RECORD.shared;
    const [take, ...takeovers] = HOST_RECORD.takeovers;
    const problemsWith = (more: Partial<VmHost>): readonly string[] => vmArmProblems({ ...armOf(), host: { ...HOST_RECORD, ...more } }, HOST_CASES).map((problem) => problem.slice(problem.lastIndexOf(": the ") + 2));
    // the standby did not take the traffic, and the connection ended
    const dead = { ...nic!, phases: nic!.phases.map((phase) => ({ ...phase, standbyTx: 0 })), gapsMs: { ...nic!.gapsMs, gone: 3_000 }, stream: { sent: 640, echoed: 120, error: "ECONNRESET" } };
    expect(problemsWith({ nics: [dead, ...nics] })).toEqual([
      "the standby device sent 0 of 590 packets of the round 0, and the other device sent 0",
      "the round 0 had no echo for 3000 ms, not 1000 ms or less",
      "the connection of the round 0 gave 120 echoes of 640 lines: ECONNRESET",
    ]);
    expect(problemsWith({ nics: [{ ...nic!, phases: [] }, ...nics] })).toHaveLength(3);
    // each packet on the two devices is no failover: the peer gets each one two times
    const twice = { ...nic!, phases: nic!.phases.map((phase) => ({ ...phase, primaryTx: 735, standbyTx: 735 })) };
    expect(problemsWith({ nics: [twice, ...nics] })).toHaveLength(3);
    // a switch that stays on the old port, a move that does not come back, and the address of another NIC on two ports
    expect(problemsWith({ nics: [{ ...nic!, moves: [] }, ...nics] })).toEqual(["the switch of the round 0 learned the ports of no move, not the standby and then the card"]);
    expect(problemsWith({ nics: [{ ...nic!, moves: nic!.moves!.slice(0, 1) }, ...nics] })).toEqual(["the switch of the round 0 learned the ports standby, not the standby and then the card"]);
    expect(problemsWith({ nics: [{ ...nic!, moves: [moveOf("peer", "card", 10, VM_NIC_MACS.peer), ...nic!.moves!] }, ...nics] })).toEqual([`the address ${VM_NIC_MACS.peer} changed its port in the round 0, and its NIC did not`]);
    // a neighbor message of the standby as the last frame of the round is a good round, and the traffic is in `host-path`
    expect(problemsWith({ nics: [{ ...nic!, moves: [...nic!.moves!, moveOf("card", "standby", 9_990)] }, ...nics] })).toEqual([]);
    // a frame that the switch dropped is not a fault of the guest
    expect(problemsWith({ nics: [{ ...nic!, faults: [{ port: "standby", why: "a full queue", frames: 7, at: 4_000 }] }, ...nics] })).toEqual(["the port standby of the switch dropped 7 frames in the round 0: a full queue"]);
    // the round of a function that lost its link keeps its measures
    expect(problemsWith({ nics: [{ ...nic!, link: { noLinkMs: 1_790, afterMs: null } }, ...nics] })).toEqual(["the function of the round 0 had no link at the end"]);
    // A long pause does not hide behind a long time with no link: the limit of the pause holds at 4 s for each cause. And a
    // pause below that limit needs the time with no link as its cause.
    const slow = (back: number, noLinkMs: number) => ({ nics: [{ ...nic!, gapsMs: { ...nic!.gapsMs, back }, link: { noLinkMs, afterMs: 24 } }, ...nics] });
    expect(problemsWith(slow(4_100, 4_050))).toEqual(["the round 0 had no echo for 4100 ms, not 4000 ms or less"]);
    expect(problemsWith(slow(3_600, 1_900))).toEqual(["the round 0 had no echo for 3600 ms, and the function had no link for 1900 ms"]);
    expect(problemsWith(slow(4_100, 1_900))).toHaveLength(2);
    // a pause that the link does not explain, and a pause after the link
    expect(problemsWith({ nics: [{ ...nic!, link: { noLinkMs: 200, afterMs: 24 } }, ...nics] })).toEqual(["the round 0 had no echo for 1826 ms, and the function had no link for 200 ms"]);
    expect(problemsWith({ nics: [{ ...nic!, link: { noLinkMs: 1_790, afterMs: 1_001 } }, ...nics] })).toEqual(["the round 0 had no echo for 1001 ms after the link was up, not 1000 ms or less"]);
    // a record of the hub has no moves and no times of the link, thus it does not pass
    const { moves: _, link: __, ...hub } = nic!;
    expect(problemsWith({ nics: [hub, ...nics] })).toEqual(["the round 0 has no times of the link", "the switch of the round 0 learned the ports of no move, not the standby and then the card"]);
    // a group that goes on while its store stops did not share the store, and a group that stays down did not return
    expect(problemsWith({ shared: [{ ...run!, stallMs: 1_800 }, ...shared] })).toEqual(["the run 0 had no acknowledgement for 1800 ms, not 9901 ms to 20001 ms"]);
    expect(problemsWith({ shared: [{ ...run!, ackedAfter: 0 }, ...shared] })).toEqual(["the run 0 has no acknowledged write after the fault"]);
    expect(problemsWith({ shared: [{ ...run!, loss: hostLoss(VM_SHARED_SUBJECT, 20) }, ...shared] })).toEqual(["the run 0 lost 2 of 1200 acknowledged writes"]);
    expect(problemsWith({ takeovers: [{ ...take!, losses: [] }, ...takeovers] })).toEqual(VM_SERVICE_SUBJECTS.map((subject) => `the run 0 has no writes of ${subject}`).sort((a, b) => Number(a.endsWith("redis-no")) - Number(b.endsWith("redis-no"))));
    expect(problemsWith({ nics: [], takeovers: [], shared: [] })).toHaveLength(HOST_CASES.length);
  });

  // The rig map of rigor names a fault of the VM tier with the words of its dimensions: `blackhole` and `stall` on the
  // layer `L3`, the faults of the guest on the layers `disk` and `clock`, and the faults of a host on `disk` and `process`, in the environment `vm`. The rig `systems.vm` of `docs/rigs.json` thus names each kind of the gate.
  it("the rig systems.vm of docs/rigs.json names each kind of the gate, and the planned rig names none of them", () => {
    const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
    type Rig = { readonly id: string; readonly runs?: readonly string[]; readonly gated: boolean; readonly state: string; readonly cells: readonly Readonly<Record<string, readonly string[]>>[] };
    const rigs = (JSON.parse(text) as { readonly rigs: readonly Rig[] }).rigs;
    const pairsOf = (rig: Rig | undefined): string[] =>
      [...new Set((rig?.cells ?? []).flatMap((cell) => (cell["fault"] ?? []).flatMap((fault) => (cell["layer"] ?? []).map((layer) => `${fault}@${layer}`))))].sort();
    const rig = rigs.find((each) => each.id === "systems.vm");
    expect(rig).toMatchObject({ state: "built", gated: true, runs: ["ci:vm.yml"] });
    expect(pairsOf(rig)).toEqual([...VM_TIER_FAULTS.map((kind) => `${kind}@L3`), ...Object.entries({ ...VM_GUEST_FAULTS, ...VM_HOST_FAULTS }).map(([kind, layer]) => `${kind}@${layer}`)].sort());
    expect([...new Set((rig?.cells ?? []).flatMap((cell) => cell["env"] ?? []))]).toEqual(["vm"]);
    const planned = pairsOf(rigs.find((each) => each.id === "systems.vm-next"));
    for (const pair of pairsOf(rig)) expect(planned).not.toContain(pair);
  });

  // The workflow `vm.yml` selects the cells of the arm with one regular expression. Each fault case needs its cell there.
  it("the cells of vm.yml hold the cell of each fault case", () => {
    const workflow = readFileSync(fileURLToPath(new URL("../../../.github/workflows/vm.yml", import.meta.url)), "utf8");
    const only = /^\s*GATE_ONLY: "(.+)"$/m.exec(workflow)?.[1];
    expect(only).toBeDefined();
    const pattern = new RegExp(only!);
    for (const each of SELF_TEST) if (each.kind === "fault") expect(each.cell).toMatch(pattern);
  });
});

/** This function reads the records of one arm: its boot record and the record of each cell. */
const armAt = (records: string, name: string): VmArm => {
  const file = bootFileOf(records, name);
  const faults = faultsFileOf(records, name);
  const group = groupFileOf(records, name);
  const host = hostFileOf(records, name);
  const folder = join(records, name);
  const cells = existsSync(folder)
    ? readdirSync(folder)
        .filter((each) => each.endsWith(".json"))
        .map((each) => JSON.parse(readFileSync(join(folder, each), "utf8")) as VmCellRecord)
        .filter((record) => record.format === CELL_RECORD_FORMAT)
    : [];
  return {
    boot: existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as VmBoot) : null,
    records: cells,
    faults: existsSync(faults) ? (JSON.parse(readFileSync(faults, "utf8")) as VmFaults) : null,
    group: existsSync(group) ? (JSON.parse(readFileSync(group, "utf8")) as VmGroup) : null,
    host: existsSync(host) ? (JSON.parse(readFileSync(host, "utf8")) as VmHost) : null,
  };
};

describe.skipIf(!RUN)("the gate of the VM tier on the records of the arm (HARNESS_VM=1)", () => {
  const arm: VmArm = RECORDS === "" ? { boot: null, records: [] } : armAt(RECORDS, ARM);

  it("has the folder of the records", () => {
    expect(RECORDS, "HARNESS_VM_RECORDS names no folder").not.toBe("");
  });

  for (const each of SELF_TEST) {
    it(each.name, () => {
      // the log of the job keeps the measured values of each case
      if (each.kind === "control") {
        const steal = Math.max(0, ...arm.records.flatMap((record) => record.runs.map((run) => run.steal ?? Number.NaN)));
        console.log(`${each.name}: kernel ${String(arm.boot?.kernel)}, boot ${String(arm.boot?.ms)} ms, steal at most ${steal}`);
      } else if (each.kind === "loss") {
        const runs = (each.fault === "disk-lose-unsynced" ? arm.faults?.powerOffs : arm.faults?.fsyncFails) ?? [];
        console.log(`${each.name}: ${JSON.stringify(runs.map((run) => run.losses.find((loss) => loss.subject === each.subject)))}`);
      } else if (each.kind === "lease") {
        const runs = (arm.faults?.clockSteps ?? []).filter((run) => run.stepMs === each.stepMs);
        console.log(`${each.name}: ${runs.map((run) => `${String(run.leases.find((lease) => lease.system === each.system)?.heldMs)} ms`).join(", ")}`);
      } else if (each.kind === "group-loss") {
        console.log(`${each.name}: ${JSON.stringify((arm.group?.powerOffs ?? []).map((run) => run[each.side].find((loss) => loss.subject === each.subject)))}`);
      } else if (each.kind === "group-stall") {
        console.log(`${each.name}: ${(arm.group?.powerOffs ?? []).map((run) => `${run.stallMs} ms`).join(", ")}`);
      } else if (each.kind === "group-lease") {
        const runs = (arm.group?.clockSteps ?? []).filter((run) => run.stepMs === each.stepMs);
        console.log(`${each.name}: ${runs.map((run) => `${String(run.leases.find((lease) => lease.system === each.system)?.heldMs)} ms, terms ${run.terms.join(" and ")}`).join(", ")}`);
      } else if (each.kind === "host-loss") {
        console.log(`${each.name}: ${JSON.stringify((arm.host?.takeovers ?? []).map((run) => run.losses.find((loss) => loss.subject === each.subject)))}`);
      } else if (each.kind === "host-outage") {
        console.log(`${each.name}: ${(arm.host?.takeovers ?? []).map((run) => `${run.outageMs} ms`).join(", ")}`);
      } else if (each.kind === "host-shared") {
        console.log(`${each.name}: ${JSON.stringify((arm.host?.shared ?? []).filter((run) => run.kind === each.fault))}`);
      } else if (each.kind === "host-path" || each.kind === "host-gap" || each.kind === "host-link" || each.kind === "host-stream" || each.kind === "host-switch") {
        console.log(`${each.name}: ${JSON.stringify(arm.host?.nics ?? [])}`);
      } else {
        const record = arm.records.find((candidate) => candidate.cell.name === each.cell);
        const times = (record?.runs ?? []).map((run) => measure(record!.cell, run)).map((read) => (read.void !== null ? "void" : read.elapsed === null ? read.outcome.kind : `${valueIn(read.elapsed, "s")}`));
        console.log(`${each.name}: ${times.join(", ") || "no runs"}`);
      }
      expect(vmArmProblems(arm, [each])).toEqual([]);
    });
  }
});
