import { spawnSync } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import type { VmPresent, VmServer } from "../src/vm-faults.ts";

/**
 * This file has the parts that the programs of a guest share: `faults-guest.ts` for one guest, `group-guest.ts` for a
 * member of a replicated group, and `host-guest.ts` for the parts of a host. It operates commands, containers, the clients of the servers and the wall clock.
 */

/** The images of the servers, each pinned by its digest. */
export const IMAGES = JSON.parse(readFileSync(new URL("./servers.json", import.meta.url), "utf8")) as Readonly<Record<VmServer, string>>;
export const HOST = "127.0.0.1";
/** A server must reply in this time after its start, in ms. */
export const READY_MS = 30_000;

/** This function writes one value as a line of JSON on the output. */
export const reply = (value: unknown): void => void writeSync(1, `${JSON.stringify(value)}\n`);

/** This function writes one line of a writer. The runner closes the output to end the writers, thus a closed output ends the program. */
export const line = (text: string): void => {
  try {
    writeSync(1, `${text}\n`);
  } catch {
    process.exit(0);
  }
};

/** This function operates a command and gives its exit code and its text. */
export const run = (file: string, ...args: readonly string[]): { readonly status: number; readonly text: string } => {
  const result = spawnSync(file, args, { encoding: "utf8" });
  return { status: result.status ?? 1, text: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
};

/** This function operates a command and gives its text. It throws when the exit code is not 0. */
export const must = (file: string, ...args: readonly string[]): string => {
  const { status, text } = run(file, ...args);
  if (status !== 0) throw new Error(`${file} ${args.join(" ")} gave status ${status}: ${text.slice(-600)}`);
  return text;
};

/** The part of a client of `pg` that this program uses. The package has no types. */
export interface PgClient {
  on(event: "error", listener: () => void): void;
  connect(): Promise<void>;
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rowCount: number | null; readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
  end(): Promise<void>;
}

/** This function gives a connected client of PostgreSQL. */
export const pgClient = async (port: number): Promise<PgClient> => {
  const specifier = "pg";
  const { default: pg } = (await import(specifier)) as { readonly default: { readonly Client: new (options: object) => PgClient } };
  const client = new pg.Client({ host: HOST, port, user: "postgres", database: "postgres", connectionTimeoutMillis: 2_000 });
  // an end of the connection rejects the query in flight, and that is the signal of this program
  client.on("error", () => {});
  await client.connect();
  return client;
};

/** This function gives a connected client of Redis. */
export const redisClient = async (port: number, host: string = HOST): Promise<Redis> => {
  // no retry: a write with an error stops its writer, and no write goes out two times
  const client = new Redis({ host, port, lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 0, connectTimeout: 2_000 });
  client.on("error", () => {});
  await client.connect();
  await client.ping();
  return client;
};

/** This function tries an operation again until it passes, or throws its last error at the limit. */
export const retry = async <T>(limitMs: number, operate: () => T | Promise<T>): Promise<T> => {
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

/** This function gives a connected client of MongoDB. It operates each command one time, on the one server of the port. */
export const mongoClient = async (port: number): Promise<MongoClient> =>
  new MongoClient(`mongodb://${HOST}:${port}/`, { directConnection: true, retryWrites: false, retryReads: false, serverSelectionTimeoutMS: 2_000, connectTimeoutMS: 2_000 }).connect();

/** This function sends one request to the JSON gateway of etcd at a base URL, and gives its reply. */
export const etcdCall = async (base: string, path: string, body: object, limitMs = 10_000): Promise<Readonly<Record<string, unknown>>> => {
  const response = await fetch(`${base}/v3/${path}`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(limitMs) });
  if (!response.ok) throw new Error(`etcd gave ${response.status} for ${path}: ${await response.text()}`);
  return (await response.json()) as Readonly<Record<string, unknown>>;
};

const base64 = (text: string): string => Buffer.from(text).toString("base64");

/** This function writes one key to etcd. */
export const etcdPut = async (base: string, key: string, limitMs?: number): Promise<void> => {
  await etcdCall(base, "kv/put", { key: base64(key), value: base64("1") }, limitMs);
};

/** This function gives the keys of etcd that start with a prefix, without the prefix. The read is linearizable. */
export const etcdKeys = async (base: string, prefix: string): Promise<readonly string[]> => {
  const end = `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;
  const { kvs = [] } = (await etcdCall(base, "kv/range", { key: base64(prefix), range_end: base64(end), keys_only: true })) as { readonly kvs?: readonly { readonly key: string }[] };
  return kvs.map(({ key }) => Buffer.from(key, "base64").toString("utf8").slice(prefix.length));
};

/** This function asks etcd for a lease of a key: a grant, then a transaction that writes the key only when it does not exist. */
export const etcdAcquire = (base: string, key: string, who: string, ttlMs: number): (() => Promise<boolean>) => {
  const name = base64(key);
  let lease: unknown;
  return async () => {
    lease ??= (await etcdCall(base, "lease/grant", { TTL: String(ttlMs / 1000) }))["ID"];
    const result = await etcdCall(base, "kv/txn", {
      compare: [{ key: name, target: "CREATE", result: "EQUAL", create_revision: "0" }],
      success: [{ request_put: { key: name, value: base64(who), lease } }],
    });
    return result["succeeded"] === true;
  };
};

/** This function starts a container on the network of the guest. */
export const start = (name: string, image: string, options: readonly string[], args: readonly string[]): string =>
  must("docker", "run", "-d", "--name", name, "--network", "host", ...options, image, ...args);

/**
 * This function gives the block device of a device of the mapper. The kernel makes this node. The name in `/dev/mapper`
 * comes from the library of `dmsetup` or from udev, and the guest has no such name.
 */
export const mapperNode = (name: string): string => `/dev/dm-${must("dmsetup", "info", "--columns", "--noheadings", "--options", "minor", name)}`;

/** This function removes containers and their volumes. A name with no container is not an error. */
export const removeBoxes = (names: readonly string[]): void => void run("docker", "rm", "-f", "-v", ...names);

/** This function pulls the images that the guest does not have. */
export const pull = async (images: readonly string[]): Promise<void> => {
  for (const image of images) {
    if (run("docker", "image", "inspect", image).status !== 0) await retry(120_000, () => must("docker", "pull", "-q", image));
  }
};

/** One server that starts again on its files after a fault: its ID in the record, and its container. */
export interface GuestServer {
  readonly id: string;
  readonly server: VmServer;
  readonly box: string;
}

/** The end of a start on old files: the value of the first operation, or the reason of its failure. */
export type StartedAgain<T> = { readonly repaired: boolean } & ({ readonly value: T; readonly error: null } | { readonly error: string });

/**
 * This function starts one server again on its files, and it does one operation on it. A power-off can leave zeros at the
 * end of a log that had no sync. Redis refuses such a log, thus this function repairs it one time.
 */
export const startAgain = async <T>({ id, server, box }: GuestServer, operate: () => Promise<T>): Promise<StartedAgain<T>> => {
  const attempt = async (): Promise<T> => {
    must("docker", "start", box);
    const end = performance.now() + READY_MS;
    for (;;) {
      try {
        return await operate();
      } catch (error) {
        // a server that refuses its files ends at once
        const ended = run("docker", "inspect", "-f", "{{.State.Running}}", box).text !== "true";
        if (ended || performance.now() >= end) throw error;
        await sleep(200);
      }
    }
  };
  try {
    return { value: await attempt(), repaired: false, error: null };
  } catch (error) {
    const reason = `${error instanceof Error ? error.message : String(error)}; ${run("docker", "logs", "--tail", "12", box).text}`;
    process.stderr.write(`${id} did not start: ${reason}\n`);
    if (server !== "redis") return { repaired: false, error: reason };
    // Redis refuses a log with bytes that are not a command, and its own tool cuts them off
    run("docker", "rm", "-f", `${box}-repair`);
    const files = `${must("docker", "inspect", "-f", "{{range .Mounts}}{{.Source}}{{end}}", box)}:/data`;
    const fix = run("docker", "run", "--rm", "--name", `${box}-repair`, "-v", files, IMAGES.redis, "sh", "-c", "yes | redis-check-aof --fix /data/appendonlydir/appendonly.aof.manifest");
    process.stderr.write(`${id} repair, status ${fix.status}: ${fix.text.slice(-600)}\n`);
    try {
      return { value: await attempt(), repaired: true, error: null };
    } catch (second) {
      return { repaired: true, error: `${reason}; after the repair: ${second instanceof Error ? second.message : String(second)}` };
    }
  }
};

/** This function starts one server again on its files, and it reads the writes that the server has. */
export const readAgain = async (server: GuestServer, seqs: () => Promise<readonly number[]>): Promise<VmPresent> => {
  const started = await startAgain(server, seqs);
  return { subject: server.id, seqs: started.error === null ? started.value : [], repaired: started.repaired, error: started.error };
};

/** This function gives the wall clock less the monotonic clock, in ms. Only a step of the wall clock moves it. */
export const offsetMs = (): number => Date.now() - performance.now();

/** This function sets the wall clock of the guest to a time in ms since the epoch. */
export const setClock = (wallMs: number): string => must("date", "--utc", "--set", `@${(wallMs / 1000).toFixed(6)}`);
