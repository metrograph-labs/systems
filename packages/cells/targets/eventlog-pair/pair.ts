// pair --port N --scenario JSON
//
// The target of the failover cells of the event log. This program answers HTTP on the port. The client
// of the cell sends GET / to see that the target is up. Each other path is the logical request: the
// program operates its scenario, and it answers 200 at the end.
// Node.js 24 removes the types of this file when it starts, thus the image has no build.
//
//	{ "kind": "kill", "before": 50, "after": 100, "period": 200, "timeout": 200, "misses": 5, "retry": 100, "limit": 300, "low": 780, "high": 1800 }
//
// Each scenario starts three hosts (host.ts), each with its own process and its own SQLite file: the
// first host is the primary, the second host is its replica, and the spare waits. The first host sends
// its rows through a relay of this program. A writer sends one event after the other, and it sends an
// event again until it gets an answer. A watch asks the primary for its state each `period` ms. After
// `misses` calls with no answer, one after the other, it makes the second host the primary, with the
// spare as its replica. The package starts no failover by itself, thus this watch is a part of the lab.
//
// - `control`: no fault. The writer sends the two types in turn, and the watch makes no failover.
// - `kill`: SIGKILL stops the first host while the writer sends events that wait for the replica.
// - `freeze`: SIGSTOP stops the first host, and SIGCONT starts it again after the failover. The program
//   then asks the old host for three appends: one that waits only for the file, one that waits for the
//   replica, and one more for the file.
// - `behind`: the relay keeps each connection and sends nothing on. The first host accepts `strays`
//   events that wait only for the file, and it refuses one that waits for the replica. SIGKILL then
//   stops it, and the writer sends the refused event to the new primary.
//
// The line `served` is the first answer of the new primary: `ms` is its time after the fault, and
// `within` tells if the band holds. The line `old` is an answer of the first host that the scenario
// asks for. The line `final` compares the events that have an answer with the file of the primary.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createRelay } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** This type is the scenario of the argument `--scenario`. Each time is in ms. */
interface Scenario {
  readonly kind: "control" | "kill" | "freeze" | "behind";
  readonly before: number;
  readonly after: number;
  readonly strays: number;
  readonly period: number;
  readonly timeout: number;
  readonly misses: number;
  readonly retry: number;
  readonly limit: number;
  readonly low: number;
  readonly high: number;
}

/** This type names one event: its event type, its number and the time of its fact. */
interface Fact {
  readonly type: "replica" | "file";
  readonly n: number;
  readonly time: string;
}

/** This type is a host: its process and its address. */
interface Host {
  readonly child: ChildProcess;
  readonly url: string;
}

/** This type is the state of a host. */
interface State {
  readonly epoch: number;
  readonly events: number;
}

/** This type is the three hosts of a scenario, with the switch of the relay. */
interface Hosts {
  readonly first: Host;
  readonly second: Host;
  readonly spare: Host;
  readonly stall: () => void;
  readonly close: () => Promise<void>;
}

/** This time is the longest wait for one step of a scenario, in ms. */
const SETTLE = 30_000;

/** This time is the start of a fault after the writer began again, in ms. An append is then on its way. */
const IN_FLIGHT = 5;

const { values } = parseArgs({ options: { port: { type: "string" }, scenario: { type: "string" } } });
const spec = JSON.parse(values.scenario!) as Scenario;

/** This function writes one line, with `t` from process.hrtime: CLOCK_MONOTONIC, the clock of the prober. */
const emit = (ev: string, fields: Readonly<Record<string, unknown>> = {}): void => {
  process.stdout.write(`${JSON.stringify({ ev, t: Number(process.hrtime.bigint()), ...fields })}\n`);
};

/** This function gives the time in ms, on the clock of `emit`. */
const now = (): number => Number(process.hrtime.bigint()) / 1_000_000;

