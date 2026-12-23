import type { Machine, TransitionDef } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_TIMER_EARLY, nodeTimerLateness } from "./http/timers.ts";

/**
 * This module holds the machine document of one client socket of ws 8.23.1 on Node. It has the opening
 * handshake, the open socket and its close. Each fact comes from the published tarball, file `lib/websocket.js`.
 * The sources give the line.
 */

/** This text is the file of the client at its version. */
const WS = "ws 8.23.1 lib/websocket.js";

/** These are the events that close the socket from OPEN, and that keep the state in CLOSING. */
const CLOSE_EVENTS = ["close", "terminate", "rx.close", "rx.error", "socket-end", "socket-error", "socket-close", "tx-error"] as const;

/** These are the events of the open socket that do not change the state. */
const DATA_EVENTS = ["rx.message", "rx.ping", "rx.pong"] as const;

/** This function gives one transition for each state, from the state to the same state, on the events. */
const stays = (id: string, states: readonly string[], on: readonly string[], note: string): TransitionDef[] =>
  states.map((state) => ({ id: `${id}.${state.toLowerCase()}`, from: state, on: [...on], to: state, note }));

/**
 * This document is one client socket of ws 8.23.1 on Node.
 *
 * - The constructor sends the request of the upgrade. An option `handshakeTimeout` sets an idle timeout on the socket
 *   of that request.
 * - A reply 101 with good headers opens the socket. A bad header, each other reply, an error of the request and the
 *   timeout all abort the handshake: CLOSING, then CLOSED in a later task.
 * - `close()` in OPEN sends a close frame, sets CLOSING and arms the close timer. Its end destroys the socket.
 * - A close frame or an error of the receiver goes through `close()`. An error of the sender also arms the close timer.
 * - Each close of the socket ends in `emitClose`: CLOSED, then the event close.
 * - The view `readyState` reads the field `_readyState`.
 */
