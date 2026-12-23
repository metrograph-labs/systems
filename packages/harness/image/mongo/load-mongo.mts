// load-mongo HOST PORT --mode schedule --schedule PATH --set NAME --attempts N --attempt-timeout-ms N
//            --capacity N --documents N [--max-s N] [--go PATH]
//
// The open-loop client of a MongoDB cell: the driver mongodb 7.9.0 on Node 24.21.0. It sends each
// request at its time in the schedule. A request does up to --attempts tries, and each try has
// --attempt-timeout-ms. The driver itself does no retry, thus each try is a line of this program.
//
// The operation is a scan of the first N documents of the collection `scan`, which finds nothing. Its
// cost is CPU time of the server. Before the schedule, a calibration finds the N that gives the
// capacity --capacity on this machine, thus the rates of a cell are parts of a known capacity.
//
// Each line is JSON with `ev` and `t`, the time on CLOCK_MONOTONIC in ns, as client-mongo.mjs writes it:
// - start, connected: the versions and the options, and the first socket of the pool.
// - ready: the reply to the first ping. The client then waits for the file --go.
// - calibrated: the size of the scan and the capacity that it gives.
// - scheduled: the start of the schedule.
// - sent, replied: each request by its arrival `i`, with its status (200 or 504) and its tries.
// - tried: the counts of the tries by their outcome, each second.
// - fail, done, deadline: the end of the client.

import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { calibrate, openLoad } from "./open-load.mts";
import { roleOf } from "./sockets.mts";

/** The part of the driver that this program uses. The driver is a dependency of the image only. */
interface Driver {
  readonly MongoClient: new (url: string, options: Record<string, unknown>) => {
    readonly db: (name: string) => {
      readonly command: (command: Record<string, unknown>) => Promise<unknown>;
      readonly collection: (name: string) => {
        readonly find: (filter: Record<string, unknown>, options: Record<string, unknown>) => { readonly toArray: () => Promise<unknown[]> };
      };
    };
    readonly close: () => Promise<void>;
  };
}

const now = () => process.hrtime.bigint();
const emit = (ev: string, fields: object = {}): boolean => process.stdout.write(`${JSON.stringify({ ev, t: Number(now()), ...fields })}\n`);
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};
const count = (name: string): number => {
  const value = Number(flag(name));
  if (Number.isFinite(value) && value > 0) return value;
  emit("fail", { why: `load-mongo needs ${name} with a number above 0` });
  process.exit(1);
};
const [host, port] = argv;
const attempts = count("--attempts");
const timeout = count("--attempt-timeout-ms");
const capacity = count("--capacity");
const documents = count("--documents");
const max = Number(flag("--max-s") ?? 1200) * 1000;
const go = flag("--go") ?? "/tmp/go";
const plan = JSON.parse(readFileSync(flag("--schedule") ?? "", "utf8")) as { readonly times: readonly number[] };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// the harness names the connection of a run by the first socket of the pool
let connected = false;
const createConnection = net.createConnection;
Error.stackTraceLimit = 50;
net.createConnection = function (this: unknown, ...args: unknown[]) {
  const role = roleOf(new Error().stack ?? "");
  const socket = Reflect.apply(createConnection, this, args) as net.Socket;
  socket.once("connect", () => {
    if (role !== "pool" || connected) return;
    connected = true;
    emit("connected", { local: `${socket.localAddress}:${socket.localPort}` });
  });
  return socket;
} as typeof net.createConnection;
// the driver loads after the patch, thus each of its sockets goes through it
const name: string = "mongodb";
const { MongoClient } = (await import(name)) as Driver;
emit("start", { client: "mongodb-load", node: process.versions.node, attempts, timeout, capacity, documents });

// the pool never makes a try wait for a connection: the queue of this client would hide the queue of the server
const client = new MongoClient(`mongodb://${host}:${port}/?replicaSet=${flag("--set") ?? "rs0"}`, {
  retryReads: false,
  retryWrites: false,
  maxPoolSize: 2000,
  maxConnecting: 64,
});
const collection = client.db("cells").collection("scan");
const scan = (size: number, options: Record<string, unknown> = {}): Promise<unknown[]> => collection.find({ _id: { $lt: size }, v: 1 }, { hint: { _id: 1 }, ...options }).toArray();

let stopped = false;
const stop = (code = 0): void => {
  if (stopped) return;
  stopped = true;
  emit("done");
  void client.close().finally(() => setTimeout(() => process.exit(code), 50));
};
process.on("SIGTERM", () => stop(0));
setTimeout(() => {
  emit("deadline");
  stop(0);
}, max);

try {
  emit("sent");
  await client.db("cells").command({ ping: 1 });
  emit("ready", { reply: "ping" });
  while (!existsSync(go)) await sleep(5);

  const clock = () => Number(now()) / 1e6;
  const found = await calibrate({ capacity, first: Math.min(20_000, documents), most: documents, workers: 4, ms: 8_000, rounds: 5, tolerance: 0.1 }, async (size) => {
    await scan(size);
  }, clock);
  emit("calibrated", found);

  const tried = { ok: 0, failed: {} as Record<string, number> };
  const attempt = async (): Promise<boolean> => {
    try {
      // the option timeoutMS has no effect since the driver 7.8.0. maxTimeMS stops the scan of the server at the
      // same limit. The signal ends the try here when the reply is late, and the driver then closes the connection
      await scan(found.size, { maxTimeMS: timeout, signal: AbortSignal.timeout(timeout) });
      tried.ok += 1;
      return true;
    } catch (error) {
      const kind = error instanceof Error ? error.name : "other";
      tried.failed[kind] = (tried.failed[kind] ?? 0) + 1;
      return false;
    }
  };
  setInterval(() => emit("tried", tried), 1000).unref();
  const start = clock();
  emit("scheduled", { arrivals: plan.times.length });
  await openLoad(plan.times, attempts, { now: () => clock() - start, sleep, emit, attempt });
  emit("tried", tried);
  stop(0);
} catch (error) {
  emit("fail", error instanceof Error ? { why: error.message, name: error.name } : { why: String(error) });
  stop(1);
}
