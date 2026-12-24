import type { Machine } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_TIMER_EARLY, nodeTimerLateness } from "./http/timers.ts";

/**
 * This module holds the machine document of the HTTP/2 session manager of `@connectrpc/connect-node` 2.3.2 on Node. A
 * transport of connect-node on HTTP/2 has one manager for each origin. Each fact comes from the published tarball. The
 * sources give the file and the line.
 */

/** This text is the file of the manager, at its version. */
const AT = "@connectrpc/connect-node 2.3.2 dist/esm/http2-session-manager.js";

/** These are the states with a ready session. */
const READY = ["idle", "open", "verifying"] as const;

/** These are all the states: the values of the function `state()`. */
const STATES = ["closed", "connecting", ...READY, "error"] as const;

/**
 * This document is one `Http2SessionManager` of `@connectrpc/connect-node` 2.3.2.
 *
 * - A request in `closed` or `error` opens a connection. Each request during the connect waits for the same connection.
 * - At the defaults the manager sends no PING, because `pingIntervalMs` has no limit.
 * - With a value of `pingIntervalMs`, a PING goes out while a stream is open. After a longer pause, a request first makes
 *   a check of the session with one PING.
 * - A GOAWAY does not change the state while a stream is open. The next request opens a new connection, and the
 *   streams of the old session end on that session.
 * - An error with the code `canceled` gives `closed`. Each other error gives `error`.
 * - `abort()` has two faults in this version. The end of the connect that it stopped sets the state again, also when a new
 *   connect started after it (`cn.stale-connect`). That new connect then has no listener, and its request has no end. And an
 *   abort in `verifying` opens a new connection (`cn.verify-failed`).
 */