export const WS_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "ws-client",
  title: "One client socket of ws 8.23.1 on Node, with the opening handshake, the close handshake and the close timer",
  layer: "driver",
  version: "8.23.1",
  conditions: { ws: "8.23.1", node: "24.21.0" },
  sources: [
    {
      ref: `${WS}:68 readyState CONNECTING; :114 the close timeout from the option closeTimeout; :660 and :695 closeTimeout is 30000 by default; :789 the option timeout of the request is handshakeTimeout; :930-934 the event timeout of the request calls abortHandshake`,
      rung: "implemented",
    },
    {
      ref: `${WS}:936-941 an error of the request calls emitErrorAndClose; :943-978 a reply that is not 101 calls abortHandshake, unless a redirect or a listener of unexpected-response; :980-1060 the upgrade: in CONNECTING only, a bad header calls abortHandshake, else setSocket`,
      rung: "implemented",
    },
    {
      ref: `${WS}:234-280 setSocket adds the listeners of the receiver, the sender and the socket, sets OPEN (:278) and gives open (:279); :287-301 emitClose sets CLOSED and gives close; :1097-1106 emitErrorAndClose sets CLOSING, gives error and calls emitClose in one task; :1146-1170 abortHandshake sets CLOSING`,
      rung: "implemented",
    },
    {
      ref: `${WS}:323-360 close(): CLOSED returns, CONNECTING calls abortHandshake, CLOSING can end the socket, OPEN sends the close frame, sets CLOSING and arms the close timer; :513-525 terminate(): CONNECTING calls abortHandshake, else CLOSING and the socket is destroyed`,
      rung: "implemented",
    },
    {
      ref: `${WS}:1212-1236 a close frame calls close(code); :1256-1275 an error of the receiver calls close(code) and gives error; :1357-1376 an error of the sender in OPEN sets CLOSING and arms the close timer; :1384-1389 the close timer destroys the socket`,
      rung: "implemented",
    },
    {
      ref: `${WS}:1397-1440 the close of the socket sets CLOSING, clears the close timer and calls emitClose at once or at the end of the receiver; :1460-1466 the end of the socket sets CLOSING; :1473-1483 an error of the socket sets CLOSING and destroys it`,
      rung: "implemented",
    },
  ],
  states: {
    CONNECTING: { initial: true, note: "the request of the upgrade is sent, and no reply 101 came: readyState 0" },
    OPEN: { note: "setSocket ran: readyState 1" },
    CLOSING: { note: "a close started: readyState 2" },
    CLOSED: { final: true, note: "emitClose ran: readyState 3, then the event close" },
  },
  events: {
    "rx.upgrade": { kind: "rx", note: "the event upgrade of the request: a reply 101" },
    "rx.response": { kind: "rx", note: "the event response of the request: a reply that is not 101" },
    "connect-error": { kind: "local", note: "the event error of the request: no connection, a TLS error or a reset" },
    "handshake-timeout": { kind: "timer" },
    close: { kind: "app", note: "close() of the application. A close from the receiver is rx.close or rx.error" },
    terminate: { kind: "app", note: "terminate() of the application" },
    "rx.close": { kind: "rx", note: "a close frame: the receiver calls close(code)" },
    "rx.error": { kind: "rx", note: "a frame that the receiver refuses: it calls close(code) and gives error" },
    "rx.message": { kind: "rx", note: "a text or binary message" },
    "rx.ping": { kind: "rx" },
    "rx.pong": { kind: "rx" },
    "socket-end": { kind: "local", note: "the event end of the socket: the peer sent FIN" },
    "socket-error": { kind: "local", note: "the event error of the socket" },
    "socket-close": { kind: "local", note: "the event close of the socket" },
    "tx-error": { kind: "local", note: "the sender failed: an error of a write or of the compression" },
    "close-timeout": { kind: "timer" },
    closed: { kind: "local", note: "emitClose: readyState 3, then the event close" },
  },
  knobs: {
    close_timeout: { key: "closeTimeout", scope: "client", unit: "ms", default: 30000, note: "the time from the close frame of the client to the destroy of the socket" },
    handshake_timeout: {
      key: "handshakeTimeout",
      scope: "client",
      unit: "ms",
      default: null,
      off: 0,
      note: "the idle timeout of the socket of the request of the upgrade. With no value, the handshake has no timer",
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
      arms: ["close", "rx.close", "rx.error", "tx-error"],
      cancels: ["socket-close"],
      fires: "close-timeout",
      note: "only from OPEN: in CLOSING a second close does not arm it again. Its end destroys the socket, and then the socket gives close",
    },
    handshake: {
      duration: { expr: "handshake_timeout", unit: "ms" },
      lateness: nodeTimerLateness("handshake_timeout"),
      early: NODE_TIMER_EARLY,
      arms: ["enter:CONNECTING"],
      cancels: ["rx.upgrade", "rx.response", "connect-error"],
      fires: "handshake-timeout",
      note: "an idle timeout of the socket: each byte from the server starts it again. setSocket clears it (:268)",
    },
  },
  transitions: [
    { id: "ws.open", from: "CONNECTING", on: "rx.upgrade", to: "OPEN", guard: "good headers: accept, protocol and extensions", source: `${WS}:980-1060, :278` },
    {
      id: "ws.bad-upgrade",
      from: "CONNECTING",
      on: "rx.upgrade",
      to: "CLOSING",
      guard: "a bad header",
      source: `${WS}:980-1060, :1146-1170`,
      note: "abortHandshake on the socket: the event close comes at the close of the socket",
    },
    {
      id: "ws.abort",
      from: "CONNECTING",
      on: ["rx.response", "connect-error", "handshake-timeout", "close", "terminate"],
      to: "CLOSING",
      source: `${WS}:930-978, :1097-1106, :1146-1170`,
      note: "an error of the request sets CLOSING and CLOSED in one task. A reply that is not 101 with a redirect makes a new request, and the state stays",
    },
    { id: "ws.close", from: "OPEN", on: [...CLOSE_EVENTS], to: "CLOSING", source: `${WS}:323-360, :513-525, :1212-1275, :1357-1483` },
    { id: "ws.close-timeout", from: "CLOSING", on: "close-timeout", to: "CLOSING", timer: "close", source: `${WS}:1384-1389`, note: "it destroys the socket, then socket-close" },
    { id: "ws.closed", from: "CLOSING", on: "closed", to: "CLOSED", source: `${WS}:287-301` },
    ...stays("ws.data", ["OPEN"], DATA_EVENTS, "a message, a ping or a pong of the open socket"),
    ...stays("ws.closing", ["CLOSING"], [...CLOSE_EVENTS, ...DATA_EVENTS], "the close went on: a message that the receiver read before the end still gives an event"),
  ],
  observe: {
    readyState: {
      fidelity: "complete",
      states: { "0": "CONNECTING", "1": "OPEN", "2": "CLOSING", "3": "CLOSED" },
      note: "the field _readyState. A watch of the field sees each write",
    },
  },
} satisfies Machine);
