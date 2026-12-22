import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HANDOVER_KIND, HANDOVER_STOP, isHandoverMessage, portHolder, type HolderEvent, type PortHolder, type WorkerChannel } from "../handover.ts";
import { fakeClock } from "../fakes.ts";
import { httpTransport, type HttpKnobs } from "../http.ts";
import { detachedLifecycle } from "../testing.ts";
import { askSwap, handoverReady, heldListen, whenAlone, type HolderChannel } from "./worker.ts";

const HOST = "127.0.0.1";
const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));
const until = async (test: () => boolean, what: string, bound = 3000): Promise<void> => {
  const end = Date.now() + bound;
  while (!test()) {
    if (Date.now() > end) throw new Error(`${what} did not come in ${bound} ms`);
    await sleep(2);
  }
};

/** A fake worker serves each socket with its tag, and it ends at the stop message unless it hangs. */
class FakeWorker extends EventEmitter implements WorkerChannel {
  static next = 1000;
  readonly pid = FakeWorker.next++;
  readonly got: unknown[] = [];
  sockets = 0;
  hangs = false;
  gone = false;
  readonly tag: string;
  constructor(tag: string) {
    super();
    this.tag = tag;
  }
  send(message: unknown, handle?: Socket, callback?: (error: Error | null) => void): boolean {
    this.got.push(message);
    if (handle !== undefined) {
      this.sockets += 1;
      // a real send closes the handle in the holder: the resume reads the end of the client, thus the socket closes
      handle.end(this.tag);
      handle.resume();
    }
    if (isHandoverMessage(message) && message.type === "stop" && !this.hangs) setTimeout(() => this.exit(0), 5);
    callback?.(null);
    return true;
  }
  ready(): void {
    this.emit("message", { kind: HANDOVER_KIND, type: "ready" });
  }
  exit(code: number | null): void {
    if (this.gone) return;
    this.gone = true;
    this.emit("exit", code, null);
  }
  kill(): boolean {
    setTimeout(() => this.exit(null), 1);
    return true;
  }
  types(): string[] {
    return this.got.filter(isHandoverMessage).map((message) => message.type);
  }
}

/** This function connects to a port and gives the text of the answer, or the code of the error. */
const ask = (port: number): Promise<string> =>
  new Promise((resolve) => {
    const socket = connect({ host: HOST, port });
    let text = "";
    socket.on("data", (chunk) => (text += String(chunk)));
    socket.on("end", () => resolve(text));
    socket.on("error", (error: NodeJS.ErrnoException) => resolve(`error ${error.code ?? error.message}`));
  });

let holders: PortHolder[] = [];
afterEach(async () => {
  for (const holder of holders) await holder.stop();
  holders = [];
});

const make = (overrides: { readyWithin?: number; stopWithin?: number; queueLimit?: number; auto?: boolean } = {}) => {
  const workers: FakeWorker[] = [];
  const events: HolderEvent[] = [];
  const holder = portHolder({
    listeners: { web: { host: HOST, port: 0 } },
    spawn: () => {
      const worker = new FakeWorker(String.fromCharCode(97 + workers.length));
      workers.push(worker);
      if (overrides.auto === true) setTimeout(() => worker.ready(), 5);
      return worker;
    },
    readyWithin: overrides.readyWithin ?? 1000,
    stopWithin: overrides.stopWithin ?? 1000,
    queueLimit: overrides.queueLimit,
    restart: { base: 10, factor: 2, cap: 40 },
    onEvent: (event) => events.push(event),
  });
  holders.push(holder);
  const port = (): number => holder.addresses()["web"]!.port;
  return { holder, workers, events, port };
};

describe("the messages of a handover", () => {
  it("match only the five messages with the kind of the protocol", () => {
    expect(isHandoverMessage({ kind: HANDOVER_KIND, type: "ready" })).toBe(true);
    expect(isHandoverMessage({ kind: HANDOVER_KIND, type: "socket", listener: "web" })).toBe(true);
    expect(isHandoverMessage({ kind: HANDOVER_KIND, type: "swap", reason: "new code" })).toBe(true);
    expect(isHandoverMessage(HANDOVER_STOP)).toBe(true);
    expect(isHandoverMessage({ kind: HANDOVER_KIND, type: "socket" })).toBe(false);
    expect(isHandoverMessage({ kind: HANDOVER_KIND, type: "swap", reason: 7 })).toBe(false);
    expect(isHandoverMessage({ kind: "other", type: "ready" })).toBe(false);
    expect(isHandoverMessage({ kind: HANDOVER_KIND, type: "reload" })).toBe(false);
    expect(isHandoverMessage("shutdown")).toBe(false);
    expect(isHandoverMessage(null)).toBe(false);
  });
});

