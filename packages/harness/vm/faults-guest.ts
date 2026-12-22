import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { VM_LEASE_TTL_MS, VM_STEP_AFTER_MS, VM_SUBJECTS, type VmClockStep, type VmLease, type VmLeaseSystem, type VmPresent, type VmSubject } from "../src/vm-faults.ts";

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

const IMAGES = JSON.parse(readFileSync(new URL("./servers.json", import.meta.url), "utf8")) as Readonly<Record<VmLeaseSystem, string>>;
const HOST = "127.0.0.1";
/** The folder of the files on the disk of the guest, and the mount of the device that can fail. */
const FOLDERS: Readonly<Record<string, string>> = { disk: "/var/faults", device: "/mnt/faults" };
const DEVICE = "faults";
const DEVICE_FILE = "/var/faults.img";
/** A server must reply in this time after its start, in ms. */
const READY_MS = 30_000;
/** A writer waits for this time after each acknowledged write, in ms. */
const WRITE_GAP_MS = 5;
/** A contender asks for the lease again after this time, in ms. */
const POLL_MS = 50;
/** A lease that no contender got in this time has no grant. The longest lease of a step is 15 s. */
const LEASE_LIMIT_MS = 25_000;

const reply = (value: unknown): void => void writeSync(1, `${JSON.stringify(value)}\n`);

const run = (file: string, ...args: readonly string[]): { readonly status: number; readonly text: string } => {
  const result = spawnSync(file, args, { encoding: "utf8" });
  return { status: result.status ?? 1, text: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
};

const must = (file: string, ...args: readonly string[]): string => {
  const { status, text } = run(file, ...args);
  if (status !== 0) throw new Error(`${file} ${args.join(" ")} gave status ${status}: ${text.slice(-600)}`);
  return text;
};

/** The part of a client of `pg` that this program uses. The package has no types. */
interface PgClient {
  on(event: "error", listener: () => void): void;
  connect(): Promise<void>;
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rowCount: number | null; readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
  end(): Promise<void>;
}

const pgClient = async (port: number): Promise<PgClient> => {
  const specifier = "pg";
  const { default: pg } = (await import(specifier)) as { readonly default: { readonly Client: new (options: object) => PgClient } };
  const client = new pg.Client({ host: HOST, port, user: "postgres", database: "postgres", connectionTimeoutMillis: 2_000 });
  // an end of the connection rejects the query in flight, and that is the signal of this program
  client.on("error", () => {});
  await client.connect();
  return client;
};

const redisClient = async (port: number): Promise<Redis> => {
  // no retry: a write with an error stops its writer, and no write goes out two times
  const client = new Redis({ host: HOST, port, lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 0, connectTimeout: 2_000 });
  client.on("error", () => {});
  await client.connect();
  await client.ping();
  return client;
};

/** This function tries an operation again until it passes, or throws its last error at the limit. */
const retry = async <T>(limitMs: number, operate: () => T | Promise<T>): Promise<T> => {
  const end = performance.now() + limitMs;
  for (;;) {
    try {
      return await operate();
    } catch (error) {
      if (performance.now() >= end) throw error;
      await sleep(200);
    }
  }
};

const LEASE_SYSTEMS: readonly VmLeaseSystem[] = ["redis", "postgres", "etcd"];

const boxOf = (subject: VmSubject): string => `faults-${subject.id}`;
const leaseBoxOf = (system: VmLeaseSystem): string => `lease-${system}`;

const start = (name: string, image: string, options: readonly string[], args: readonly string[]): string =>
  must("docker", "run", "-d", "--name", name, "--network", "host", ...options, image, ...args);

const removeBoxes = (names: readonly string[]): void => void run("docker", "rm", "-f", "-v", ...names);

const pull = async (images: readonly string[]): Promise<void> => {
  for (const image of images) {
    if (run("docker", "image", "inspect", image).status !== 0) await retry(120_000, () => must("docker", "pull", "-q", image));
  }
};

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
  const client = await pgClient(subject.port);
  return {
    write: async (seq) => {
      await client.query("INSERT INTO writes (seq) VALUES ($1)", [seq]);
    },
    seqs: async () => (await client.query("SELECT seq FROM writes")).rows.map((row) => Number(row["seq"])),
  };
};

