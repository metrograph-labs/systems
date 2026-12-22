import { mkdirSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Redis } from "ioredis";
import { VM_LEASE_TTL_MS } from "../src/vm-faults.ts";
import { VM_GROUP_ADDRESS, VM_GROUP_LEASE_SYSTEMS, type VmGroupHold, type VmGroupLease, type VmGroupLeaseSystem, type VmGroupSubject, type VmGroupWatch, type VmMember } from "../src/vm-group.ts";
import { HOST, IMAGES, READY_MS, etcdAcquire, etcdCall, etcdKeys, etcdPut, line, must, offsetMs, pull, readAgain, redisClient, removeBoxes, reply, retry, setClock, start } from "./guest-kit.ts";

/**
 * This program is the side of `src/vm-group.ts` in the two guests of a group. Its first word is the guest that it
 * operates in, `base` or `fault`. It operates as root in the guest only. Node starts it with no build. Each command
 * writes one line of JSON as its last line, and `write` writes one line for each acknowledged write.
 *
 * | Command | Effect |
 * | --- | --- |
 * | `net` | It gives the second NIC its address, after each boot |
 * | `up` | It starts the members of the guest on new files |
 * | `lead` | It moves the lead of etcd to the member in the guest `fault` |
 * | `write` | It writes to each group until its output closes |
 * | `read without` or `read return` | It reads what the members of the guest have, while the guest `fault` is off or after its return |
 * | `hold <key>`, `watch <key> <times>` | They take the leases, and tell when each lease ends |
 * | `step <ms>` | It steps the clock of the guest, and sets it back after the leases |
 */

const FOLDER = "/var/group";
/** A writer waits for this time after each acknowledged write, in ms. */
const WRITE_GAP_MS = 5;
/** A write to etcd has no reply while its group has no leader. After this time, in ms, the writer goes to the next write. */
const WRITE_LIMIT_MS = 500;
const POLL_MS = 50;
/** A lease that did not end in this time has no end in the record. */
const LEASE_LIMIT_MS = 25_000;
/** The clock stays at its step for this time, in ms. The longest lease of the watch ends before it. */
const STEP_HOLD_MS = 12_000;
/** The other guest pulls its images at the same time, thus the members see each other in this time or less, in ms. */
const UP_LIMIT_MS = 120_000;
/** The replica of Redis takes the data of its primary again in this time after the return, in ms. */
const RETURN_LIMIT_MS = 60_000;

/** One member of etcd: its name, its guest and its client port. Its peer port is the port after it. */
const ETCD: readonly { readonly name: string; readonly member: VmMember; readonly port: number }[] = [
  { name: "a", member: "base", port: 2391 },
  { name: "b", member: "base", port: 2393 },
  { name: "c", member: "fault", port: 2391 },
];
const LEADER = ETCD[2]!;

const clientUrl = ({ member, port }: (typeof ETCD)[number]): string => `http://${VM_GROUP_ADDRESS[member]}:${port}`;
const peerUrl = ({ member, port }: (typeof ETCD)[number]): string => `http://${VM_GROUP_ADDRESS[member]}:${port + 1}`;
/** The writers and the holders are in the guest `base`, and they use its first member. */
const NEAR = clientUrl(ETCD[0]!);

/** One pair of Redis: the guest of its primary, and the setting of its log. The replica is in the other guest. */
interface Pair {
  readonly id: string;
  readonly port: number;
  readonly primary: VmMember;
  readonly fsync: "always" | "no";
}

const PAIRS: readonly (Pair & { readonly id: Exclude<VmGroupSubject, "etcd-group"> })[] = [
  { id: "redis-group-always", port: 6391, primary: "fault", fsync: "always" },
  { id: "redis-group-no", port: 6392, primary: "fault", fsync: "no" },
];
const LEASE_PAIR: Pair = { id: "redis-lease", port: 6393, primary: "base", fsync: "no" };
const ALL_PAIRS: readonly Pair[] = [...PAIRS, LEASE_PAIR];

const box = (name: string): string => `group-${name}`;

const redisArgs = ({ port, primary, fsync }: Pair, member: VmMember): readonly string[] => [
  ...["redis-server", "--port", String(port), "--save", "", "--appendonly", "yes", "--appendfsync", fsync, "--protected-mode", "no"],
  // a replica sees a lost primary in 5 s, and a full sync starts with no wait for a second replica
  ...["--repl-ping-replica-period", "1", "--repl-timeout", "5", "--repl-diskless-sync-delay", "0"],
  ...(member === primary ? [] : ["--replicaof", VM_GROUP_ADDRESS[primary], String(port)]),
];

const files = (name: string): string => {
  const folder = `${FOLDER}/${name}`;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  return folder;
};

const net = (member: VmMember): void => {
  must("ip", "link", "set", "eth1", "up");
  must("ip", "address", "replace", `${VM_GROUP_ADDRESS[member]}/24`, "dev", "eth1");
};

