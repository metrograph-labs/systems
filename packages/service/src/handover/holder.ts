import { createServer, type AddressInfo, type ListenOptions, type Server, type Socket } from "node:net";
import { backoffDelay, doublingBackoff, type Backoff } from "../backoff.ts";
import type { Cancel, Clock } from "../clock.ts";
import { realClock } from "../clock.ts";
import { HANDOVER_KIND, isHandoverMessage, type HandoverMessage } from "./protocol.ts";

/**
 * A worker channel is the part of a child process that the holder uses. A `ChildProcess` of
 * `fork()` is a worker channel.
 */
export interface WorkerChannel {
  readonly pid?: number | undefined;
  send(message: HandoverMessage, handle?: Socket, callback?: (error: Error | null) => void): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  kill(): boolean;
}

/** These options make a port holder. Each time is in milliseconds on the clock. */
export interface PortHolderOptions {
  /** These are the listeners of the holder, by name. A worker gets the sockets of a listener through `heldListen(name)`. */
  readonly listeners: Readonly<Record<string, ListenOptions>>;
  /** This function starts one worker, for example `() => fork(file, args)`. Each call starts a new process with the code on the disk. */
  readonly spawn: () => WorkerChannel;
  /** This time is the most time from the start of a worker to its ready message. After it, the holder ends the worker. */
  readonly readyWithin: number;
  /** This time is the most time from the stop message to the exit of a worker. After it, the holder ends the worker. */
  readonly stopWithin: number;
  /** This count is the most sockets that wait while no worker is ready. The holder closes each socket after it. The default is 512. */
  readonly queueLimit?: number | undefined;
  /** This backoff gives the delay before each new start of a worker after an exit. The default doubles from 1 s up to 30 s. */
  readonly restart?: Backoff | undefined;
  readonly clock?: Clock | undefined;
  /** This function receives each event of the holder. An error of it does not stop the holder. */
  readonly onEvent?: ((event: HolderEvent) => void) | undefined;
}

/** A holder event tells one change of the holder or of a worker. */
export type HolderEvent =
  | { readonly type: "listening"; readonly addresses: Readonly<Record<string, AddressInfo>> }
  | { readonly type: "started"; readonly pid: number | undefined }
  | { readonly type: "ready"; readonly pid: number | undefined; readonly ms: number }
  | { readonly type: "swapped"; readonly from: number | undefined; readonly to: number | undefined; readonly reason: string; readonly ms: number }
  | { readonly type: "swap-failed"; readonly reason: string; readonly problem: string }
  | { readonly type: "exit"; readonly pid: number | undefined; readonly code: number | null; readonly signal: string | null; readonly expected: boolean }
  | { readonly type: "restart"; readonly attempt: number; readonly delay: number }
  | { readonly type: "ended"; readonly pid: number | undefined; readonly why: "not ready" | "no exit after stop" }
  | { readonly type: "queue-full"; readonly listener: string };

/** A swap outcome tells if a new worker took the new connections. */
export type SwapOutcome =
  | { readonly swapped: true; readonly from: number | undefined; readonly to: number | undefined; readonly ms: number }
  | { readonly swapped: false; readonly problem: string };

/** A port holder keeps the listeners of a service across the swap of its worker process. */
export interface PortHolder {
  /** This method opens each listener and starts the first worker. It ends when the listeners are open. */
  start(): Promise<void>;
  /**
   * This method starts a new worker. When the new worker is ready, it gets each new connection, and the old
   * worker gets the stop message. A second call during a swap gives the same promise.
   */
  swap(reason?: string): Promise<SwapOutcome>;
  /** This method closes the listeners and stops each worker. */
  stop(): Promise<void>;
  /** This value is the process ID of the worker that gets the new connections. */
  readonly live: number | undefined;
  /** This count is the number of sockets that wait for a ready worker. */
  readonly waiting: number;
  /** This method gives the address of each open listener, by name. */
  addresses(): Readonly<Record<string, AddressInfo>>;
}

type WorkerState = "starting" | "ready" | "stopping" | "gone";

interface Worker {
  readonly channel: WorkerChannel;
  readonly started: number;
  state: WorkerState;
  readonly ready: Promise<boolean>;
  readonly exited: Promise<void>;
}

const message = (type: "stop" | "alone"): HandoverMessage => ({ kind: HANDOVER_KIND, type });