export const CONNECT_NODE_SESSION: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "connect-node-session",
  title: "The HTTP/2 session manager of @connectrpc/connect-node 2.3.2 on Node: the connect, the open streams, the check of a session and the abort",
  layer: "driver",
  version: "2.3.2",
  conditions: { "@connectrpc/connect-node": "2.3.2", node: "24.21.0" },
  sources: [
    { ref: `${AT}:62-70 state(): verifying, open or idle for a ready session, or the name of the state`, rung: "implemented" },
    { ref: `${AT}:87-93 the defaults: pingIntervalMs has no limit, pingTimeoutMs 15 s, pingIdleConnection false, idleConnectionTimeoutMs 15 min, connectTimeoutMs 20 s`, rung: "implemented" },
    { ref: `${AT}:118-142 request(): gotoReady, then the stream, and a new attempt when the session is closed or destroyed`, rung: "implemented" },
    { ref: `${AT}:162-170 abort(): it stops the connect or destroys the session, also each session that a GOAWAY ends, then sets closed or error`, rung: "implemented" },
    { ref: `${AT}:171-200 gotoReady(): a connect in closed or error, or after a GOAWAY or the end of the session; a check when requiresVerify() is true; then a wait for the connect`, rung: "implemented" },
    { ref: `${AT}:201-242 setState(): the exit of the old state, and the listeners of the new one. The end of a connect sets the state with no look at the present state`, rung: "implemented" },
    { ref: `${AT}:243-262 verify(): a check that fails opens a new connection with no look at the present state`, rung: "implemented" },
    { ref: `${AT}:275-279 closedOrError(): the code canceled gives closed, each other reason gives error`, rung: "implemented" },
    { ref: `${AT}:280-321 connect(): the timer of the connect, its listeners, its abort, and the exit that removes the listeners`, rung: "implemented" },
    { ref: `${AT}:354-357 requiresVerify(): no byte came for longer than pingIntervalMs; :363-382 registerRequest(): the count of the streams, and the idle timer; :396-417 the PING of a check`, rung: "implemented" },
    { ref: `${AT}:436-477 the PING while a stream is open or with pingIdleConnection, and its time limit, which destroys the session`, rung: "implemented" },
    { ref: `${AT}:484-496 the idle timer closes the session. A GOAWAY with NO_ERROR and no stream destroys it with the code canceled, and each other GOAWAY marks it for a new connection`, rung: "implemented" },
  ],
  states: {
    closed: { initial: true, note: "no connection yet, or an end with no error, or an error with the code canceled" },
    connecting: { note: "the connect of the session is in progress" },
    idle: { note: "the session is ready with no stream" },
    open: { note: "the session is ready with one stream or more" },
    verifying: { note: "a PING of a check is in flight, before the request that asked for it" },
    error: { note: "the connect or the session ended with an error. The next request opens a new connection" },
  },
  events: {
    "app.request": { kind: "app", note: "request() or connect() of the application, at the start of gotoReady()" },
    "app.abort": { kind: "app", note: "abort() of the application" },
    "socket.connect": { kind: "local", note: "the event connect of the HTTP/2 session" },
    "connect.error": { kind: "local", note: "the event error of the HTTP/2 session before its event connect" },
    "connect.aborted": { kind: "local", note: "the promise of a connect that abort() stopped ends. It comes after the task of abort()" },
    "timer.connect": { kind: "timer", note: "no connection came in connectTimeoutMs" },
    "stream.open": { kind: "local", note: "registerRequest(): a new stream of the session" },
    "stream.close": { kind: "local", note: "the event close of a stream of the session" },
    "rx.goaway": { kind: "rx", note: "the event goaway of the session" },
    "rx.ping-ack": { kind: "rx", note: "the ACK of the PING of a check" },
    "verify.failed": { kind: "local", note: "the session ended during a check" },
    "socket.close": { kind: "local", note: "the event close of the session with no error" },
    "socket.error": { kind: "local", note: "the event error of the ready session" },
    "timer.ping-timeout": { kind: "timer", note: "no ACK came for a PING in pingTimeoutMs" },
    "timer.idle": { kind: "timer", note: "the session had no stream for idleConnectionTimeoutMs" },
  },
  knobs: {
    connect_timeout: { key: "connectTimeoutMs", scope: "client", unit: "ms", default: 20_000, note: "an option of the manager and of the transport: the time limit of the connect" },
    ping_interval: {
      key: "pingIntervalMs",
      scope: "client",
      unit: "ms",
      default: 0,
      off: 0,
      note: "the default is a number with no limit, thus the manager sends no PING and makes no check. 0 here is that state: off",
    },
    ping_timeout: { key: "pingTimeoutMs", scope: "client", unit: "ms", default: 15_000, note: "the time limit of each PING" },
    ping_idle_connection: { key: "pingIdleConnection", scope: "client", unit: null, default: 0, note: "1 sends the PINGs with no open stream too" },
    idle_connection_timeout: { key: "idleConnectionTimeoutMs", scope: "client", unit: "ms", default: 900_000, note: "the time with no stream before the manager closes the session" },
    hz: { key: "CONFIG_HZ", scope: "global", unit: "Hz", default: null, note: "the HZ of the kernel, for the step of the coarse loop clock of libuv (http/timers.ts)" },
  },
  timers: {
    connect: {
      duration: { expr: "connect_timeout", unit: "ms" },
      lateness: nodeTimerLateness("connect_timeout"),
      early: NODE_TIMER_EARLY,
      arms: ["app.request"],
      cancels: ["socket.connect", "connect.error", "app.abort"],
      fires: "timer.connect",
      note: "only a request that opens a connection arms it",
    },
    "ping-timeout": {
      duration: { expr: "ping_timeout", unit: "ms" },
      lateness: nodeTimerLateness("ping_timeout"),
      early: NODE_TIMER_EARLY,
      arms: ["app.request"],
      cancels: ["rx.ping-ack", "socket.close", "socket.error", "app.abort"],
      fires: "timer.ping-timeout",
      note: "the PING of a check arms it, and each PING of an open session arms it too",
    },
    idle: {
      duration: { expr: "idle_connection_timeout", unit: "ms" },
      lateness: nodeTimerLateness("idle_connection_timeout"),
      early: NODE_TIMER_EARLY,
      arms: ["socket.connect", "stream.close"],
      cancels: ["stream.open", "socket.close", "socket.error", "app.abort"],
      fires: "timer.idle",
      note: "the close of the last stream arms it. A check of the session does not stop it",
    },
  },
  transitions: [
    { id: "cn.connect", from: ["closed", "error"], on: "app.request", to: "connecting", source: `${AT}:182-184` },
    { id: "cn.reconnect", from: ["idle", "open"], on: "app.request", to: "connecting", guard: "a GOAWAY came, or the session is closed or destroyed", source: `${AT}:172-177` },
    { id: "cn.verify", from: ["idle", "open"], on: "app.request", to: "verifying", guard: "no byte came for longer than pingIntervalMs", source: `${AT}:178-180, :243-262, :354-357` },
    ...(["connecting", ...READY] as const).map((state) => ({ id: `cn.request.${state}`, from: state, on: "app.request", to: state, source: `${AT}:171-200`, note: "the request uses the connection of the manager" })),
    { id: "cn.connected", from: "connecting", on: "socket.connect", to: "idle", source: `${AT}:217-219, :291-294` },
    { id: "cn.connect-failed", from: "connecting", on: "connect.error", to: "error", source: `${AT}:228-230, :295-298` },
    { id: "cn.connect-timeout", from: "connecting", on: "timer.connect", to: "error", timer: "connect", source: `${AT}:288, :304-312` },
    { id: "cn.stream", from: ["idle", "open"], on: "stream.open", to: "open", source: `${AT}:363-369` },
    { id: "cn.stream-end", from: "open", on: "stream.close", to: "open", guard: "a different stream is open", source: `${AT}:374-381` },
    { id: "cn.last-stream-end", from: "open", on: "stream.close", to: "idle", guard: "no stream is open", source: `${AT}:374-381` },
    { id: "cn.stream-verifying", from: "verifying", on: ["stream.open", "stream.close"], to: "verifying", source: `${AT}:62-68` },
    ...READY.map((state) => ({ id: `cn.goaway.${state}`, from: state, on: "rx.goaway", to: state, source: `${AT}:172-177, :204-214, :488-506`, note: "the streams end on this session, and the next request opens a new connection" })),
    { id: "cn.goaway-closed", from: ["idle", "verifying"], on: "rx.goaway", to: "closed", guard: "the code NO_ERROR, and no stream is open", source: `${AT}:275-279, :489-496` },
    { id: "cn.verified", from: "verifying", on: "rx.ping-ack", to: "idle", guard: "no stream is open", source: `${AT}:249-252, :407-413` },
    { id: "cn.verified-open", from: "verifying", on: "rx.ping-ack", to: "open", guard: "a stream is open", source: `${AT}:249-252, :407-413` },
    {
      id: "cn.verify-failed",
      from: ["closed", "error"],
      on: "verify.failed",
      to: "connecting",
      source: `${AT}:253-254, :404-415`,
      note: "the end of the session set closed or error before. After abort(), this step is a fault: the request that abort() ended gets a new connection",
    },
    { id: "cn.idle", from: ["idle", "verifying"], on: "timer.idle", to: "closed", timer: "idle", source: `${AT}:87-93, :347, :481-487` },
    { id: "cn.ended", from: [...READY], on: "socket.close", to: "closed", source: `${AT}:233` },
    { id: "cn.failed", from: [...READY], on: "socket.error", to: "error", source: `${AT}:234, :275-279` },
    { id: "cn.ping-timeout", from: [...READY], on: "timer.ping-timeout", to: "error", timer: "ping-timeout", source: `${AT}:456-458, :468-473` },
    { id: "cn.abort", from: [...STATES], on: "app.abort", to: "closed", guard: "no reason, or a reason with the code canceled", source: `${AT}:162-170, :275-279` },
    { id: "cn.abort-reason", from: [...STATES], on: "app.abort", to: "error", guard: "a different reason", source: `${AT}:162-170, :275-279` },
    ...(["closed", "error"] as const).map((state) => ({ id: `cn.connect-aborted.${state}`, from: state, on: "connect.aborted", to: state, source: `${AT}:228-230, :304-312` })),
    {
      id: "cn.stale-connect",
      from: "connecting",
      on: "connect.aborted",
      to: "closed",
      guard: "abort() stopped a connect, and a request in the same task started a new one",
      source: `${AT}:201-203, :228-230, :317-319`,
      note: "a fault: the exit of connecting removes the listeners of the new connect, thus the request that waits for it has no end",
    },
  ],
  observe: {
    state: {
      fidelity: "derived",
      states: { closed: "closed", connecting: "connecting", idle: "idle", open: "open", verifying: "verifying", error: "error" },
      note: "the function state() of the manager",
    },
  },
} satisfies Machine);