describe("the port holder", () => {
  it("keeps each socket until the first worker is ready, then gives it, and tells the worker that it is alone", async () => {
    const { holder, workers, port } = make();
    await holder.start();
    await until(() => workers.length === 1, "the first worker");
    const answer = ask(port());
    await until(() => holder.waiting === 1, "a socket that waits");
    expect(workers[0]!.sockets).toBe(0);
    workers[0]!.ready();
    expect(await answer).toBe("a");
    expect(holder.live).toBe(workers[0]!.pid);
    expect(workers[0]!.types()).toEqual(["socket", "alone"]);
  });

  it("swaps: the new worker gets the new sockets only after its ready message, then the old one stops", async () => {
    const { holder, workers, events, port } = make();
    await holder.start();
    await until(() => workers.length === 1, "the first worker");
    workers[0]!.ready();
    expect(await ask(port())).toBe("a");
    const swapped = holder.swap("new code");
    await until(() => workers.length === 2, "the second worker");
    // before the ready message of the new worker, the old worker still gets each socket
    expect(await ask(port())).toBe("a");
    expect(workers[1]!.sockets).toBe(0);
    workers[1]!.ready();
    const outcome = await swapped;
    expect(outcome).toMatchObject({ swapped: true, from: workers[0]!.pid, to: workers[1]!.pid });
    expect(await ask(port())).toBe("b");
    expect(workers[0]!.types().at(-1)).toBe("stop");
    expect(workers[1]!.types()).toContain("alone");
    expect(events.find((event) => event.type === "exit")).toMatchObject({ pid: workers[0]!.pid, expected: true });
    expect(events.at(-1)).toMatchObject({ type: "swapped", reason: "new code" });
  });

  it("gives the same promise to a second swap during a swap", async () => {
    const { holder } = make({ auto: true });
    await holder.start();
    await until(() => holder.live !== undefined, "the first worker");
    const first = holder.swap();
    expect(holder.swap()).toBe(first);
    await first;
  });

  it("keeps the old worker when the new one is not ready in time, and ends the new one", async () => {
    const { holder, workers, events, port } = make({ readyWithin: 50 });
    await holder.start();
    await until(() => workers.length === 1, "the first worker");
    workers[0]!.ready();
    await until(() => holder.live !== undefined, "the first worker");
    const outcome = await holder.swap();
    expect(outcome).toEqual({ swapped: false, problem: "the new worker was not ready in 50 ms" });
    expect(holder.live).toBe(workers[0]!.pid);
    expect(workers[1]!.gone).toBe(true);
    expect(events.map((event) => event.type)).toContain("swap-failed");
    expect(await ask(port())).toBe("a");
  });

  it("ends an old worker that does not exit after the stop message", async () => {
    const { holder, workers, events } = make({ auto: true, stopWithin: 30 });
    await holder.start();
    await until(() => holder.live !== undefined, "the first worker");
    workers[0]!.hangs = true;
    await holder.swap();
    expect(workers[0]!.gone).toBe(true);
    expect(events).toContainEqual({ type: "ended", pid: workers[0]!.pid, why: "no exit after stop" });
  });

  it("starts a new worker after an exit of the live one, and the sockets wait in the meantime", async () => {
    const { holder, workers, events, port } = make();
    await holder.start();
    await until(() => workers.length === 1, "the first worker");
    workers[0]!.ready();
    await until(() => holder.live !== undefined, "the first worker");
    workers[0]!.exit(1);
    await until(() => workers.length === 2, "the new worker");
    const answer = ask(port());
    await until(() => holder.waiting === 1, "a socket that waits");
    workers[1]!.ready();
    expect(await answer).toBe("b");
    expect(events).toContainEqual({ type: "exit", pid: workers[0]!.pid, code: 1, signal: null, expected: false });
    expect(events).toContainEqual({ type: "restart", attempt: 1, delay: 0 });
  });

  it("starts again with a backoff after a worker that is not ready in time", async () => {
    const { holder, workers, events } = make({ readyWithin: 20 });
    await holder.start();
    await until(() => workers.length >= 3, "the third worker");
    expect(holder.live).toBeUndefined();
    const delays = events.flatMap((event) => (event.type === "restart" ? [event.delay] : []));
    expect(delays.length).toBeGreaterThanOrEqual(1);
    expect(delays.every((delay) => delay >= 10)).toBe(true);
  });

  it("closes each socket past the limit of the queue", async () => {
    const { holder, events, port } = make({ queueLimit: 1 });
    await holder.start();
    void ask(port());
    await until(() => holder.waiting === 1, "a socket that waits");
    expect(["", "error ECONNRESET"]).toContain(await ask(port()));
    expect(events).toContainEqual({ type: "queue-full", listener: "web" });
  });

  // a limit: the holder does not read a paused socket, thus it does not see the close of its client
  it("keeps a socket in the queue after its client closes it, and gives it to the next worker", async () => {
    const { holder, workers, port } = make();
    await holder.start();
    await until(() => workers.length === 1, "the first worker");
    const socket = connect({ host: HOST, port: port() });
    socket.on("error", () => {});
    await until(() => holder.waiting === 1, "a socket that waits");
    socket.resetAndDestroy();
    await sleep(50);
    expect(holder.waiting).toBe(1);
    workers[0]!.ready();
    await until(() => workers[0]!.sockets === 1, "the closed socket at the worker");
    expect(holder.waiting).toBe(0);
  });

  it("stops: the listener closes, the sockets that wait close and each worker stops", async () => {
    const { holder, workers, port } = make();
    await holder.start();
    const where = port();
    const waiting = ask(where);
    await until(() => holder.waiting === 1, "a socket that waits");
    await holder.stop();
    expect(["", "error ECONNRESET"]).toContain(await waiting);
    expect(workers[0]!.gone).toBe(true);
    expect(await ask(where)).toMatch(/^error /);
    expect(await holder.swap()).toEqual({ swapped: false, problem: "the holder stopped" });
  });

  it("refuses a second start, and a listener that cannot open stops the start", async () => {
    const { holder, port } = make({ auto: true });
    await holder.start();
    await expect(holder.start()).rejects.toThrow("the holder started already");
    const other = portHolder({ listeners: { web: { host: HOST, port: port() } }, spawn: () => new FakeWorker("x"), readyWithin: 10, stopWithin: 10 });
    await expect(other.start()).rejects.toThrow();
  });
});