/** This function gives the replication facts of one server of Redis. */
const replicationOf = async (client: Redis): Promise<ReadonlyMap<string, string>> =>
  new Map((await client.info("replication")).split("\r\n").flatMap((each) => (each.includes(":") ? [[each.slice(0, each.indexOf(":")), each.slice(each.indexOf(":") + 1)] as const] : [])));

/** This function waits until the replica of a pair follows the present history of its primary. */
const joined = async ({ port, primary }: Pair, limitMs: number): Promise<void> => {
  const replica = await retry(limitMs, () => redisClient(port, VM_GROUP_ADDRESS[primary === "base" ? "fault" : "base"]));
  const leader = await retry(limitMs, () => redisClient(port, VM_GROUP_ADDRESS[primary]));
  await retry(limitMs, async () => {
    const [mine, its] = await Promise.all([replicationOf(replica), replicationOf(leader)]);
    const [link, id] = [mine.get("master_link_status"), mine.get("master_replid")];
    // the replica keeps the ID of the lost history until its new sync ends
    if (link !== "up" || id !== its.get("master_replid")) throw new Error(`the replica of the port ${port} has the link ${String(link)} and the history ${String(id)}`);
  });
  replica.disconnect();
  leader.disconnect();
};

const up = async (member: VmMember): Promise<void> => {
  await pull([IMAGES.etcd, IMAGES.redis]);
  const mine = ETCD.filter((each) => each.member === member);
  removeBoxes([...mine.map(({ name }) => box(name)), ...ALL_PAIRS.map(({ id }) => box(id))]);
  for (const each of mine) {
    const [client, peer] = [clientUrl(each), peerUrl(each)];
    start(
      box(each.name),
      IMAGES.etcd,
      ["-v", `${files(each.name)}:/data`],
      [
        ...["/usr/local/bin/etcd", "--name", each.name, "--data-dir", "/data/member", "--listen-client-urls", client, "--advertise-client-urls", client],
        ...["--listen-peer-urls", peer, "--initial-advertise-peer-urls", peer, "--initial-cluster-token", "group", "--initial-cluster", ETCD.map((one) => `${one.name}=${peerUrl(one)}`).join(",")],
      ],
    );
  }
  for (const pair of ALL_PAIRS) start(box(pair.id), IMAGES.redis, ["-v", `${files(pair.id)}:/data`], redisArgs(pair, member));
  await Promise.all([...mine.map((each) => retry(UP_LIMIT_MS, () => etcdKeys(clientUrl(each), "write:"))), ...ALL_PAIRS.map((pair) => joined(pair, UP_LIMIT_MS))]);
  must("sync");
};

interface Status {
  readonly id: string;
  readonly leader: string;
  readonly term: number;
}

const statusOf = async (base: string): Promise<Status> => {
  const status = (await etcdCall(base, "maintenance/status", {})) as { readonly header: { readonly member_id: string }; readonly leader: string; readonly raftTerm: string };
  return { id: status.header.member_id, leader: status.leader, term: Number(status.raftTerm) };
};

const lead = (): Promise<void> =>
  retry(READY_MS, async () => {
    const members = await Promise.all(ETCD.map(async (each) => ({ base: clientUrl(each), status: await statusOf(clientUrl(each)) })));
    const wanted = members[ETCD.indexOf(LEADER)]!.status.id;
    if (members.every(({ status }) => status.leader === wanted)) return;
    const leader = members.find(({ status }) => status.id === status.leader);
    if (leader !== undefined && leader.status.id !== wanted) await etcdCall(leader.base, "maintenance/transfer-leadership", { targetID: wanted });
    throw new Error("the member of the guest fault does not lead");
  });

const write = async (): Promise<void> => {
  const pairs = await Promise.all(PAIRS.map(async ({ id, port, primary }) => ({ id, client: await redisClient(port, VM_GROUP_ADDRESS[primary]) })));
  line("ready");
  await Promise.all([
    (async () => {
      let refused = false;
      for (let seq = 0; ; seq++) {
        try {
          await etcdPut(NEAR, `write:${seq}`, WRITE_LIMIT_MS);
          line(`ack etcd-group ${seq}`);
        } catch (error) {
          // the group elects a new leader, and the writer goes on with the next write
          if (!refused) line(`etcd-group has no acknowledgement of the write ${seq}: ${error instanceof Error ? error.message : String(error)}`);
          refused = true;
        }
        await sleep(WRITE_GAP_MS);
      }
    })(),
    ...pairs.map(async ({ id, client }) => {
      for (let seq = 0; ; seq++) {
        try {
          await client.set(`write:${seq}`, "1");
        } catch (error) {
          return line(`${id} stopped at the write ${seq}: ${error instanceof Error ? error.message : String(error)}`);
        }
        line(`ack ${id} ${seq}`);
        await sleep(WRITE_GAP_MS);
      }
    }),
  ]);
};