/** This function starts each server on new files, and it puts the first state of each one on the disk. */
const up = async (place: string): Promise<void> => {
  const folder = FOLDERS[place];
  if (folder === undefined) throw new Error(`no place ${place}`);
  await pull([IMAGES.redis, IMAGES.postgres]);
  removeBoxes([...VM_SUBJECTS.map(boxOf), ...LEASE_SYSTEMS.map(leaseBoxOf)]);
  for (const subject of VM_SUBJECTS) {
    const files = `${folder}/${subject.id}`;
    rmSync(files, { recursive: true, force: true });
    mkdirSync(files, { recursive: true });
    const options = subject.server === "redis" ? ["-v", `${files}:/data`] : ["-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-v", `${files}:/var/lib/postgresql/data`];
    start(boxOf(subject), IMAGES[subject.server], options, subject.args);
  }
  await Promise.all(
    VM_SUBJECTS.map((subject) =>
      retry(READY_MS, async () => {
        if (subject.server === "redis") return void (await redisClient(subject.port)).disconnect();
        const client = await pgClient(subject.port);
        await client.query("CREATE TABLE IF NOT EXISTS writes (seq integer PRIMARY KEY)");
        await client.query("CHECKPOINT");
        await client.end();
      }),
    ),
  );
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
  must("truncate", "--size", "2G", DEVICE_FILE);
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

const etcd = async (path: string, body: object): Promise<Readonly<Record<string, unknown>>> => {
  const response = await fetch(`http://${HOST}:${LEASE_PORTS.etcd}/v3/${path}`, { method: "POST", body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`etcd gave ${response.status} for ${path}: ${await response.text()}`);
  return (await response.json()) as Readonly<Record<string, unknown>>;
};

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
  const name = Buffer.from(key).toString("base64");
  let lease: unknown;
  return async () => {
    lease ??= (await etcd("lease/grant", { TTL: String(ttlMs / 1000) }))["ID"];
    const result = await etcd("kv/txn", {
      compare: [{ key: name, target: "CREATE", result: "EQUAL", create_revision: "0" }],
      success: [{ request_put: { key: name, value: Buffer.from(who).toString("base64"), lease } }],
    });
    return result["succeeded"] === true;
  };
};

const leases = async (): Promise<void> => {
  await pull(LEASE_SYSTEMS.map((system) => IMAGES[system]));
  removeBoxes(LEASE_SYSTEMS.map(leaseBoxOf));
  start(leaseBoxOf("redis"), IMAGES.redis, [], ["redis-server", "--port", String(LEASE_PORTS.redis), "--save", ""]);
  start(leaseBoxOf("postgres"), IMAGES.postgres, ["-e", "POSTGRES_HOST_AUTH_METHOD=trust"], ["postgres", "-p", String(LEASE_PORTS.postgres)]);
  const url = `http://${HOST}:${LEASE_PORTS.etcd}`;
  start(leaseBoxOf("etcd"), IMAGES.etcd, [], ["/usr/local/bin/etcd", "--listen-client-urls", url, "--advertise-client-urls", url]);
  await Promise.all([
    retry(READY_MS, async () => (await redisClient(LEASE_PORTS.redis)).disconnect()),
    retry(READY_MS, async () => {
      const client = await pgClient(LEASE_PORTS.postgres);
      await client.query("CREATE TABLE IF NOT EXISTS leases (name text PRIMARY KEY, holder text NOT NULL, until timestamptz NOT NULL)");
      await client.end();
    }),
    retry(READY_MS, () => etcd("lease/grant", { TTL: "10" })),
  ]);
};

/** This function gives the wall clock less the monotonic clock, in ms. Only a step of the wall clock moves it. */
const offsetMs = (): number => Date.now() - performance.now();

const setClock = (wallMs: number): string => must("date", "--utc", "--set", `@${(wallMs / 1000).toFixed(6)}`);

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