/** A fake holder channel records the messages of the worker, and it delivers the messages of the holder. */
class FakeChannel extends EventEmitter implements HolderChannel {
  readonly sent: unknown[] = [];
  send = (message: unknown): boolean => {
    this.sent.push(message);
    return true;
  };
}

describe("the worker side", () => {
  it("gives each socket of its listener to the server, and ignores the other messages", () => {
    const channel = new FakeChannel();
    const taken: unknown[] = [];
    const server = new EventEmitter();
    let listening = 0;
    server.on("connection", (socket: unknown) => taken.push(socket));
    server.on("listening", () => (listening += 1));
    heldListen("web", channel)(server);
    // a server of node:http tracks its connections only after this event
    expect(listening).toBe(1);
    let resumed = 0;
    const socket = { destroyed: false, resume: () => (resumed += 1), destroy: () => {} };
    channel.emit("message", { kind: HANDOVER_KIND, type: "socket", listener: "web" }, socket);
    channel.emit("message", { kind: HANDOVER_KIND, type: "socket", listener: "other" }, socket);
    channel.emit("message", { kind: HANDOVER_KIND, type: "socket", listener: "web" }, { ...socket, destroyed: true });
    channel.emit("message", { kind: HANDOVER_KIND, type: "socket", listener: "web" });
    channel.emit("message", "shutdown", socket);
    expect(taken).toEqual([socket]);
    expect(resumed).toBe(1);
    server.emit("close");
    expect(channel.listenerCount("message")).toBe(0);
    channel.emit("message", { kind: HANDOVER_KIND, type: "socket", listener: "web" }, socket);
    expect(taken).toHaveLength(1);
  });

  it("listens on the IPC channel of the process when no channel is given, and stops at the close of the server", () => {
    const before = process.listenerCount("message");
    const server = new EventEmitter();
    heldListen("web")(server);
    expect(process.listenerCount("message")).toBe(before + 1);
    server.emit("close");
    expect(process.listenerCount("message")).toBe(before);
  });

  it("sends the ready message and the swap message, and a process with no IPC channel gives false", () => {
    const channel = new FakeChannel();
    expect(handoverReady(channel)).toBe(true);
    expect(askSwap("new code", channel)).toBe(true);
    expect(channel.sent).toEqual([
      { kind: HANDOVER_KIND, type: "ready" },
      { kind: HANDOVER_KIND, type: "swap", reason: "new code" },
    ]);
    const alone = new FakeChannel() as HolderChannel;
    alone.send = undefined;
    expect(handoverReady(alone)).toBe(false);
    expect(askSwap("x", alone)).toBe(false);
  });

  it("ends the wait for the alone message at that message, and at once with no holder", async () => {
    const channel = new FakeChannel();
    let ended = false;
    const wait = whenAlone(channel).then(() => (ended = true));
    channel.emit("message", { kind: HANDOVER_KIND, type: "ready" });
    await sleep(1);
    expect(ended).toBe(false);
    channel.emit("message", { kind: HANDOVER_KIND, type: "alone" });
    await wait;
    expect(channel.listenerCount("message")).toBe(0);
    const none = new FakeChannel() as HolderChannel;
    none.send = undefined;
    await expect(whenAlone(none)).resolves.toBeUndefined();
  });
});