/** This function calls a host. It gives the answer, or the code of the error, or `NO_ANSWER`. */
const ask = async <T>(host: Host, path: string, limit: number, body?: unknown): Promise<T | { readonly code: string }> => {
  try {
    const answer = await fetch(`${host.url}${path}`, { signal: AbortSignal.timeout(limit), ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
    return (await answer.json()) as T;
  } catch {
    return { code: "NO_ANSWER" };
  }
};

/** This function calls a host that has to answer. */
const get = async <T extends object>(host: Host, path: string, body?: unknown): Promise<T> => {
  const answer = await ask<T>(host, path, SETTLE, body);
  if ("code" in answer) throw new Error(`${path} gave ${JSON.stringify(answer)}`);
  return answer;
};

/** This function starts a host on a file, and it waits for its port. */
const startHost = async (children: ChildProcess[], file: string, replica?: string): Promise<Host> => {
  const program = fileURLToPath(new URL("host.ts", import.meta.url));
  const child = spawn(process.execPath, [program, "--file", file, "--limit", String(spec.limit), ...(replica === undefined ? [] : ["--replica", replica])], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  for await (const line of createInterface({ input: child.stdout! })) return { child, url: `http://127.0.0.1:${(JSON.parse(line) as { readonly port: number }).port}` };
  throw new Error("a host ended before it had a port");
};

/** This function starts the relay to a port. After `stall`, it accepts a connection and sends nothing on. */
const startRelay = async (port: number): Promise<{ readonly url: string; readonly server: Server; readonly stall: () => void; readonly sockets: Set<Socket> }> => {
  const sockets = new Set<Socket>();
  let stalled = false;
  const server = createRelay((near) => {
    sockets.add(near);
    near.on("error", () => near.destroy());
    near.on("close", () => sockets.delete(near));
    if (stalled) return;
    const far = connect(port, "127.0.0.1");
    far.on("error", () => near.destroy());
    near.on("close", () => far.destroy());
    near.pipe(far).pipe(near);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, stall: () => void (stalled = true), sockets };
};

/** This function starts the three hosts of a scenario in a new folder. */
const startHosts = async (): Promise<Hosts> => {
  const folder = await mkdtemp(join(tmpdir(), "pair-"));
  const children: ChildProcess[] = [];
  const spare = await startHost(children, join(folder, "spare.db"));
  const second = await startHost(children, join(folder, "second.db"));
  const relay = await startRelay(Number(new URL(second.url).port));
  const first = await startHost(children, join(folder, "first.db"), relay.url);
  const close = async (): Promise<void> => {
    const ends = children.map((child) => (child.exitCode === null && child.signalCode === null ? new Promise((resolve) => child.once("exit", resolve)) : undefined));
    for (const child of children) child.kill("SIGKILL");
    await Promise.all(ends);
    for (const socket of relay.sockets) socket.destroy();
    relay.server.close();
    await rm(folder, { recursive: true, force: true });
  };
  return { first, second, spare, stall: relay.stall, close };
};

/** This function operates one scenario on its hosts. */
const operate = async ({ first, second, spare, stall }: Hosts): Promise<void> => {
  const answered: Fact[] = [];
  let primary = first;
  let fault = Number.POSITIVE_INFINITY;
  let served = false;
  let over = false;

  const factOf = (type: Fact["type"], n: number): Fact => ({ type, n, time: new Date().toISOString() });

  /** This function sends one event until a primary answers it. A duplicate is the second send of an event that the log has. */
  const write = async (fact: Fact): Promise<void> => {
    const end = now() + SETTLE;
    for (;;) {
      const host = primary;
      const answer = await ask<{ readonly kind: string }>(host, "/append", spec.limit * 2, fact);
      if ("kind" in answer && (answer.kind === "added" || answer.kind === "duplicate")) {
        answered.push(fact);
        if (host === second && !served) {
          served = true;
          const time = now() - fault;
          emit("served", { ms: Math.round(time), within: time >= spec.low && time <= spec.high });
        }
        return;
      }
      if (now() > end) throw new Error(`the event ${fact.n} has no answer: ${JSON.stringify(answer)}`);
      await sleep(spec.retry);
    }
  };

  /** This function sends the events of a range, one after the other. In the control, the two types come in turn. */
  const writeAll = async (from: number, to: number): Promise<void> => {
    for (let n = from; n <= to; n += 1) await write(factOf(spec.kind === "control" && n % 2 === 1 ? "file" : "replica", n));
  };

  /** This function is the watch: it ends after the failover, or at the end of the control. */
  const watch = async (): Promise<void> => {
    let misses = 0;
    while (!over) {
      const start = now();
      misses = "code" in (await ask<State>(first, "/state", spec.timeout)) ? misses + 1 : 0;
      if (misses === spec.misses) {
        const { epoch } = await get<{ readonly epoch: number }>(second, "/promote", { replica: spare.url });
        primary = second;
        emit("promoted", { epoch, ms: Math.round(now() - fault) });
        return;
      }
      await sleep(Math.max(0, start + spec.period - now()));
    }
  };

  /** This function asks the first host for one append, and it writes the answer. */
  const askOld = async (fact: Fact): Promise<void> => {
    const answer = await ask<{ readonly kind: string }>(first, "/append", SETTLE, fact);
    if ("kind" in answer) answered.push(fact);
    emit("old", { type: fact.type, answer: "kind" in answer ? answer.kind : answer.code });
  };

  const stop = (signal: NodeJS.Signals): void => {
    fault = now();
    first.child.kill(signal);
    emit("fault", { kind: spec.kind });
  };

  const watching = watch();
  // The steps below can fail before they wait for the watch. Its error then has a reader, and the step gives its own error.
  watching.catch(() => undefined);
  const total = spec.before + spec.after;
  const last = total + 1;
  try {
    await writeAll(1, spec.before);
    if (spec.kind === "control") {
      await sleep(spec.period * (spec.misses + 1));
      await writeAll(spec.before + 1, total);
    } else if (spec.kind === "kill") {
      const writing = writeAll(spec.before + 1, total);
      writing.catch(() => undefined);
      await sleep(IN_FLIGHT);
      stop("SIGKILL");
      await watching;
      await writing;
    } else if (spec.kind === "freeze") {
      stop("SIGSTOP");
      await watching;
      await writeAll(spec.before + 1, total);
      first.child.kill("SIGCONT");
      await askOld(factOf("file", last));
      await askOld(factOf("replica", last + 1));
      await askOld(factOf("file", last + 2));
    } else {
      stall();
      for (let n = last; n < last + spec.strays; n += 1) await askOld(factOf("file", n));
      const refused = factOf("replica", last + spec.strays);
      await askOld(refused);
      stop("SIGKILL");
      await watching;
      await write(refused);
      await writeAll(spec.before + 1, total);
    }
  } finally {
    over = true;
  }
  await watching;

  const countOf = async (type: Fact["type"]): Promise<{ readonly sent: number; readonly found: number }> => {
    const events = answered.filter((fact) => fact.type === type);
    return { sent: events.length, found: (await get<{ readonly count: number }>(primary, "/present", { events })).count };
  };
  const [replica, file] = [await countOf("replica"), await countOf("file")];
  const state = await get<State>(primary, "/state");
  const other = await get<State>(primary === first ? second : spare, "/state");
  emit("final", {
    epoch: state.epoch,
    answered: answered.length,
    lostReplica: replica.sent - replica.found,
    lostFile: file.sent - file.found,
    extra: state.events - replica.found - file.found,
    copied: other.events === state.events,
  });
};

/** This function operates the scenario on new hosts, stops them in each case, and writes the last line. */
const run = async (): Promise<void> => {
  const hosts = await startHosts();
  try {
    await operate(hosts);
  } finally {
    await hosts.close();
  }
  emit("end", { reached: true });
};

const server = createServer((request, response) => {
  if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  run().then(
    () => response.writeHead(200, { "content-type": "text/plain" }).end("done"),
    (error: unknown) => {
      emit("failed", { message: String(error) });
      response.writeHead(500, { "content-type": "text/plain" }).end("failed");
    },
  );
});
server.listen(Number(values.port), () => emit("listening", { port: (server.address() as AddressInfo).port, scenario: spec, node: process.version }));
