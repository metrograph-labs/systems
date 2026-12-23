import type { Machine, TransitionDef } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_TIMER_EARLY, nodeTimerLateness } from "./http/timers.ts";

/**
 * This module holds the machine document of one `Client` of faye-websocket 0.11.4 on Node, with websocket-driver
 * 0.7.5. It has the opening handshake, the open socket and its close. Each fact comes from the published tarballs.
 * The sources give the file and the line.
 */

/** This text is the file of the API object of the client, at its version. */
const API = "faye-websocket 0.11.4 lib/faye/websocket/api.js";

/** This text is the file of the client, at its version. */
const CLIENT = "faye-websocket 0.11.4 lib/faye/websocket/client.js";

/** This text is the folder of the drivers of websocket-driver, at its version. */
const DRIVER = "websocket-driver 0.7.5 lib/websocket/driver";

/** These are the events of the socket. Each listener starts `_finalizeClose`, and the event `closed` tells the change to CLOSED. */
const SOCKET_EVENTS = ["socket-end", "socket-error", "socket-close"] as const;

/** These are the events of the open socket that do not change the state. */
const DATA_EVENTS = ["rx.message", "rx.ping", "rx.pong"] as const;

/** This function gives one transition for each state, from the state to the same state, on the events. */
const stays = (id: string, states: readonly string[], on: readonly string[], note: string): TransitionDef[] =>
  states.map((state) => ({ id: `${id}.${state.toLowerCase()}`, from: state, on: [...on], to: state, note }));

/**
 * This document is one `Client` of faye-websocket 0.11.4 on Node, with websocket-driver 0.7.5.
 *
 * - The constructor connects the TCP socket. The connect starts the driver, and the driver sends the request of the upgrade.
 * - The driver gives `open` for a reply 101 with good headers. For each other reply, it gives `error`, then `close`.
 * - `close()` in CONNECTING or OPEN arms the close timer of 30 s and sets CLOSING. In CONNECTING, the driver gives `close` at once.
 * - Each `close` of the driver and the end of the close timer call `_beginClose`. It sets CLOSING and destroys the socket.
 * - `_finalizeClose` sets CLOSED and gives the event close. A destroyed socket, and each end, error or close of the socket, start it.
 * - The client has no timer on the handshake.
 * - The view `readyState` reads the field `readyState` of the API object.
 */
