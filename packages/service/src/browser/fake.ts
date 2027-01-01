import { utf8 } from "../bytes.ts";
import type { LifecycleEvent } from "../events.ts";
import type { FakeClock } from "../fakes.ts";
import { fakeClock } from "../fakes.ts";
import type { HttpClient } from "../http-client/client.ts";
import type { FetchInit, FetchLike, FetchedResponse } from "./fetch-agent.ts";
import { fetchAgent } from "./fetch-agent.ts";
import type { BrowserHttpOptions, BrowserHttpSpec } from "./http.ts";
import { browserHttpClient } from "./http.ts";
import type { PageEvents, PageLifecycleSource } from "./page.ts";
import type { PageSocket, PageSocketConstructor } from "./ws.ts";

/**
 * The fakes of a page for the tests of this package: a lifecycle, a window, a `fetch` and a WebSocket. The
 * package does not export them. The gate in the browsers tests the real ones.
 */

/** A fake page is a lifecycle source that the test moves, and a window that gets its errors. */
export interface FakePage extends PageLifecycleSource {
  readonly window: PageEvents;
  move(to: string): void;
  fire(type: string, event: unknown): void;
  /** These counts are the listeners that are registered, of the lifecycle and of the window. */
  readonly listeners: { readonly lifecycle: number; readonly window: number };
}

/** This function makes a fake page in the state `active`. */
export const fakePage = (first = "active"): FakePage => {
  let state = first;
  const listeners = new Set<(transition: { readonly to: string }) => void>();
  const events = new Map<string, Set<(event: unknown) => void>>();
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    move(to) {
      state = to;
      for (const listener of [...listeners]) listener({ to });
    },
    window: {
      addEventListener: (type, listener) => void events.set(type, (events.get(type) ?? new Set()).add(listener)),
      removeEventListener: (type, listener) => void events.get(type)?.delete(listener),
    },
    fire: (type, event) => {
      for (const listener of [...(events.get(type) ?? [])]) listener(event);
    },
    get listeners() {
      return { lifecycle: listeners.size, window: [...events.values()].reduce((sum, set) => sum + set.size, 0) };
    },
  };
};

/** One call of the fake `fetch`. `cancels` counts the closes of its body. */
export interface FetchCall {
  readonly url: string;
  readonly init: FetchInit;
  cancels: number;
}

/** The answer of the fake `fetch`: parts of a body, a body with no end, a failure, or no response. */
export type FetchAnswer = { readonly status?: number; readonly headers?: Record<string, string>; readonly parts?: readonly string[]; readonly open?: boolean } | Error | "silent";

/** This function makes a fake `fetch`. As the real one, it rejects with the reason of the signal, and it closes no body itself. */
export const fakeFetch = (answer: (call: FetchCall) => FetchAnswer): { readonly fetch: FetchLike; readonly calls: FetchCall[] } => {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: (url, init) =>
      new Promise<FetchedResponse>((resolve, reject) => {
        const call: FetchCall = { url, init, cancels: 0 };
        calls.push(call);
        if (init.signal.aborted) return reject(init.signal.reason as Error);
        init.signal.addEventListener("abort", () => reject(init.signal.reason as Error), { once: true });
        const given = answer(call);
        if (given === "silent") return;
        if (given instanceof Error) return reject(given);
        const parts = (given.parts ?? []).map(utf8);
        resolve({
          status: given.status ?? 200,
          headers: new Headers(given.headers ?? {}),
          body: {
            getReader: () => ({
              read: () => {
                const value = parts.shift();
                if (value !== undefined) return Promise.resolve({ done: false, value });
                return given.open === true ? new Promise(() => {}) : Promise.resolve({ done: true });
              },
              cancel: async () => void (call.cancels += 1),
            }),
          },
        });
      }),
  };
};

const ms = (value: number) => ({ value, unit: "ms" });

/** This declaration is the HTTP client of the tests. */
export const HTTP: BrowserHttpSpec = {
  origin: "https://api.test",
  system: null,
  knobs: { request_timeout: ms(800), close_bound: ms(300) },
  check: { method: "GET", path: "/health" },
};

/** An HTTP client over the fake `fetch`, with its clock, its events and the calls that it made. */
export interface HttpRig {
  readonly clock: FakeClock;
  readonly events: readonly LifecycleEvent[];
  readonly client: HttpClient<Uint8Array>;
  readonly stop: AbortController;
  readonly calls: readonly FetchCall[];
  /** This method gives the calls that are not the check. */
  work(): FetchCall[];
}

/** This function makes a client over the fake `fetch`. The check answers 200, and `answer` gives each other answer. */
export const http = (answer: (path: string) => FetchAnswer, spec: Partial<BrowserHttpSpec> = {}, more: Partial<BrowserHttpOptions> = {}): HttpRig => {
  const clock = fakeClock(1000);
  const events: LifecycleEvent[] = [];
  const fake = fakeFetch(({ url }) => (url.endsWith("/health") ? {} : answer(url.slice(HTTP.origin.length))));
  const create = fetchAgent({ origin: HTTP.origin, fetch: fake.fetch });
  const client = browserHttpClient("api", { ...HTTP, ...spec }, { clock, record: (event) => void events.push(event), create, ...more });
  const stop = new AbortController();
  return { clock, events, client, stop, calls: fake.calls, work: () => fake.calls.filter(({ url }) => !url.endsWith("/health")) };
};

/** A fake WebSocket of a browser, with the frames that the page sent. */
export interface FakeSocket extends PageSocket {
  readonly url: string;
  readonly protocols: readonly string[];
  readonly sent: (string | Uint8Array)[];
  readonly closes: { readonly code: number | undefined; readonly reason: string | undefined }[];
  emit(type: string, event?: { readonly data?: unknown; readonly code?: number; readonly reason?: string }): void;
}

/** This function makes the constructor of fake WebSockets. As in a browser, `open` comes in a later task. `opens` false makes a server with no answer. */
export const fakeSockets = (options: { readonly opens?: boolean } = {}): { readonly Socket: PageSocketConstructor; readonly sockets: FakeSocket[] } => {
  const sockets: FakeSocket[] = [];
  const Socket = function (this: unknown, url: string, protocols: string[]): PageSocket {
    const listeners = new Map<string, ((event: object) => void)[]>();
    let readyState = 0;
    const socket: FakeSocket = {
      url,
      protocols,
      binaryType: "blob",
      protocol: protocols[0] ?? "",
      get readyState() {
        return readyState;
      },
      sent: [],
      closes: [],
      addEventListener: (type, listener) => void listeners.set(type, [...(listeners.get(type) ?? []), listener as (event: object) => void]),
      send: (data) => {
        if (readyState === 0) throw new DOMException("still connecting", "InvalidStateError");
        if (readyState === 1) socket.sent.push(data);
      },
      close: (code, reason) => {
        if (readyState >= 2) return;
        readyState = 2;
        socket.closes.push({ code, reason });
      },
      emit: (type, event = {}) => {
        if (type === "open") readyState = 1;
        if (type === "close") readyState = 3;
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
    };
    sockets.push(socket);
    if (options.opens !== false) queueMicrotask(() => socket.emit("open"));
    return socket;
  } as unknown as PageSocketConstructor;
  return { Socket, sockets };
};
