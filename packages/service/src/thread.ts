// @mark1russell7/service/thread: one worker thread with typed jobs. A service has one event loop, so a job of 500 ms on
// it stops each answer for 500 ms. A job in a thread stops only the other jobs of that thread.
//
// `JobThread` is the side of the main thread, and `serveThread` is the side of the worker. The entry loads only
// node:worker_threads and the text of an error. `threadTelemetry` of the entry `/otel` gives the spans and the metrics.

import { errorMessage } from "@mark1russell7/text";
import { parentPort, Worker } from "node:worker_threads";

/** This number is the default time limit of a job, in milliseconds. */
export const JOB_LIMIT_MS = 60_000;

/** This number is the count of stops in sequence, with no answer between them, before the thread rests. */
export const MOST_FAILS = 3;

/** This number is the default rest of a thread after `MOST_FAILS` stops, in milliseconds. */
export const REST_MS = 60_000;

/** This time bounds the end of the work of a thread at `stop()`, in milliseconds. */
const STOP_MS = 2_000;

/** This type is the level of a line of a thread. */
export type ThreadLogLevel = "info" | "warn" | "error";

/** This function writes one line of a thread to the log of the service. */
export type ThreadLog = (line: string, level?: ThreadLogLevel) => void;

/** This type tells why a thread stopped when no caller asked for it. */
export type ThreadStopReason = "time limit" | "error" | "exit";

/** This record names one job of one thread. Each name has few values, so a metric can have it. */
export interface ThreadJobFacts {
  readonly thread: string;
  readonly job: string;
}

/** These headers take the trace of a caller to its job, for example `traceparent`. */
export type ThreadHeaders = Readonly<Record<string, string>>;

/**
 * These functions observe a thread. `threadTelemetry()` of `@mark1russell7/service/otel` gives all of them. The main side
 * uses the first three functions, and the worker side uses `serve`.
 */
export interface ThreadTelemetry {
  /** This function does one call of a job. It gives `send` the headers of the trace, and it gives the answer of `send`. */
  readonly call: <T>(facts: ThreadJobFacts, send: (headers: ThreadHeaders) => Promise<T>) => Promise<T>;
  /** This function gets each stop of a thread that no caller asked for. */
  readonly stopped: (facts: { readonly thread: string; readonly reason: ThreadStopReason }) => void;
  /** This function gets each job that the caller did on the main thread. */
  readonly fellBack: (facts: ThreadJobFacts) => void;
  /** This function does one job in the worker, in the trace of the headers of its caller. */
  readonly serve: <T>(job: string, headers: ThreadHeaders, work: () => T) => T;
}

/** This record is an error as data. A clone of an error loses its code, so the threads send this record. */
export interface ErrorRecord {
  readonly name: string;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** This error tells that a thread did not do a job: it is not up, it stopped, or the service stops. A new try can pass. */
export class ThreadUnavailableError extends Error {
  readonly code = "unavailable";
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "ThreadUnavailableError";
  }
}

type ToThread =
  | { readonly kind: "call"; readonly id: number; readonly name: string; readonly job: unknown; readonly headers: ThreadHeaders }
  | { readonly kind: "tell"; readonly note: unknown }
  | { readonly kind: "stop" };

type FromThread =
  | { readonly kind: "log"; readonly line: string; readonly level: ThreadLogLevel }
  | { readonly kind: "value"; readonly id: number; readonly value: unknown }
  | { readonly kind: "error"; readonly id: number; readonly error: ErrorRecord };

const isPlain = (value: unknown): boolean =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean" || (Array.isArray(value) && value.every(isPlain));

/** This function gives an error as data: its name, its message and its plain fields, for example `code` and `retryable`. */
export const errorRecord = (error: unknown): ErrorRecord => {
  if (!(error instanceof Error)) return { name: "Error", message: errorMessage(error), fields: {} };
  const fields = Object.fromEntries(Object.entries(error).filter(([key, value]) => key !== "name" && key !== "message" && isPlain(value)));
  return { name: error.name, message: error.message, fields };
};

/** This function gives an error with the name, the message and the fields of a record. It does not give the class again. */
export const errorOfRecord = (record: ErrorRecord): Error => Object.assign(new Error(record.message), record.fields, { name: record.name });

