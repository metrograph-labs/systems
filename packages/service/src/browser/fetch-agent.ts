import type { AgentFactory, HttpAgent, HttpResponse } from "../http-client/connection.ts";
import { joinBytes } from "../bytes.ts";

/** This type is the part of the reader of a body that the agent uses. */
export interface BodyReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
  cancel(reason?: unknown): Promise<void>;
}

/** This type is the part of a `Response` of `fetch` that the agent uses. */
export interface FetchedResponse {
  readonly status: number;
  readonly headers: { forEach(each: (value: string, name: string) => void): void };
  readonly body: { getReader(): BodyReader } | null;
}

/** These are the options that the agent gives `fetch`. */
export interface FetchInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
  readonly signal: AbortSignal;
}

/** This type is the part of `fetch` that the agent uses. A test gives its own function. */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchedResponse>;

/** These options make an agent over `fetch`. */
export interface FetchAgentOptions {
  /** This text is the origin of each request, for example `https://api.example.com`. */
  readonly origin: string;
  /** These fields go with each call of `fetch`, for example `credentials` or `cache`. The agent sets the method, the headers, the body and the signal. */
  readonly init?: Readonly<Record<string, unknown>> | undefined;
  /** This function is the `fetch` of the agent. The default is the `fetch` of the platform. */
  readonly fetch?: FetchLike | undefined;
}

/** A browser sets these headers itself, and `fetch` refuses or drops them. */
const HELD_HEADERS: ReadonlySet<string> = new Set(["content-length", "host", "connection"]);

const asError = (reason: unknown): Error => (reason instanceof Error ? reason : new Error(String(reason)));

/** This function reads a whole body. The abort of the signal cancels the reader one time, and the read then rejects with the reason of the abort. */
const readBody = async (reader: BodyReader, signal: AbortSignal): Promise<Uint8Array> => {
  const parts: Uint8Array[] = [];
  let stop: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => {
      // the reader closes here, thus the browser frees the connection of the body
      reader.cancel(signal.reason).catch(() => {});
      reject(asError(signal.reason));
    };
  });
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const step = await Promise.race([reader.read(), aborted]);
      if (step.done) return joinBytes(parts);
      if (step.value !== undefined) parts.push(step.value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    // a promise that no reader awaits any more does not become an unhandled rejection
    aborted.catch(() => {});
  }
};

/**
 * This function makes the agent factory of an HTTP client over `fetch`.
 * - Each request has its own `AbortController`. `destroy()` aborts each open request, and the agent then takes no request.
 * - `fetch` tells no socket and no connect. Thus the request left the client at the call of `fetch`, and a failure after
 *   that is `indeterminate`.
 * - A browser hides its pool, thus `sockets()` gives an empty list.
 */
export const fetchAgent = (options: FetchAgentOptions): AgentFactory<Uint8Array> => {
  const origin = new URL(options.origin).origin;
  const call: FetchLike = options.fetch ?? ((url, init) => (globalThis.fetch as unknown as FetchLike)(url, init));
  return (): HttpAgent<Uint8Array> => {
    const open = new Set<AbortController>();
    let destroyed = false;
    const send = async (url: string, init: FetchInit): Promise<HttpResponse<Uint8Array>> => {
      const given = await call(url, init);
      const headers: Record<string, string> = {};
      given.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      const body = given.body === null ? new Uint8Array(0) : await readBody(given.body.getReader(), init.signal);
      return { status: given.status, headers, body };
    };
    return {
      request(request, events) {
        const refuse = (text: string) => ({ response: Promise.reject<HttpResponse<Uint8Array>>(new Error(text)), abort: () => {} });
        if (destroyed) return refuse("the agent is destroyed: the request did not leave the page");
        // a path such as "//host/x" is not a path of the origin
        if (!request.path.startsWith("/") || request.path.startsWith("//")) return refuse(`${request.path} is not a path of ${origin}`);
        const controller = new AbortController();
        open.add(controller);
        const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !HELD_HEADERS.has(name.toLowerCase())));
        const response = send(`${origin}${request.path}`, {
          ...options.init,
          method: request.method,
          headers,
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: controller.signal,
        }).finally(() => open.delete(controller));
        events.left();
        return { response, abort: (error) => controller.abort(error) };
      },
      sockets: () => [],
      destroy() {
        destroyed = true;
        for (const controller of [...open]) controller.abort(new DOMException("The page closed the client.", "AbortError"));
      },
    };
  };
};
