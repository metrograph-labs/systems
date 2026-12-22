import type { Quantity } from "@mark1russell7/quantity";
import { utf8 } from "../bytes.ts";
import type { RetryKnobs } from "../client/core.ts";
import { retryProblems, timeProblems, wrapperTimerProblems, zeroProblems } from "../client/core.ts";
import type { Detector, Meeting } from "../client/meets.ts";
import { WHAT, immediate } from "../client/meets.ts";
import type { Operation } from "../operation.ts";
import type { WsClient, WsClientOptions, WsKnobs, WsReplies } from "../websocket/client.ts";
import { wsClientOn } from "../websocket/client.ts";
import type { WsConnection, WsFactory, WsListeners } from "../websocket/connection.ts";
import { HELD, addressProblems, heldKnobs, hostOf, portOf } from "./problems.ts";

/** This type is the part of the WebSocket of a browser that the factory uses. */
export interface PageSocket {
  binaryType: string;
  readonly protocol: string;
  readonly readyState: number;
  addEventListener(type: string, listener: (event: { readonly data?: unknown; readonly code?: number; readonly reason?: string }) => void): void;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** This type is the constructor of the WebSocket of a browser. A test gives its own. */
export type PageSocketConstructor = new (url: string, protocols: string[]) => PageSocket;

/** The ready state of a WebSocket that is open. */
const OPEN = 1;

/**
 * This function makes the connection factory of a WebSocket client over the WebSocket of the browser.
 * - A message comes as a `Uint8Array`. A text message is its UTF-8.
 * - A browser sends no ping frame, thus `ping()` throws.
 * - A browser has no `terminate()`. The factory sends a close frame, and the browser ends the connection in its own time.
 */
export const browserWs =
  (Socket?: PageSocketConstructor): WsFactory<Uint8Array> =>
  ({ url, protocols }): WsConnection<Uint8Array> => {
    const Made = Socket ?? (globalThis.WebSocket as unknown as PageSocketConstructor);
    const socket = new Made(url, [...protocols]);
    socket.binaryType = "arraybuffer";
    let listeners: WsListeners<Uint8Array> | null = null;
    const held: Array<(given: WsListeners<Uint8Array>) => void> = [];
    const deliver = (event: (given: WsListeners<Uint8Array>) => void): void => {
      if (listeners === null) held.push(event);
      else event(listeners);
    };
    socket.addEventListener("open", () => deliver((given) => given.open()));
    socket.addEventListener("message", ({ data }) => {
      if (typeof data === "string") deliver((given) => given.message(utf8(data), false));
      else deliver((given) => given.message(new Uint8Array(data as ArrayBuffer), true));
    });
    socket.addEventListener("close", ({ code, reason }) => deliver((given) => given.close(code ?? 1006, reason ?? "")));
    socket.addEventListener("error", () => deliver((given) => given.error(new Error("the WebSocket failed: a browser tells no cause"))));
    return {
      listen(given) {
        listeners = given;
        for (const event of held.splice(0)) event(given);
      },
      send(data, callback) {
        // a browser throws before the open, and drops a message after the close with no error
        const open = socket.readyState <= OPEN;
        if (open) socket.send(data);
        queueMicrotask(() => callback(open ? undefined : new Error("the WebSocket is closed")));
      },
      ping() {
        throw new Error("a browser cannot send a ping frame");
      },
      close: (code, reason) => socket.close(code, reason),
      terminate: () => socket.close(),
      // a browser tells no socket
      socket: undefined,
      get protocol() {
        return socket.protocol;
      },
    };
  };

/** These are the knobs of a WebSocket client that a page obeys. A browser sends no ping frame, thus the client has no heartbeat of ping frames. */
export interface BrowserWsKnobs extends RetryKnobs {
  /** This time bounds the open of a connection. */
  readonly connect_bound: Quantity;
  /** This time bounds each request until its reply. */
  readonly request_timeout: Quantity;
  /** This time bounds the close: the calls in flight, then the close handshake. */
  readonly close_bound: Quantity;
}

/** This spec is the declaration of one WebSocket client in a page. */
export interface BrowserWsSpec {
  /** This address is the address of the server, for example `wss://api.example.com/feed`. */
  readonly url: string;
  /** This identifier is the component in the corpus, or null. */
  readonly system: string | null;
  readonly knobs: BrowserWsKnobs;
  /** These names are the subprotocols that the client offers. */
  readonly protocols?: readonly string[] | undefined;
  /** These replies match a message of the server to its request. Without them, the client sends no request. */
  readonly replies?: WsReplies<Uint8Array> | undefined;
  /** These operations are the calls of the service, by name, with their idempotency. */
  readonly operations?: Readonly<Record<string, Operation>> | undefined;
}

/** These options make a client in a page. Without `create`, the client uses `browserWs`. */
export type BrowserWsOptions = Pick<WsClientOptions<Uint8Array>, "clock" | "record" | "random" | "create">;

/** A WebSocket client in a page is a client with no ping. A heartbeat of the protocol, as a request, stays possible. */
export type BrowserWsClient = Omit<WsClient<Uint8Array>, "ping">;

const OBEYED = ["connect_bound", "request_timeout", "retry_base", "retry_cap", "close_bound"] as const;
/** A browser gives a page no way to set these fields of the spec of ws. */
const HELD_FIELDS: Readonly<Record<string, string>> = {
  headers: "a browser sends no header of a page with the upgrade",
  heartbeatMisses: "a browser sends no ping frame",
};

/** This function gives the problems of a spec for a page. */
export const browserWsProblems = (name: string, spec: BrowserWsSpec): string[] => [
  ...addressProblems(name, "url", spec.url, ["ws:", "wss:"]),
  ...(spec.url.includes("#") ? [`${name}'s url has a fragment: a browser refuses it`] : []),
  ...Object.entries(HELD_FIELDS).flatMap(([field, why]) => (field in spec ? [`${name} takes no ${field}: ${why}`] : [])),
  ...heldKnobs(name, spec.knobs, OBEYED),
  ...timeProblems(name, spec.knobs),
  ...wrapperTimerProblems(name, spec.knobs, { connect_bound: "an open", request_timeout: "a call" }),
  ...zeroProblems(name, "the client", spec.knobs, { open: ["close_bound"] }),
  ...retryProblems(name, spec.knobs),
];

/** This function gives the manifestations that a WebSocket client in a page can meet. No detector finds a silent peer of an idle connection. */
export const browserWsMeetings = (name: string, knobs: Pick<WsKnobs, "request_timeout">): Meeting[] => {
  const call: Detector = {
    by: "request_timeout",
    within: knobs.request_timeout,
    situation: "in flight",
    effect: "the timer of the wrapper ends the call as indeterminate, and the connection stays",
  };
  const closed = (situation: "in flight" | "idle"): Detector =>
    immediate(situation, `the browser closes with code 1006, and ${name} connects again${situation === "idle" ? "" : ". The call is indeterminate"}`);
  return [
    { manifestation: "rst", what: WHAT.rst, detectors: [closed("in flight")] },
    { manifestation: "fin", what: WHAT.fin, detectors: [closed("in flight"), closed("idle")] },
    { manifestation: "blackhole", what: WHAT.blackhole, detectors: [call] },
    { manifestation: "freeze-host", what: WHAT["freeze-host"], detectors: [call] },
    { manifestation: "freeze-process", what: WHAT["freeze-process"], detectors: [call] },
    { manifestation: "app-stall", what: "the server holds its reply, for example in a slow handler", detectors: [call] },
  ];
};

/**
 * This function makes a WebSocket client in a page, a dependency of a service. Its generations, its backoff and its
 * outcomes are those of `wsClient`. The close of the page sends the close frame in the same task.
 */
export const browserWsClient = (name: string, spec: BrowserWsSpec, options: BrowserWsOptions = {}): BrowserWsClient => {
  const problems = browserWsProblems(name, spec);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const url = new URL(spec.url);
  const knobs: WsKnobs = {
    ...spec.knobs,
    heartbeat_interval: HELD,
    heartbeat_timeout: spec.knobs.request_timeout,
    keepalive_idle: HELD,
    max_connection_age: HELD,
    retrans_giveup_time: HELD,
  };
  const { ping: _ping, ...client } = Object.getOwnPropertyDescriptors(
    wsClientOn<Uint8Array>(
      name,
      { host: hostOf(url), port: portOf(url), system: spec.system, knobs, heartbeatMisses: 1, protocols: spec.protocols, replies: spec.replies, operations: spec.operations },
      { ...options, create: options.create ?? browserWs() },
      {
        url: url.href,
        knobs: ({ connect_bound, request_timeout, retry_base, retry_cap, close_bound }) => ({ connect_bound, request_timeout, retry_base, retry_cap, close_bound }),
        meets: browserWsMeetings,
        steps: ["local-state"],
      },
    ),
  );
  // the descriptors keep `status` a live value
  return Object.defineProperties({}, client) as BrowserWsClient;
};
