import type { Machine, TransitionDef } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_TIMER_EARLY, nodeTimerLateness } from "./http/timers.ts";

/**
 * This module holds the machine document of one connection of a `WebSocketClient` of WebSocket-Node (the npm package
 * `websocket`) 1.0.35 on Node. It has the opening handshake, the open connection and its close. Each fact comes from
 * the published tarball. The sources give the file and the line.
 */

/** This text is the file of the client, at its version. */
const CLIENT = "websocket 1.0.35 lib/WebSocketClient.js";

/** This text is the file of the connection, at its version. */
const CONNECTION = "websocket 1.0.35 lib/WebSocketConnection.js";

/** These are the states of the connection before the event close. */
const LIVE = ["OPEN", "PEER_REQUESTED_CLOSE", "ENDING"] as const;

/** These are the states of the connection, with CLOSED: the event close can come after the change to CLOSED. */
const CONNECTED = [...LIVE, "CLOSED"] as const;

/** These are the events of a frame that do not change the state. */
const DATA_EVENTS = ["rx.message", "rx.ping", "rx.pong"] as const;

/** This function gives one transition for each state, from the state to the same state, on the events. */
const stays = (id: string, states: readonly string[], on: readonly string[], note: string, guard?: string): TransitionDef[] =>
  states.map((state) => ({ id: `${id}.${state.toLowerCase()}`, from: state, on: [...on], to: state, note, ...(guard === undefined ? {} : { guard }) }));

/**
 * This document is one connection of a `WebSocketClient` of WebSocket-Node 1.0.35 on Node.
 *
 * - `connect()` sends the request of the upgrade. The client has no timer on the handshake.
 * - A reply 101 with good headers makes the `WebSocketConnection` in OPEN. Each other end of the handshake gives
 *   `connectFailed` and no connection.
 * - `close()` in OPEN sends a close frame, ends the TCP socket for writes, arms the close timer of 5 s and sets ENDING.
 * - The connection parses a frame only while `connected` is true, and runs the frame in a later tick. `close()` and a close
 *   frame of the server set it to false. A frame that it parsed before that step still runs after it.
 * - `drop()`, a socket error, the close timer and the close frame that answers `close()` set CLOSED with no close step.
 * - `drop()` and the close of the TCP socket give the event close. Thus the event close can come after the change to CLOSED.
 * - The client sets no keepalive, so the connection has no keepalive timer.
 * - The view `state` reads the field `state` of the connection. Before the connection, the client has no such field.
 */
