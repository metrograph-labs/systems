import { utf8 } from "../bytes.ts";
import type { ProcessPort } from "../process.ts";

/** This type is the part of a lifecycle tracker that the port reads. A tracker of `page-lifecycle-tracker` has this shape. */
export interface PageLifecycleSource {
  /** This method gives the state of the page: `active`, `passive`, `hidden`, `frozen` or `terminated`. */
  getState(): string;
  /** This method sends each transition to the listener, and gives the function that removes it. */
  subscribe(listener: (transition: { readonly to: string }) => void): () => void;
}

/** This type is the part of a window that the port listens to. */
export interface PageEvents {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

/** These options make the process port of a page. */
export interface PageProcessOptions {
  /** This window gives the errors that no code caught. The default is the global object of the page. */
  readonly window?: PageEvents | undefined;
  /** This function receives the exit code of the run. A page has no exit, thus the default does nothing. */
  readonly onExit?: ((code: number) => void) | undefined;
}

/** In these states, a page gets no more time. A page in the back/forward cache is `frozen`, and it can come back. */
const STOPPED: ReadonlySet<string> = new Set(["terminated", "frozen"]);

/** This function gives the error of an `error` event. A script of another origin gives no error, only a text. */
const errorOf = (event: unknown): unknown => {
  const { error, message } = event as { readonly error?: unknown; readonly message?: unknown };
  return error ?? new Error(typeof message === "string" && message !== "" ? message : "an error with no details");
};

/**
 * This function gives the process port of `run()` in a page.
 * - The page gives the runtime its stop when it closes, and when the browser freezes it. The runtime
 *   receives the stop as a `SIGTERM`. A page has no other signal and no process trigger.
 * - The page gets no time after that, thus the port is `immediate`: the runtime aborts the work in the same task.
 * - The option `uncaught` of `run()` receives the events `error` and `unhandledrejection` of the window.
 */
export const pageProcess = (lifecycle: PageLifecycleSource, options: PageProcessOptions = {}): ProcessPort => ({
  immediate: true,
  on(trigger, handler) {
    if (trigger !== "SIGTERM") return () => {};
    let live = true;
    let off: () => void = () => {};
    const stop = (): void => {
      if (!live) return;
      live = false;
      off();
      handler();
    };
    // a run that starts in a page that already stopped stops too
    if (STOPPED.has(lifecycle.getState())) queueMicrotask(stop);
    else off = lifecycle.subscribe(({ to }) => {
      if (STOPPED.has(to)) stop();
    });
    return () => {
      live = false;
      off();
    };
  },
  onUncaught(handler) {
    const target = options.window ?? (globalThis as unknown as PageEvents);
    const onError = (event: unknown): void => handler(errorOf(event), "uncaughtException");
    const onRejection = (event: unknown): void => handler((event as { readonly reason?: unknown }).reason, "unhandledRejection");
    target.addEventListener("error", onError);
    target.addEventListener("unhandledrejection", onRejection);
    return () => {
      target.removeEventListener("error", onError);
      target.removeEventListener("unhandledrejection", onRejection);
    };
  },
  exit(code) {
    options.onExit?.(code);
  },
});

/** The runs of a page are the runs of one service, one after the other. */
export interface PageRuns<T> {
  /** This promise is the latest run, or null before the first run of a page that starts frozen. */
  readonly current: Promise<T> | null;
  /** This count is the number of runs that started. */
  readonly count: number;
  /** This method starts no more runs. It does not stop the current run: its `shutdown()` does. */
  stop(): void;
}

/**
 * This function starts a run, and a new run each time that the page comes back from the back/forward cache. `start` makes a
 * new service each time, thus each run has its own root scope and its own resources. The old run stopped at the freeze.
 */
export const pageRuns = <T>(lifecycle: PageLifecycleSource, start: () => T | Promise<T>): PageRuns<T> => {
  let current: Promise<T> | null = null;
  let count = 0;
  let stopped = true;
  const begin = (): void => {
    stopped = false;
    count += 1;
    // a start that throws gives a run that rejects. The rejection stays visible: a page reports it as unhandled
    current = (async () => start())();
  };
  const off = lifecycle.subscribe(({ to }) => {
    if (STOPPED.has(to)) stopped = true;
    else if (stopped) begin();
  });
  if (!STOPPED.has(lifecycle.getState())) begin();
  return {
    get current() {
      return current;
    },
    get count() {
      return count;
    },
    stop: off,
  };
};

/** This count is the most bytes of the beacons of one page that a browser holds: 64 KiB, from the Fetch standard. */
export const BEACON_LIMIT: number = 64 * 1024;

/** This type is `navigator.sendBeacon`. False tells that the browser did not take the beacon. */
export type SendBeacon = (url: string, data: string | Uint8Array) => boolean;

/** These options send a beacon. */
export interface BeaconOptions {
  readonly send?: SendBeacon | undefined;
}

/**
 * This function sends the last record of a resource. The browser sends it after the page closes. It throws when the record is
 * larger than `BEACON_LIMIT`, and when the browser does not take it. Thus a close that loses its record is an
 * error of the run, not a silent loss.
 */
export const beacon = (url: string, data: string | Uint8Array, options: BeaconOptions = {}): void => {
  const size = typeof data === "string" ? utf8(data).byteLength : data.byteLength;
  if (size > BEACON_LIMIT) throw new RangeError(`the beacon has ${size} bytes, and a browser holds at most ${BEACON_LIMIT}`);
  const send: SendBeacon = options.send ?? ((to, body) => (globalThis.navigator as unknown as { sendBeacon: SendBeacon }).sendBeacon(to, body));
  if (!send(url, data)) throw new Error(`the browser did not take the beacon of ${size} bytes: its queue of ${BEACON_LIMIT} bytes is full`);
};