/**
 * This function makes a port holder. The holder process keeps each port open, and it gives each accepted
 * socket to the live worker, with the IPC channel of the worker. The worker thus sees the real address of each
 * client.
 *
 * A swap starts the new worker first, and it stops the old worker only after the new one is ready.
 * Thus a restart of the worker refuses no connection. The holder reads no byte of a socket (`pauseOnConnect`).
 * After an exit of the live worker, the holder starts a new worker with a backoff. The sockets wait in the meantime.
 */
export const portHolder = (options: PortHolderOptions): PortHolder => {
  const clock = options.clock ?? realClock;
  const queueLimit = options.queueLimit ?? 512;
  const restart = options.restart ?? doublingBackoff(1000, 30_000);
  const servers = new Map<string, Server>();
  const queue: { readonly listener: string; readonly socket: Socket }[] = [];
  const workers = new Set<Worker>();
  let live: Worker | undefined;
  let swapping: Promise<SwapOutcome> | null = null;
  let restarting = false;
  let restartTimer: Cancel | null = null;
  let attempt = 0;
  let stopped = false;
  let everLive = false;

  const emit = (event: HolderEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // an error of the event hook does not stop the holder
    }
  };

  const give = (worker: Worker, listener: string, socket: Socket): void => {
    if (socket.destroyed) return;
    const sent = { kind: HANDOVER_KIND, type: "socket", listener } as const;
    try {
      worker.channel.send(sent, socket, (error) => {
        // a worker that went away: the socket waits for the next worker, when the holder still has it
        if (error !== null && !socket.destroyed) hold(listener, socket);
      });
    } catch {
      if (!socket.destroyed) hold(listener, socket);
    }
  };

  const hold = (listener: string, socket: Socket): void => {
    if (live !== undefined && live.state === "ready") {
      give(live, listener, socket);
      return;
    }
    if (queue.length >= queueLimit) {
      emit({ type: "queue-full", listener });
      socket.destroy();
      return;
    }
    // the holder does not read a paused socket, thus a socket stays here after its client closes it: the next worker reads the end
    queue.push({ listener, socket });
  };

  const flush = (): void => {
    if (live === undefined || live.state !== "ready") return;
    for (const entry of queue.splice(0)) give(live, entry.listener, entry.socket);
  };

  const after = (ms: number): { readonly done: Promise<void>; readonly cancel: Cancel } => {
    const timer: { cancel?: Cancel } = {};
    const done = new Promise<void>((resolve) => {
      timer.cancel = clock.after(ms, resolve);
    });
    return { done, cancel: () => timer.cancel?.() };
  };

  const spawnWorker = (): Worker => {
    const channel = options.spawn();
    // the executor of a promise runs at once, thus each resolve is set before the first event
    let settleReady: ((ok: boolean) => void) | undefined;
    const ready = new Promise<boolean>((resolve) => {
      settleReady = resolve;
    });
    let markExit: (() => void) | undefined;
    const exit = new Promise<void>((resolve) => {
      markExit = resolve;
    });
    const worker: Worker = { channel, started: clock.now(), state: "starting", ready, exited: exit };
    workers.add(worker);
    emit({ type: "started", pid: channel.pid });
    channel.on("message", (value) => {
      if (!isHandoverMessage(value)) return;
      if (value.type === "ready" && worker.state === "starting") {
        worker.state = "ready";
        emit({ type: "ready", pid: channel.pid, ms: clock.now() - worker.started });
        settleReady?.(true);
      }
      if (value.type === "swap" && worker === live) void swap(value.reason ?? "the worker asked");
    });
    channel.on("exit", (code, signal) => {
      const expected = worker.state === "stopping" || stopped;
      worker.state = "gone";
      workers.delete(worker);
      settleReady?.(false);
      markExit?.();
      emit({ type: "exit", pid: channel.pid, code, signal, expected });
      if (worker === live) {
        live = undefined;
        if (!stopped) scheduleRestart();
      }
    });
    return worker;
  };

  /** This function waits for the ready message of a worker. A worker that is not ready in time ends. */
  const awaitReady = async (worker: Worker): Promise<boolean> => {
    const timer = after(options.readyWithin);
    const ok = await Promise.race([worker.ready, timer.done.then(() => false)]);
    timer.cancel();
    if (!ok && worker.state !== "gone") {
      emit({ type: "ended", pid: worker.channel.pid, why: "not ready" });
      worker.state = "stopping";
      worker.channel.kill();
    }
    return ok;
  };

  /** This function stops a worker: the stop message, then the end of the process after `stopWithin`. */
  const stopWorker = async (worker: Worker): Promise<void> => {
    if (worker.state === "gone") return;
    worker.state = "stopping";
    try {
      worker.channel.send(message("stop"));
    } catch {
      // a channel that closed: the exit comes
    }
    const timer = after(options.stopWithin);
    const ended = await Promise.race([worker.exited.then(() => true), timer.done.then(() => false)]);
    timer.cancel();
    if (!ended) {
      emit({ type: "ended", pid: worker.channel.pid, why: "no exit after stop" });
      worker.channel.kill();
      await worker.exited;
    }
  };

  const tellAlone = (worker: Worker): void => {
    if (worker !== live || worker.state !== "ready") return;
    for (const other of workers) if (other !== worker) return;
    try {
      worker.channel.send(message("alone"));
    } catch {
      // a channel that closed: the exit comes
    }
  };

  const scheduleRestart = (): void => {
    if (stopped || restarting || swapping !== null) return;
    restarting = true;
    attempt += 1;
    const delay = attempt === 1 ? 0 : backoffDelay(restart, attempt - 1);
    // the first start of the holder is not a restart, but a new try after a first worker that failed is
    if (everLive || attempt > 1) emit({ type: "restart", attempt, delay });
    restartTimer = clock.after(delay, () => {
      restartTimer = null;
      void (async () => {
        const worker = spawnWorker();
        const ok = await awaitReady(worker);
        restarting = false;
        if (stopped) {
          await stopWorker(worker);
          return;
        }
        if (!ok) {
          scheduleRestart();
          return;
        }
        attempt = 0;
        everLive = true;
        live = worker;
        flush();
        tellAlone(worker);
      })();
    });
  };

  const swap = (reason = "asked"): Promise<SwapOutcome> => {
    if (swapping !== null) return swapping;
    if (stopped) return Promise.resolve({ swapped: false, problem: "the holder stopped" });
    const begun = clock.now();
    swapping = (async (): Promise<SwapOutcome> => {
      const next = spawnWorker();
      const ok = await awaitReady(next);
      if (!ok || stopped) {
        const problem = stopped ? "the holder stopped" : `the new worker was not ready in ${options.readyWithin} ms`;
        if (next.state !== "gone") await stopWorker(next);
        emit({ type: "swap-failed", reason, problem });
        return { swapped: false, problem };
      }
      // a restart after an exit waits for the end of the swap: the new worker replaces it
      restartTimer?.();
      restartTimer = null;
      restarting = false;
      attempt = 0;
      everLive = true;
      const old = live;
      live = next;
      flush();
      if (old !== undefined) await stopWorker(old);
      // each other worker that still runs ends too: only the live worker gets connections
      for (const other of [...workers]) if (other !== next) await stopWorker(other);
      tellAlone(next);
      const ms = clock.now() - begun;
      emit({ type: "swapped", from: old?.channel.pid, to: next.channel.pid, reason, ms });
      return { swapped: true, from: old?.channel.pid, to: next.channel.pid, ms };
    })().finally(() => {
      swapping = null;
      if (live === undefined && !stopped) scheduleRestart();
    });
    return swapping;
  };

  const listen = (name: string, given: ListenOptions): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const server = createServer({ pauseOnConnect: true }, (socket) => {
        socket.on("error", () => {});
        hold(name, socket);
      });
      const failed = (error: Error): void => reject(error);
      server.once("error", failed);
      server.listen(given, () => {
        server.off("error", failed);
        servers.set(name, server);
        resolve();
      });
    });

  const addresses = (): Readonly<Record<string, AddressInfo>> => {
    const out: Record<string, AddressInfo> = {};
    for (const [name, server] of servers) {
      const address = server.address();
      if (address !== null && typeof address === "object") out[name] = address;
    }
    return out;
  };

  return {
    async start() {
      if (servers.size > 0) throw new Error("the holder started already");
      try {
        for (const [name, given] of Object.entries(options.listeners)) await listen(name, given);
      } catch (error) {
        for (const server of servers.values()) server.close();
        servers.clear();
        throw error;
      }
      emit({ type: "listening", addresses: addresses() });
      scheduleRestart();
    },
    swap,
    async stop() {
      if (stopped) return;
      stopped = true;
      restartTimer?.();
      restartTimer = null;
      // the close of a server waits for its connections, thus the sockets that wait go first
      for (const entry of queue.splice(0)) entry.socket.destroy();
      const closed = Promise.all([...servers.values()].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      await swapping;
      await Promise.all([...workers].map((worker) => stopWorker(worker)));
      await closed;
    },
    get live() {
      return live?.channel.pid;
    },
    get waiting() {
      return queue.length;
    },
    addresses,
  };
};