/** These options make the main side of a thread. */
export interface JobThreadOptions {
  /** This name is in the log and the telemetry, for example `reads`. */
  readonly name: string;
  /** This address is the module of the thread. The module calls `serveThread`. */
  readonly module: URL;
  /** This function gives the start data of the thread. A thread that starts again gets new data. */
  readonly data: () => unknown;
  readonly log: ThreadLog;
  /** This time limits one job. The default is `JOB_LIMIT_MS`. */
  readonly limitMs?: number | undefined;
  /** This time is the rest after `MOST_FAILS` stops. The default is `REST_MS`. */
  readonly restMs?: number | undefined;
  /** This noun names the program in the texts, for example `site`. The default is `service`. */
  readonly owner?: string | undefined;
  /** This name is the name of the thread in a debugger and in a profile. The default is `name`. */
  readonly workerName?: string | undefined;
  /** This function makes the error of a job that the thread did not do. The default makes a `ThreadUnavailableError`. */
  readonly unavailable?: ((message: string) => Error) | undefined;
  /** This function makes the error of a job from its record. Give it to get the classes of a program again. The default is `errorOfRecord`. */
  readonly errorOf?: ((record: ErrorRecord) => Error) | undefined;
  /** These functions observe the thread. Without them, the thread has no telemetry. */
  readonly telemetry?: Pick<ThreadTelemetry, "call" | "stopped" | "fellBack"> | undefined;
}

interface Waiting {
  readonly name: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/**
 * This class is the main side of one worker thread.
 *
 * - The thread gets the jobs and the notes in the order of the sends.
 * - A job has a time limit. At the limit the thread stops, and each job that waits gets the error `unavailable`.
 * - A thread that stops starts again with the next job. After `MOST_FAILS` stops in sequence, it rests for `restMs`.
 *   In that time `up` is false, and the caller does the job on the main thread.
 */
export class JobThread {
  private worker: Worker | undefined;
  private readonly waiting = new Map<number, Waiting>();
  private readonly options: JobThreadOptions;
  private readonly owner: string;
  private nextId = 0;
  private fails = 0;
  private restUntil = 0;
  private stopped = false;

  constructor(options: JobThreadOptions) {
    this.options = options;
    this.owner = options.owner ?? "service";
  }

  /** This value is true when the thread takes a job. It is false after the stop, and in the rest after `MOST_FAILS` stops. */
  get up(): boolean {
    return !this.stopped && performance.now() >= this.restUntil;
  }

  /** This value is the number of jobs that wait for their answer. */
  get pending(): number {
    return this.waiting.size;
  }

  /** This method starts the thread before its first job. */
  start(): void {
    if (this.up) this.live();
  }

  /** This method sends a note. A thread that does not run gets no note: its start data has the state of that time. */
  tell(note: unknown): void {
    this.worker?.postMessage({ kind: "tell", note } satisfies ToThread);
  }

  /** This method counts a job that the caller does on the main thread. */
  fellBack(job: string): void {
    this.options.telemetry?.fellBack({ thread: this.options.name, job });
  }

  /**
   * This method sends one job and gives its answer. `name` is the name of the job in the telemetry. It has few values.
   * An abort of `signal` ends the wait. The thread still does the job, and the answer goes away.
   */
  call(name: string, job: unknown, signal?: AbortSignal): Promise<unknown> {
    const { telemetry } = this.options;
    if (telemetry === undefined) return this.send(name, job, {}, signal);
    return telemetry.call({ thread: this.options.name, job: name }, (headers) => this.send(name, job, headers, signal));
  }