export const FAYE_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "faye-client",
  title: "One Client of faye-websocket 0.11.4 with websocket-driver 0.7.5 on Node, with the opening handshake, the close and the close timer",
  layer: "driver",
  version: "0.11.4",
  conditions: { "faye-websocket": "0.11.4", "websocket-driver": "0.7.5", "websocket-extensions": "0.1.4", node: "24.21.0" },
  sources: [
    {
      ref: `${API}:27 readyState CONNECTING; :35-41 the listeners of the driver: open calls _open, message calls _receiveMessage, close calls _beginClose, error calls _emitError; :68 CLOSE_TIMEOUT is 30000; :123 no idle timeout on the socket; :126-133 the end and the close of the socket call _finalizeClose, and an error calls _emitError, then _finalizeClose`,
      rung: "implemented",
    },
    {
      ref: `${API}:99-118 close(): below CLOSING it arms the close timer (:108-113), it sets CLOSING unless CLOSED (:115) and calls the close of the driver (:117); :136-145 _open: only in CONNECTING, OPEN, then the event open; :147-163 a message and an error give an event only below CLOSING`,
      rung: "implemented",
    },
    {
      ref: `${API}:165-174 _beginClose: unless CLOSED, it sets CLOSING, destroys the socket and calls _finalizeClose when the socket is not readable; :176-193 _finalizeClose: unless CLOSED, it sets CLOSED (:178), clears the close timer (:180), then gives the event close (:192)`,
      rung: "implemented",
    },
    {
      ref: `${CLIENT}:43-45 the constructor connects the TCP or TLS socket; :53-56 the connect starts the driver; ${DRIVER}/client.js:16 the driver starts at readyState -1; :54-59 start sends the request of the upgrade, readyState 0`,
      rung: "implemented",
    },
    {
      ref: `${DRIVER}/client.js:61-73 parse: the reply of the handshake, then _open; :62 the driver reads nothing at readyState 3; :86-91 _failHandshake: readyState 3, error, then close; :93-136 _validateHandshake: a status that is not 101 (:100-101) or a bad header fails; ${DRIVER}/base.js:144-149 _open: readyState 1, then open`,
      rung: "implemented",
    },
    {
      ref: `${DRIVER}/hybi.js:170-185 close: at readyState 0 or less, readyState 3 and close at once, at readyState 1, readyState 2 and a close frame; :298-317 _shutdown and _fail: a close frame if the driver was open, readyState 3, error after a failure, then close; :413-426 a close frame calls _shutdown; :428-442 ping and pong; :445-467 message`,
      rung: "implemented",
    },
    {
      ref: "websocket-extensions 0.1.4 lib/websocket_extensions.js:140-143 with no extension, close calls back at once. Thus _shutdown gives error and close in one task",
      rung: "implemented",
    },
  ],
  states: {
    CONNECTING: { initial: true, note: "the TCP socket connects, or the request of the upgrade is sent and no reply came: readyState 0" },
    OPEN: { note: "_open ran: readyState 1" },
    CLOSING: { note: "close() or _beginClose ran: readyState 2" },
    CLOSED: { final: true, note: "_finalizeClose ran: readyState 3, then the event close" },
  },
  events: {
    "rx.upgrade": { kind: "rx", note: "the event open of the driver: a reply 101 with good headers" },
    "rx.response": {
      kind: "rx",
      note: "the event error of the driver in CONNECTING: a reply that is not 101, a bad header or a bad reply. The event close of the driver that follows is part of it",
    },
    "rx.close": {
      kind: "rx",
      note: "the event close of the driver after a close frame. A close of the driver in close() or after an error of the driver is not this event",
    },
    "rx.error": {
      kind: "rx",
      note: "the event error of the driver in OPEN: a frame that the driver refuses. The event close of the driver that follows is part of it",
    },
    "rx.message": { kind: "rx", note: "the event message of the driver" },
    "rx.ping": { kind: "rx", note: "the event ping of the driver, after it sent the pong" },
    "rx.pong": { kind: "rx", note: "the event pong of the driver" },
    close: { kind: "app", note: "close() of the application. end() calls it" },
    "socket-end": { kind: "local", note: "the event end of the socket: the peer sent FIN" },
    "socket-error": { kind: "local", note: "the event error of the socket: no connection, a TLS error or a reset" },
    "socket-close": { kind: "local", note: "the event close of the socket" },
    "close-timeout": { kind: "timer", note: "the close timer calls _beginClose with the code 1006" },
    closed: { kind: "local", note: "_finalizeClose: readyState 3, then the event close" },
  },
  knobs: {
    close_timeout: {
      key: "API.CLOSE_TIMEOUT",
      scope: "global",
      unit: "ms",
      default: 30000,
      note: "a field of the API class, with no option: the time from close() to the destroy of the socket",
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
      cancels: ["closed"],
      fires: "close-timeout",
      note: "only close() in CONNECTING or OPEN arms it. Its end calls _beginClose, which destroys the socket. Only _finalizeClose clears it",
    },
  },
  transitions: [
    { id: "faye.open", from: "CONNECTING", on: "rx.upgrade", to: "OPEN", source: `${API}:35, :136-145; ${DRIVER}/client.js:61-73; ${DRIVER}/base.js:144-149` },
    {
      id: "faye.refused",
      from: "CONNECTING",
      on: "rx.response",
      to: "CLOSING",
      source: `${DRIVER}/client.js:86-101; ${API}:37-41, :165-174`,
      note: "the driver gives error, then close: _beginClose sets CLOSING and destroys the socket, then _finalizeClose runs in the same task",
    },
    {
      id: "faye.close",
      from: ["CONNECTING", "OPEN"],
      on: "close",
      to: "CLOSING",
      source: `${API}:99-118; ${DRIVER}/hybi.js:170-185`,
      note: "in CONNECTING the driver gives close at once, and _beginClose destroys the socket. In OPEN the driver sends a close frame",
    },
    {
      id: "faye.remote-close",
      from: "OPEN",
      on: ["rx.close", "rx.error"],
      to: "CLOSING",
      source: `${DRIVER}/hybi.js:298-317, :413-426; ${API}:37, :165-174`,
      note: "the driver answers a close frame, or sends one after a failure. Then _beginClose destroys the socket",
    },
    { id: "faye.close-timeout", from: "CLOSING", on: "close-timeout", to: "CLOSING", timer: "close", source: `${API}:108-113, :165-174`, note: "it destroys the socket, then closed" },
    {
      id: "faye.closed",
      from: ["CONNECTING", "OPEN", "CLOSING"],
      on: "closed",
      to: "CLOSED",
      source: `${API}:176-193`,
      note: "an end, an error or a close of the socket calls _finalizeClose in each state, and it does not set CLOSING first",
    },
    ...stays("faye.socket", ["CONNECTING", "OPEN", "CLOSING"], SOCKET_EVENTS, "the listener calls _finalizeClose: the event closed tells the change"),
    ...stays("faye.data", ["OPEN"], DATA_EVENTS, "a message, a ping or a pong of the open socket"),
    ...stays(
      "faye.closing",
      ["CLOSING"],
      ["close", "rx.close", ...DATA_EVENTS],
      "the close went on: the driver at readyState 2 still reads frames, and a second close() changes nothing",
    ),
  ],
  observe: {
    readyState: {
      fidelity: "complete",
      states: { "0": "CONNECTING", "1": "OPEN", "2": "CLOSING", "3": "CLOSED" },
      note: "the field readyState of the API object. A watch of the field sees each write",
    },
  },
} satisfies Machine);
