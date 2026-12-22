import { mkdirSync, rmSync, writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { VM_LEASE_TTL_MS, VM_STEP_AFTER_MS, VM_SUBJECTS, type VmClockStep, type VmLease, type VmLeaseSystem, type VmPresent, type VmSubject } from "../src/vm-faults.ts";
import { HOST, IMAGES, READY_MS, etcdAcquire, etcdCall, etcdKeys, etcdPut, mongoClient, must, offsetMs, pgClient, pull, redisClient, removeBoxes, reply, retry, run, setClock, start } from "./guest-kit.ts";

/**
 * This program is the side of `src/vm-faults.ts` in the guest of the VM tier. It operates as root in the guest only:
 * it steps the wall clock, makes a device of the device mapper and starts the servers as containers. Node starts
 * it with no build. Each command writes one line of JSON as its last line, and `write` writes one line for each
 * acknowledged write.
 *
 * | Command | Effect |
 * | --- | --- |
 * | `up disk` or `up device` | It starts each server on new files, on the disk or on the device that can fail |
 * | `write` | It writes to each server until its output closes |
 * | `read` | It starts the servers again on their files, and it reads what each one has |
 * | `device`, `fail`, `heal` | They make the device, fail each of its writes, and heal it |
 * | `leases`, `step <ms>` | They start the three systems of the leases, and operate one step of the clock |
 */

/** The folder of the files on the disk of the guest, and the mount of the device that can fail. */
const FOLDERS: Readonly<Record<string, string>> = { disk: "/var/faults", device: "/mnt/faults" };
const DEVICE = "faults";
const DEVICE_FILE = "/var/faults.img";
/** A writer waits for this time after each acknowledged write, in ms. */
const WRITE_GAP_MS = 5;
/** A contender asks for the lease again after this time, in ms. */
const POLL_MS = 50;
/** A lease that no contender got in this time has no grant. The longest lease of a step is 15 s. */
const LEASE_LIMIT_MS = 25_000;

const LEASE_SYSTEMS: readonly VmLeaseSystem[] = ["redis", "postgres", "etcd"];

const boxOf = (subject: VmSubject): string => `faults-${subject.id}`;
const leaseBoxOf = (system: VmLeaseSystem): string => `lease-${system}`;

/** The writes of one server: a write that returns is acknowledged. */
interface Store {
  readonly write: (seq: number) => Promise<void>;
  readonly seqs: () => Promise<readonly number[]>;
}

const storeOf = async (subject: VmSubject): Promise<Store> => {
  if (subject.server === "redis") {
    const client = await redisClient(subject.port);
    return {
      write: async (seq) => {
        await client.set(`write:${seq}`, "1");
      },
      seqs: async () => (await client.keys("write:*")).map((key) => Number(key.slice("write:".length))),
    };
  }
  if (subject.server === "etcd") {
    const base = `http://${HOST}:${subject.port}`;
    return {
      write: (seq) => etcdPut(base, `write:${seq}`),
      seqs: async () => (await etcdKeys(base, "write:")).map(Number),
    };
  }
  if (subject.server === "mongodb") {
    const client = await mongoClient(subject.port);
    const writes = client.db("faults").collection<{ readonly _id: number }>("writes", { writeConcern: { w: 1, journal: subject.journal === true } });
    return {
      write: async (seq) => {
        await writes.insertOne({ _id: seq });
      },
      seqs: async () => (await writes.find().toArray()).map((each) => each._id),
    };
  }
  const client = await pgClient(subject.port);
  return {
    write: async (seq) => {
      await client.query("INSERT INTO writes (seq) VALUES ($1)", [seq]);
    },
    seqs: async () => (await client.query("SELECT seq FROM writes")).rows.map((row) => Number(row["seq"])),
  };
};

/** The options of the container of a server: the folder of its files, and the settings of its image. */
const optionsOf = (server: VmSubject["server"], files: string): readonly string[] => {
  switch (server) {
    case "redis":
    case "etcd":
      return ["-v", `${files}:/data`];
    case "postgres":
      return ["-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-v", `${files}:/var/lib/postgresql/data`];
    case "mongodb":
      return ["-v", `${files}:/data/db`];
  }
};

/** This function makes the first state of a server that has one, and its first reply shows that the server is up. */
const prepare = async (subject: VmSubject): Promise<void> => {
  switch (subject.server) {
    case "redis":
      return void (await redisClient(subject.port)).disconnect();
    case "etcd":
      return void (await etcdKeys(`http://${HOST}:${subject.port}`, "write:"));
    case "postgres": {
      const client = await pgClient(subject.port);
      await client.query("CREATE TABLE IF NOT EXISTS writes (seq integer PRIMARY KEY)");
      await client.query("CHECKPOINT");
      return client.end();
    }
    case "mongodb": {
      const client = await mongoClient(subject.port);
      const names = await client.db("faults").listCollections({}, { nameOnly: true }).toArray();
      if (names.length === 0) await client.db("faults").createCollection("writes");
      await client.db("admin").command({ fsync: 1 });
      return client.close();
    }
  }
};

/** This function starts each server on new files, and it puts the first state of each one on the disk. */
const up = async (place: string): Promise<void> => {
  const folder = FOLDERS[place];
  if (folder === undefined) throw new Error(`no place ${place}`);
  await pull([...new Set(VM_SUBJECTS.map((subject) => IMAGES[subject.server]))]);
  removeBoxes([...VM_SUBJECTS.map(boxOf), ...LEASE_SYSTEMS.map(leaseBoxOf)]);
  for (const subject of VM_SUBJECTS) {
    const files = `${folder}/${subject.id}`;
    rmSync(files, { recursive: true, force: true });
    mkdirSync(files, { recursive: true });
    start(boxOf(subject), IMAGES[subject.server], optionsOf(subject.server, files), subject.args);
  }
  await Promise.all(VM_SUBJECTS.map((subject) => retry(READY_MS, () => prepare(subject))));
  must("sync");
};

const write = async (): Promise<void> => {
  const stores = await Promise.all(VM_SUBJECTS.map(async (subject) => ({ subject, store: await storeOf(subject) })));
  const line = (text: string): void => {
    try {
      writeSync(1, `${text}\n`);
    } catch {
      // the runner closed the output
      process.exit(0);
    }
  };
  line("ready");
  await Promise.all(
    stores.map(async ({ subject, store }) => {
      for (let seq = 0; ; seq++) {
        try {
          await store.write(seq);
        } catch (error) {
          return line(`${subject.id} stopped at the write ${seq}: ${error instanceof Error ? error.message : String(error)}`);
        }
        line(`ack ${subject.id} ${seq}`);
        await sleep(WRITE_GAP_MS);
      }
    }),
  );
};

/** This function starts one server again on its files, and it reads the writes that the server has. */
const present = async (subject: VmSubject): Promise<VmPresent> => {
  const read = async (): Promise<readonly number[]> => {
    must("docker", "start", boxOf(subject));
    const end = performance.now() + READY_MS;
    for (;;) {
      try {
        return await (await storeOf(subject)).seqs();
      } catch (error) {
        // a server that refuses its files ends at once
        const ended = run("docker", "inspect", "-f", "{{.State.Running}}", boxOf(subject)).text !== "true";
        if (ended || performance.now() >= end) throw error;
        await sleep(200);
      }
    }
  };
  try {
    return { subject: subject.id, seqs: await read(), repaired: false, error: null };
  } catch (error) {
    const reason = `${error instanceof Error ? error.message : String(error)}; ${run("docker", "logs", "--tail", "12", boxOf(subject)).text}`;
    process.stderr.write(`${subject.id} did not start: ${reason}\n`);
    if (subject.server !== "redis") return { subject: subject.id, seqs: [], repaired: false, error: reason };
    // Redis refuses a log with bytes that are not a command, and its own tool cuts them off
    run("docker", "rm", "-f", "faults-repair");
    const files = `${must("docker", "inspect", "-f", "{{range .Mounts}}{{.Source}}{{end}}", boxOf(subject))}:/data`;
    const fix = run("docker", "run", "--rm", "--name", "faults-repair", "-v", files, IMAGES.redis, "sh", "-c", "yes | redis-check-aof --fix /data/appendonlydir/appendonly.aof.manifest");
    process.stderr.write(`${subject.id} repair, status ${fix.status}: ${fix.text.slice(-600)}\n`);
    try {
      return { subject: subject.id, seqs: await read(), repaired: true, error: null };
    } catch (second) {
      return { subject: subject.id, seqs: [], repaired: true, error: `${reason}; after the repair: ${second instanceof Error ? second.message : String(second)}` };
    }
  }
};

const dmsetup = (command: string, ...args: readonly string[]): string => must("dmsetup", command, "--noudevrules", "--noudevsync", DEVICE, ...args);

/**
 * This function gives the block device of the mapper. The kernel makes this node. The name in `/dev/mapper` comes from
 * the library of `dmsetup` or from udev, and the guest has no such name.
 */
const nodeOf = (): string => `/dev/dm-${must("dmsetup", "info", "--columns", "--noheadings", "--options", "minor", DEVICE)}`;

/** This function gives the device a new table. The suspend writes the dirty pages of the file system first. */
const tableOf = (target: string): void => {
  const loop = must("losetup", "--noheadings", "--output", "NAME", "--associated", DEVICE_FILE);
  const sectors = must("blockdev", "--getsz", loop);
  // an up interval of 0 s and a down interval of 1 s: each write fails at each time
  dmsetup("load", "--table", target === "flakey" ? `0 ${sectors} flakey ${loop} 0 0 1 1 error_writes` : `0 ${sectors} linear ${loop} 0`);
  dmsetup("suspend");
  dmsetup("resume");
};

const device = (): void => {
  const mount = FOLDERS["device"]!;
  removeBoxes(VM_SUBJECTS.map(boxOf));
  run("umount", mount);
  run("dmsetup", "remove", "--noudevrules", "--noudevsync", DEVICE);
  const old = run("losetup", "--noheadings", "--output", "NAME", "--associated", DEVICE_FILE).text;
  if (old !== "") run("losetup", "--detach", old);
  rmSync(DEVICE_FILE, { force: true });
  // the file is sparse: the journals of MongoDB and etcd take the most of it
  must("truncate", "--size", "6G", DEVICE_FILE);
  const loop = must("losetup", "--find", "--show", DEVICE_FILE);
  dmsetup("create", "--table", `0 ${must("blockdev", "--getsz", loop)} linear ${loop} 0`);
  must("mkfs.ext4", "-q", "-F", nodeOf());
  mkdirSync(mount, { recursive: true });
  must("mount", nodeOf(), mount);
};

/** This function stops the servers, drops their page cache with the mount, and mounts the healed device again. */
const heal = async (): Promise<void> => {
  const mount = FOLDERS["device"]!;
  for (const subject of VM_SUBJECTS) run("docker", "kill", boxOf(subject));
  await retry(20_000, () => must("umount", mount));
  tableOf("linear");
  must("mount", nodeOf(), mount);
};

const LEASE_PORTS: Readonly<Record<VmLeaseSystem, number>> = { redis: 6399, postgres: 5449, etcd: 2379 };

/** This function gives one client of one system. Its result tells if the client got the lease of the key. */
type Acquire = () => Promise<boolean>;

const ETCD = `http://${HOST}:${LEASE_PORTS.etcd}`;

const clientOf = async (system: VmLeaseSystem, key: string, who: string, ttlMs: number): Promise<Acquire> => {
  if (system === "redis") {
    const client = await redisClient(LEASE_PORTS.redis);
    return async () => (await client.set(key, who, "PX", ttlMs, "NX")) === "OK";
  }
  if (system === "postgres") {
    const client = await pgClient(LEASE_PORTS.postgres);
    return async () =>
      (
        await client.query(
          `INSERT INTO leases AS l (name, holder, until) VALUES ($1, $2, clock_timestamp() + $3 * interval '1 ms')
           ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, until = excluded.until WHERE l.until < clock_timestamp()`,
          [key, who, ttlMs],
        )
      ).rowCount === 1;
  }
  return etcdAcquire(ETCD, key, who, ttlMs);
};

const leases = async (): Promise<void> => {
  await pull(LEASE_SYSTEMS.map((system) => IMAGES[system]));
  removeBoxes(LEASE_SYSTEMS.map(leaseBoxOf));
  start(leaseBoxOf("redis"), IMAGES.redis, [], ["redis-server", "--port", String(LEASE_PORTS.redis), "--save", ""]);
  start(leaseBoxOf("postgres"), IMAGES.postgres, ["-e", "POSTGRES_HOST_AUTH_METHOD=trust"], ["postgres", "-p", String(LEASE_PORTS.postgres)]);
  start(leaseBoxOf("etcd"), IMAGES.etcd, [], ["/usr/local/bin/etcd", "--listen-client-urls", ETCD, "--advertise-client-urls", ETCD]);
  await Promise.all([
    retry(READY_MS, async () => (await redisClient(LEASE_PORTS.redis)).disconnect()),
    retry(READY_MS, async () => {
      const client = await pgClient(LEASE_PORTS.postgres);
      await client.query("CREATE TABLE IF NOT EXISTS leases (name text PRIMARY KEY, holder text NOT NULL, until timestamptz NOT NULL)");
      await client.end();
    }),
    retry(READY_MS, () => etcdCall(ETCD, "lease/grant", { TTL: "10" })),
  ]);
};

const step = async (stepMs: number): Promise<Omit<VmClockStep, "index">> => {
  const key = `step-${Date.now()}-${stepMs}`;
  const sides = await Promise.all(
    LEASE_SYSTEMS.map(async (system) => ({
      system,
      holder: await clientOf(system, key, "holder", VM_LEASE_TTL_MS),
      // the lease of the contender outlives the run, thus only the lease of the holder ends in it
      contender: await clientOf(system, key, "contender", 600_000),
    })),
  );
  const before = offsetMs();
  const held = await Promise.all(
    sides.map(async (side) => {
      const askedAt = performance.now();
      if (!(await side.holder())) throw new Error(`the holder got no lease of ${side.system}`);
      return { ...side, askedAt };
    }),
  );
  const contend = held.map(async ({ system, contender, askedAt }): Promise<VmLease> => {
    while (performance.now() - askedAt < LEASE_LIMIT_MS) {
      if (await contender()) return { system, heldMs: performance.now() - askedAt };
      await sleep(POLL_MS);
    }
    return { system, heldMs: null };
  });
  await sleep(VM_STEP_AFTER_MS);
  if (stepMs !== 0) setClock(before + performance.now() + stepMs);
  const measuredMs = offsetMs() - before;
  try {
    return { stepMs, measuredMs, leases: await Promise.all(contend) };
  } finally {
    if (stepMs !== 0) setClock(before + performance.now());
  }
};

const main = async ([command, input = ""]: readonly string[]): Promise<unknown> => {
  switch (command) {
    case "up":
      return up(input);
    case "write":
      return write();
    case "read":
      return Promise.all(VM_SUBJECTS.map(present));
    case "device":
      return device();
    case "fail":
      return tableOf("flakey");
    case "heal":
      return heal();
    case "leases":
      return leases();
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