const s = (value: number) => ({ value, unit: "s" });
const KNOBS: HttpKnobs = { server_idle_close: s(65), server_idle_sweep_interval: s(1), server_retry_after: s(2) };

/** This function opens a keep-alive connection, and it records its close. */
const open = async (port: number): Promise<{ readonly socket: Socket; readonly closed: () => boolean }> => {
  const socket = connect({ host: HOST, port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  let closed = false;
  socket.on("error", () => {});
  socket.on("close", () => (closed = true));
  return { socket, closed: () => closed };
};

/** This function sends one request on a connection, and it gives the text of the answer. */
const request = (socket: Socket): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    const take = (chunk: Buffer): void => {
      text += String(chunk);
      if (!text.includes("served")) return;
      socket.off("data", take);
      resolve(text);
    };
    socket.on("data", take);
    socket.write("GET / HTTP/1.1\r\nHost: test\r\n\r\n");
  });

describe("the HTTP transport with a successor", () => {
  it("answers each request on an open connection after the stop of the intake, and the drain waits for each open connection", async () => {
    const channel = new FakeChannel();
    // the front server does the part of the holder in this process
    const front = createNetServer({ pauseOnConnect: true }, (socket) => {
      channel.emit("message", { kind: HANDOVER_KIND, type: "socket", listener: "web" }, socket);
    });
    await new Promise<void>((resolve) => front.listen(0, HOST, resolve));
    const clock = fakeClock();
    const transport = httpTransport(createServer(), KNOBS, { listen: heldListen("web", channel), handover: true, clock });
    await transport.start(new AbortController().signal, detachedLifecycle());
    transport.mount(async (_req, res) => {
      res.end("served");
      return true;
    });
    const port = (front.address() as AddressInfo).port;
    const busy = await open(port);
    const idle = await open(port);
    try {
      expect((await request(busy.socket)).toLowerCase()).toContain("connection: keep-alive");
      expect(await request(idle.socket)).toMatch(/^HTTP\/1\.1 200/);
      transport.stopIntake();
      const later = await request(busy.socket);
      expect(later).toMatch(/^HTTP\/1\.1 200/);
      expect(later.toLowerCase()).toContain("connection: close");
      await until(busy.closed, "the close of the connection after its answer");
      let drained = false;
      const drain = Promise.resolve(transport.drain(60_000, new AbortController().signal)).then(() => (drained = true));
      // no sweep closes the idle connection: a request that the client sends at that time does not get a reset
      await clock.advance(5000);
      await sleep(20);
      expect([idle.closed(), drained]).toEqual([false, false]);
      const last = await request(idle.socket);
      expect(last.toLowerCase()).toContain("connection: close");
      await until(idle.closed, "the close of the idle connection after its answer");
      await drain;
    } finally {
      busy.socket.destroy();
      idle.socket.destroy();
      front.close();
      await transport.close();
    }
  });
});