const redisSeqs = async (port: number): Promise<readonly number[]> => {
  const client = await redisClient(port, HOST);
  const keys = await client.keys("write:*");
  client.disconnect();
  return keys.map((key) => Number(key.slice("write:".length)));
};

/** This function reads what the members of this guest have. The read of etcd is linearizable, thus a returned member has each committed write. */
const read = async (member: VmMember, when: string): Promise<unknown> => {
  const near = ETCD.find((each) => each.member === member)!;
  if (member === "base" && when === "return") await Promise.all(PAIRS.map((pair) => joined(pair, RETURN_LIMIT_MS)));
  return Promise.all([
    readAgain({ id: "etcd-group", server: "etcd", box: box(near.name) }, async () => (await etcdKeys(clientUrl(near), "write:")).map(Number)),
    ...PAIRS.map(({ id, port }) => readAgain({ id, server: "redis", box: box(id) }, () => redisSeqs(port))),
  ]);
};

/** This function gives the monotonic clock of the kernel, in ms. Two programs of one guest read one clock. */
const monotonicMs = (): number => Number(process.hrtime.bigint() / 1_000n) / 1_000;

const hold = async (key: string): Promise<VmGroupHold> => {
  const primary = await redisClient(LEASE_PAIR.port, VM_GROUP_ADDRESS.base);
  const { term } = await statusOf(NEAR);
  const acquire = etcdAcquire(NEAR, key, "holder", VM_LEASE_TTL_MS);
  // a step of its clock can tell the replica that its primary is silent, and then the replica joins again
  await joined(LEASE_PAIR, RETURN_LIMIT_MS);
  const redisAt = await retry(READY_MS, async () => {
    await primary.del(key);
    const askedAt = monotonicMs();
    await primary.set(key, "holder", "PX", VM_LEASE_TTL_MS);
    // the replica has the lease when one replica acknowledged the write
    if ((await primary.wait(1, 1_000)) !== 1) throw new Error("the replica did not get the lease of Redis");
    return askedAt;
  });
  const etcdAt = monotonicMs();
  if (!(await acquire())) throw new Error("the holder got no lease of etcd");
  return { askedAt: { "etcd-group": etcdAt, "redis-primary": redisAt, "redis-replica": redisAt }, term };
};

const watch = async (key: string, asked: readonly number[]): Promise<VmGroupWatch> => {
  const primary = await redisClient(LEASE_PAIR.port, VM_GROUP_ADDRESS.base);
  const replica = await redisClient(LEASE_PAIR.port, VM_GROUP_ADDRESS.fault);
  // the lease of the contender outlives the run, thus only the lease of the holder ends in it
  const ended: Readonly<Record<VmGroupLeaseSystem, () => Promise<boolean>>> = {
    "etcd-group": etcdAcquire(NEAR, key, "contender", 600_000),
    "redis-primary": async () => (await primary.set(key, "contender", "PX", 600_000, "NX")) === "OK",
    // a client that reads the replica takes a missing key as a free lease
    "redis-replica": async () => (await replica.get(key)) !== "holder",
  };
  const leases = await Promise.all(
    VM_GROUP_LEASE_SYSTEMS.map(async (system, index): Promise<VmGroupLease> => {
      const askedAt = asked[index]!;
      while (monotonicMs() - askedAt < LEASE_LIMIT_MS) {
        if (await ended[system]()) return { system, heldMs: monotonicMs() - askedAt };
        await sleep(POLL_MS);
      }
      return { system, heldMs: null };
    }),
  );
  return { leases, term: (await statusOf(NEAR)).term };
};

const step = async (stepMs: number): Promise<{ readonly measuredMs: number }> => {
  const before = offsetMs();
  if (stepMs !== 0) setClock(before + performance.now() + stepMs);
  const measuredMs = offsetMs() - before;
  await sleep(STEP_HOLD_MS);
  if (stepMs !== 0) setClock(before + performance.now());
  return { measuredMs };
};

const main = async ([member, command, input = "", more = ""]: readonly string[]): Promise<unknown> => {
  if (member !== "base" && member !== "fault") throw new Error(`no guest ${String(member)}`);
  switch (command) {
    case "net":
      return net(member);
    case "up":
      return up(member);
    case "lead":
      return lead();
    case "write":
      return write();
    case "read":
      return read(member, input);
    case "hold":
      return hold(input);
    case "watch":
      return watch(input, more.split(",").map(Number));
    case "step":
      return step(Number(input));
    default:
      throw new Error(`no command ${String(command)}`);
  }
};

main(process.argv.slice(2)).then(
  (value) => {
    reply(value ?? null);
    process.exit(0);
  },
  (error: unknown) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