export const WEBSOCKET_NODE_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "websocket-node-client",
  title: "One connection of a WebSocketClient of WebSocket-Node (websocket) 1.0.35 on Node, with the opening handshake, the close and the close timer",
  layer: "driver",
  version: "1.0.35",
  conditions: { websocket: "1.0.35", node: "24.21.0" },
  sources: [
    {
      ref: `${CLIENT}:86 the default closeTimeout is 5000, and the config has no keepalive; :224-227 an error of the request gives connectFailed; :254 the request of the upgrade, with no timeout; :255-262 upgrade: validateHandshake; :265-285 a reply that is not 101: failHandshake, or the event httpResponse when it has a listener`,
      rung: "implemented",
    },
    {
      ref: `${CLIENT}:289-333 validateHandshake: a bad protocol, Connection, Upgrade or Sec-WebSocket-Accept header calls failHandshake; :335-340 failHandshake ends the socket and gives connectFailed; :342-353 succeedHandshake makes the connection, adds its socket listeners, then gives connect; :355-359 abort() aborts the request, which gives no error`,
      rung: "implemented",
    },
    {
      ref: `${CONNECTION}:27-33 the states open, peer_requested_close, ending and closed; :90-91 the constructor sets connected and the state open; :96 closeTimeout from the config; :201-209 the listeners of the socket; :212-218 no keepalive timer without config.keepalive`,
      rung: "implemented",
    },
    {
      ref: `${CONNECTION}:274-277 processReceivedData reads nothing when connected is false; :292-316 a frame with a protocol error, too large or with RSV bits: drop in the next tick; :320-322 processFrame in the next tick; :329-331 the next frame in setImmediate`,
      rung: "implemented",
    },
    {
      ref: `${CONNECTION}:336-353 handleSocketError: unless closed, the state closed, then the event error and the destroy of the socket; :355-370 handleSocketEnd: in open, it ends the socket; :372-391 handleSocketClose: the state closed, it clears the timers, then the event close once`,
      rung: "implemented",
    },
    {
      ref: `${CONNECTION}:422-441 close(): only when connected, the close timer, a close frame, the state ending and connected false; :443-480 drop(): a close frame in open or peer_requested_close, the state closed, it clears the timers, the event close once, then the destroy of the socket; :482-509 the close timer: at its end it sets closed and ends the socket`,
      rung: "implemented",
    },
    {
      ref: `${CONNECTION}:511-622 a bad fragment, bad UTF-8 or a message too large calls drop; :531, :554, :601, :612 the event message; :625-645 the event ping, then a pong; :647-650 the event pong; :651-662 a close frame after close(): the state closed and the end of the socket; :663-707 a close frame of the server: the state peer_requested_close, a close frame back and connected false, or drop for a reason in bad UTF-8; :708-712 an unknown opcode calls drop; :835-854 sendCloseFrame: only in open or peer_requested_close, then the end of the socket`,
      rung: "implemented",
    },
  ],
  states: {
    CONNECTING: { initial: true, note: "the request of the upgrade is sent and no reply came. The connection does not exist yet" },
    OPEN: { note: "the connection exists: the state open and connected true" },
    PEER_REQUESTED_CLOSE: { note: "a close frame of the server came, and the connection sent its close frame and ended the socket: the state peer_requested_close" },
    ENDING: { note: "close() sent a close frame and ended the socket, and the close timer runs: the state ending" },
    CLOSED: {
      final: true,
      note: "the state closed, or no connection after connectFailed or abort(). The event close of a connection can still come, at the close of the socket",
    },
  },
  events: {
    "rx.upgrade": { kind: "rx", note: "the event upgrade of the request: a reply 101" },
    "rx.response": { kind: "rx", note: "the event response of the request: a reply that is not 101" },
    "connect-error": { kind: "local", note: "the event error of the request: no connection, a TLS error or a reset before the reply" },
    abort: { kind: "app", note: "abort() of the client in CONNECTING. The client gives no connectFailed" },
    "rx.close": { kind: "rx", note: "processFrame of a close frame" },
    "rx.error": {
      kind: "rx",
      note: "a frame that the connection refuses: a protocol error, a frame too large, RSV bits, a bad fragment, bad UTF-8 or an unknown opcode. It calls drop()",
    },
    "rx.message": { kind: "rx", note: "the event message of the connection" },
    "rx.ping": { kind: "rx", note: "the event ping of the connection, before the pong" },
    "rx.pong": { kind: "rx", note: "the event pong of the connection" },
    close: { kind: "app", note: "close() of the application" },
    drop: { kind: "app", note: "drop() of the application" },
    "socket-end": { kind: "local", note: "the event end of the socket: the server sent FIN" },
    "socket-error": { kind: "local", note: "the event error of the socket of the connection" },
    "socket-close": { kind: "local", note: "the event close of the socket of the connection" },
    "close-timeout": { kind: "timer", note: "the close timer ends while the connection waits for the close frame of the server" },
    closed: { kind: "local", note: "the event close of the connection: drop() or handleSocketClose" },
  },
  knobs: {
    close_timeout: {
      key: "closeTimeout",
      scope: "client",
      unit: "ms",
      default: 5000,
      note: "an option of the config of WebSocketClient: the time from close() to the end of the socket when no close frame came back",
    },
    hz: {
      key: "CONFIG_HZ",
      scope: "global",
      unit: "Hz",
      default: null,
      note: "the HZ of the kernel, for the step of the coarse loop clock of libuv (http/timers.ts)",
    },
  },
  timers: {
    close: {
      duration: { expr: "close_timeout", unit: "ms" },
      lateness: nodeTimerLateness("close_timeout"),
      early: NODE_TIMER_EARLY,
      arms: ["close"],
      cancels: ["rx.close", "rx.error", "drop", "socket-close"],
      fires: "close-timeout",
      note: "only close() in OPEN arms it. The close frame that answers close(), drop() and the close of the socket clear it. A socket error does not clear it",
    },
  },
  transitions: [
    { id: "wsn.open", from: "CONNECTING", on: "rx.upgrade", to: "OPEN", guard: "good headers: protocol, Connection, Upgrade and Sec-WebSocket-Accept", source: `${CLIENT}:255-262, :289-333, :342-353; ${CONNECTION}:90-91` },
    {
      id: "wsn.bad-upgrade",
      from: "CONNECTING",
      on: "rx.upgrade",
      to: "CLOSED",
      guard: "a bad header",
      source: `${CLIENT}:289-340`,
      note: "failHandshake ends the socket and gives connectFailed. No connection exists",
    },
    {
      id: "wsn.failed",
      from: "CONNECTING",
      on: ["rx.response", "connect-error", "abort"],
      to: "CLOSED",
      source: `${CLIENT}:224-227, :265-285, :335-340, :355-359`,
      note: "connectFailed, or the event httpResponse when it has a listener. abort() gives neither. No connection exists",
    },
    { id: "wsn.close", from: "OPEN", on: "close", to: "ENDING", source: `${CONNECTION}:422-441, :835-854`, note: "the close frame and the end of the socket, then the state ending" },
    {
      id: "wsn.peer-close",
      from: "OPEN",
      on: "rx.close",
      to: "PEER_REQUESTED_CLOSE",
      guard: "no reason, or a reason in good UTF-8",
      source: `${CONNECTION}:663-707, :835-854`,
      note: "the connection sends its close frame, ends the socket and parses no more frames",
    },
    {
      id: "wsn.answer",
      from: "ENDING",
      on: "rx.close",
      to: "CLOSED",
      source: `${CONNECTION}:651-662`,
      note: "the close frame that answers close() clears the timer and ends the socket. Only a frame that the connection read before close() comes here, because close() sets connected to false",
    },
    { id: "wsn.close-timeout", from: "ENDING", on: "close-timeout", to: "CLOSED", timer: "close", source: `${CONNECTION}:500-509`, note: "the state closed and the end of the socket, then socket-close" },
    { id: "wsn.socket-error", from: [...LIVE], on: "socket-error", to: "CLOSED", source: `${CONNECTION}:336-353`, note: "the event error and the destroy of the socket. The event close comes at the close of the socket" },
    {
      id: "wsn.closed",
      from: [...CONNECTED],
      on: "closed",
      to: "CLOSED",
      source: `${CONNECTION}:372-391, :443-480`,
      note: "drop() and handleSocketClose set closed, then give the event close. Thus this event holds the change to CLOSED of a drop and of a close of the socket",
    },
    ...stays(
      "wsn.drop",
      [...CONNECTED],
      ["drop", "rx.error"],
      "drop() sets closed and gives the event close in the same call: the event closed tells the change",
    ),
    ...stays("wsn.bad-reason", ["OPEN"], ["rx.close"], "drop(), as for rx.error: the event closed tells the change", "a reason in bad UTF-8"),
    ...stays("wsn.socket-close", [...CONNECTED], ["socket-close"], "handleSocketClose sets closed and gives the event close: the event closed tells the change"),
    ...stays("wsn.socket-end", [...CONNECTED], ["socket-end"], "in OPEN the connection ends the socket. In the other states it does nothing"),
    ...stays("wsn.socket-error-closed", ["CLOSED"], ["socket-error"], "handleSocketError does nothing in closed"),
    ...stays("wsn.no-op-close", ["PEER_REQUESTED_CLOSE", "ENDING", "CLOSED"], ["close"], "connected is false, so close() does nothing"),
    ...stays(
      "wsn.data",
      [...LIVE],
      DATA_EVENTS,
      "a message, a ping or a pong. In PEER_REQUESTED_CLOSE and ENDING, only a frame that the connection parsed before the close frame or close() ran",
    ),
    ...stays(
      "wsn.late-close",
      ["PEER_REQUESTED_CLOSE"],
      ["rx.close"],
      "a second close frame that the connection parsed before the first one ran: it sends one more close frame and ends the socket again. A reason in bad UTF-8 gives drop(), and the event closed tells the change",
    ),
  ],
  observe: {
    state: {
      fidelity: "derived",
      states: { connecting: "CONNECTING", open: "OPEN", peer_requested_close: "PEER_REQUESTED_CLOSE", ending: "ENDING", closed: "CLOSED" },
      note: "the field state of the connection, and a watch of the field sees each write. Before the connection, a test gives connecting, and closed after connectFailed or abort()",
    },
  },
} satisfies Machine);