  private send(name: string, job: unknown, headers: ThreadHeaders, signal: AbortSignal | undefined): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error(`The call of ${name} was aborted.`));
      if (!this.up) return reject(this.unavailable(`The thread ${this.options.name} of the ${this.owner} is not up. A new try can pass.`));
      const worker = this.live();
      const id = ++this.nextId;
      const limitMs = this.options.limitMs ?? JOB_LIMIT_MS;
      const timer = setTimeout(() => this.fail(worker, "time limit", `the job ${name} passed its limit of ${limitMs / 1000} s`), limitMs);
      timer.unref();
      const abort = (): void => end(() => reject(new Error(`The call of ${name} was aborted.`)));
      const end = (then: () => void): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.waiting.delete(id);
        this.hold();
        then();
      };
      // a job that cannot go through the clone throws here, so it does not stay in the list
      try {
        worker.postMessage({ kind: "call", id, name, job, headers } satisfies ToThread);
      } catch (error) {
        clearTimeout(timer);
        return reject(error instanceof Error ? error : new Error(errorMessage(error)));
      }
      this.waiting.set(id, { name, resolve: (value) => end(() => resolve(value)), reject: (error) => end(() => reject(error)) });
      signal?.addEventListener("abort", abort, { once: true });
      this.hold();
    });
  }

  private unavailable(message: string): Error {
    return this.options.unavailable?.(message) ?? new ThreadUnavailableError(message);
  }

  // a thread with a job keeps the process alive, and a thread with no job does not
  private hold(): void {
    if (this.waiting.size > 0) this.worker?.ref();
    else this.worker?.unref();
  }

  private live(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.options.module, { workerData: this.options.data(), name: this.options.workerName ?? this.options.name });
    worker.on("message", (message: FromThread) => {
      if (message.kind === "log") return this.options.log(message.line, message.level);
      this.fails = 0;
      const job = this.waiting.get(message.id);
      if (message.kind === "value") job?.resolve(message.value);
      else job?.reject((this.options.errorOf ?? errorOfRecord)(message.error));
    });
    worker.on("error", (error) => this.fail(worker, "error", errorMessage(error)));
    worker.on("exit", (code) => this.fail(worker, "exit", `it ended with the code ${code}`));
    this.worker = worker;
    this.hold();
    return worker;
  }

  private fail(worker: Worker, reason: ThreadStopReason, text: string): void {
    // the stop by a caller, and the second event of one stop, change nothing
    if (this.worker !== worker || this.stopped) return;
    this.worker = undefined;
    this.fails += 1;
    const rest = this.fails >= MOST_FAILS;
    if (rest) {
      this.fails = 0;
      this.restUntil = performance.now() + (this.options.restMs ?? REST_MS);
    }
    this.options.telemetry?.stopped({ thread: this.options.name, reason });
    const next = rest ? "It rests, and the main thread does its jobs." : "It starts again with the next job.";
    this.options.log(`The thread ${this.options.name} of the ${this.owner} stopped: ${text}. ${this.waiting.size} of its jobs get the error "unavailable". ${next}`, "error");
    void worker.terminate();
    for (const job of [...this.waiting.values()]) job.reject(this.unavailable(`The thread of the ${this.owner} that did ${job.name} stopped: ${text}. A new try can pass.`));
  }

  /** This method stops the thread. The thread gets a short time to end its work, for example to send its telemetry. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const worker = this.worker;
    this.worker = undefined;
    for (const job of [...this.waiting.values()]) job.reject(this.unavailable(`The ${this.owner} stops. A new try can pass.`));
    if (!worker) return;
    const ended = new Promise<void>((done) => worker.once("exit", () => done()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((done) => (timer = setTimeout(done, STOP_MS)));
    worker.postMessage({ kind: "stop" } satisfies ToThread);
    await Promise.race([ended, limit]);
    clearTimeout(timer);
    await worker.terminate();
  }
}

/** These functions are the work of a thread. */
export interface ThreadWork {
  /** This function does one job. */
  readonly call: (job: unknown) => unknown;
  /** This function gets each note. */
  readonly tell?: ((note: unknown) => void) | undefined;
  /** This function ends the work of the thread at the stop, for example its telemetry. */
  readonly stop?: (() => Promise<void> | void) | undefined;
}

/** These options change the worker side of a thread. */
export interface ServeThreadOptions {
  /** This function does each job in the trace of its caller. Without it, a job has no span. */
  readonly telemetry?: Pick<ThreadTelemetry, "serve"> | undefined;
}

/** This function is the log of a worker thread. The main thread writes each line into the log of the service. */
export const threadLog: ThreadLog = (line, level = "info") => parentPort?.postMessage({ kind: "log", line, level } satisfies FromThread);

/** This function serves the jobs of this worker thread. It gives each job to `work.call`, and it sends the answer or the error. */
export const serveThread = (work: ThreadWork, options: ServeThreadOptions = {}): void => {
  const port = parentPort;
  if (!port) throw new Error("serveThread runs only in a worker thread.");
  const serve: ThreadTelemetry["serve"] = options.telemetry?.serve ?? ((_job, _headers, run) => run());
  const answer = async (id: number, name: string, job: unknown, headers: ThreadHeaders): Promise<void> => {
    let message: FromThread;
    try {
      message = { kind: "value", id, value: await serve(name, headers, () => work.call(job)) };
    } catch (error) {
      message = { kind: "error", id, error: errorRecord(error) };
    }
    try {
      port.postMessage(message);
    } catch (error) {
      port.postMessage({ kind: "error", id, error: errorRecord(error) } satisfies FromThread);
    }
  };
  port.on("message", (message: ToThread) => {
    if (message.kind === "call") void answer(message.id, message.name, message.job, message.headers);
    else if (message.kind === "tell") work.tell?.(message.note);
    else
      void Promise.resolve(work.stop?.())
        .catch(() => undefined)
        .then(() => port.close());
  });
};
