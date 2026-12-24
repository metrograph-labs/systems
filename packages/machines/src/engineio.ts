import type { Machine, TransitionDef } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_TIMER_EARLY, nodeTimerLateness } from "./http/timers.ts";

/**
 * This module holds the machine document of one socket of engine.io-client 6.6.8 on Node, with
 * each transport: HTTP long-polling, WebSocket and the upgrade between them. Each fact comes from
 * the published tarball, build `build/esm-debug` (the condition `node` of its exports). The
 * sources give the file and the line.
 *
 * The protocol is engine.io 4. The client waits pingInterval + pingTimeout for each ping of the
 * server. The handshake gives both times. The document `socketio-client` holds the Manager of
 * Socket.IO above this socket.
 */

/** This text is the client package of the engine at its version. */
const EC = "engine.io-client 6.6.8 build/esm-debug";

/** This text is the wait of the client for the next ping, in ms: the sum that the handshake gives. */
const PING_WAIT = "ping_interval + ping_timeout";

/** These are the states where the socket takes a packet of the server (socket.js:361-364). */
const LIVE = ["OPENING", "OPEN", "UPGRADING", "CLOSING"] as const;

/** This function gives one transition for each state, from the state to the same state, on one event. */
const stays = (id: string, states: readonly string[], on: string, source: string, note?: string): TransitionDef[] =>
  states.map((state) => ({ id: `${id}.${state.toLowerCase()}`, from: state, on, to: state, source, ...(note === undefined ? {} : { note }) }));

/**
 * This document is one socket of engine.io-client 6.6.8: the class `Socket` with its upgrade.
 *
 * - The state is the field `readyState` and the flag `upgrading`. The map `observe` gives the state
 *   of each value. A test sees each write of the two fields.
 * - The flag `upgrading` turns on when a probe transport answers the probe. Only the end of the
 *   pause of the old transport turns it off. A failed probe leaves it on: no packet goes out until
 *   the ping timeout.
 * - Each ping of the server arms the ping timer again. The handshake arms it first.
 * - Each close event has its reason. The event of a close is the reason, with a hyphen for each space.
 */
export const ENGINEIO_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "engineio-client",
  title: "One socket of engine.io-client 6.6.8, with HTTP long-polling, WebSocket and the upgrade",
  layer: "driver",
  version: "6.6.8",
  conditions: { "engine.io-client": "6.6.8", node: "24.21.0" },
  sources: [
    {
      ref: `${EC}/socket.js:157 the constructor calls _open(); :191-208 _open: readyState "opening" (:204), then the first transport; :621-633 _onError: with tryAllTransports and more than one transport, an error in "opening" opens the next transport (:624-629)`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:401-414 onHandshake: pingInterval and pingTimeout come from the server (:406-407), onOpen (:410), and the ping timer (:413); :343-355 onOpen: readyState "open" (:345), the event open (:347), then a probe for each upgrade (:349-353)`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:361-393 _onPacket: a packet counts in "opening", "open" and "closing" (:362-364); an open packet runs onHandshake in each of them (:370-371); a ping writes a pong and arms the ping timer again (:373-378); an error packet is an error (:379-384)`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:420-430 _resetPingTimeout: the delay is pingInterval + pingTimeout (:422), and at its end the reason "ping timeout" (:425); :505-517 _hasPingExpired: a send after the end of the timer closes the socket with the same reason`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:235-325 _probe: the probe writes a ping "probe" (:243); the answer "pong probe" sets upgrading (:250), the event upgrading (:251), then the pause of the old transport (:255); at the end of the pause, the new transport (:262), the upgrade packet (:264), the event upgrade (:265), and upgrading goes off (:267); an error or a close of the probe transport, or a close of the socket, gives upgradeError (:287-306)`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:279-286 freezeTransport sets failed, and the pause callback returns at failed (:257-258) before upgrading goes off (:267); :454-466 flush writes nothing while upgrading (:457)`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:577-615 close(): in "opening" or "open", readyState "closing" (:596); it waits for the drain of the write buffer (:597-606) and for the end of an upgrade (:607-609), then _onClose with the reason "forced close" (:580)`,
      rung: "implemented",
    },
    {
      ref: `${EC}/socket.js:639-671 _onClose: in "opening", "open" or "closing" only (:640-642), the ping timer stops (:645), readyState "closed" (:665), and the event close with its reason (:669); :621-633 _onError gives the event error (:631), then the reason "transport error" (:632); :227 a close of the transport gives the reason "transport close"`,
      rung: "implemented",
    },
  ],
  states: {
    OPENING: { initial: true, note: "the handshake of the first transport" },
    OPEN: { note: "the handshake ended: the ping timer runs" },
    UPGRADING: { note: "a probe answered: the old transport pauses, and no packet goes out" },
    CLOSING: { note: "close() waits for the drain of the write buffer, or for the end of an upgrade" },
    CLOSED: { final: true, note: "no transport: the socket takes no packet" },
  },
  events: {
    open: { kind: "rx", note: "an open packet: the handshake" },
    "rx.ping": { kind: "rx", note: "a ping of the server: the client writes a pong" },
    message: { kind: "rx", note: "a message packet" },
    upgrading: { kind: "local", note: "a probe transport answered the probe" },
    upgrade: { kind: "local", note: "the pause of the old transport ended: the probe transport is the transport" },
    "upgrade-error": { kind: "local", note: "a probe failed, or the socket closed during a probe" },
    error: { kind: "local", note: "the event error: an error of the transport, or an error packet" },
    close: { kind: "app", note: "close() of the application" },
    "ping-timeout": { kind: "timer" },
    "transport-close": { kind: "local", note: "the close event of the transport" },
    "transport-error": { kind: "local", note: "the close after the event error" },
    "forced-close": { kind: "local", note: "the end of close() of the application" },
  },
  knobs: {
    ping_interval: { key: "pingInterval (from the handshake)", scope: "server", unit: "ms", default: 25000 },
    ping_timeout: { key: "pingTimeout (from the handshake)", scope: "server", unit: "ms", default: 20000 },
    hz: {
      key: "CONFIG_HZ",
      scope: "global",
      unit: "Hz",
      default: null,
      note: "the HZ of the kernel, for the step of the coarse loop clock of libuv (http/timers.ts)",
    },
  },
  timers: {
    ping: {
      duration: { expr: PING_WAIT, unit: "ms" },
      lateness: nodeTimerLateness(PING_WAIT),
      early: NODE_TIMER_EARLY,
      arms: ["open", "rx.ping"],
      cancels: ["transport-close", "transport-error", "forced-close"],
      fires: "ping-timeout",
      note: "from the last ping, or from the handshake. A ping before the handshake arms it with no times: it ends at once",
    },
  },
  transitions: [
    { id: "ec.open", from: "OPENING", on: "open", to: "OPEN", source: `${EC}/socket.js:401-414, :343-355` },
    {
      id: "ec.open-again",
      from: ["OPEN", "CLOSING"],
      on: "open",
      to: "OPEN",
      note: "a second open packet runs the handshake again: a new sid, new probes, and readyState open also in a close",
      source: `${EC}/socket.js:370-371, :345`,
    },
    { id: "ec.open-upgrading", from: "UPGRADING", on: "open", to: "UPGRADING", source: `${EC}/socket.js:370-371, :345` },
    ...stays("ec.ping", LIVE, "rx.ping", `${EC}/socket.js:373-378`),
    ...stays("ec.message", LIVE, "message", `${EC}/socket.js:385-387`),
    { id: "ec.upgrading", from: "OPEN", on: "upgrading", to: "UPGRADING", source: `${EC}/socket.js:247-251` },
    ...stays("ec.upgrading", ["UPGRADING", "CLOSING"], "upgrading", `${EC}/socket.js:247-251`, "the probe reads no readyState"),
    { id: "ec.upgrade", from: "UPGRADING", on: "upgrade", to: "OPEN", emits: ["tx.upgrade"], source: `${EC}/socket.js:256-268` },
    {
      id: "ec.upgrade.closing",
      from: "CLOSING",
      on: "upgrade",
      to: "CLOSING",
      emits: ["tx.upgrade"],
      note: "close() waits for the event upgrade, then closes",
      source: `${EC}/socket.js:256-268, :584-593`,
    },
    ...stays("ec.upgrade-error", ["OPEN", "CLOSING", "CLOSED"], "upgrade-error", `${EC}/socket.js:271-306`),
    {
      id: "ec.upgrade-error.upgrading",
      from: "UPGRADING",
      on: "upgrade-error",
      to: "UPGRADING",
      note: "a failure in the pause leaves upgrading on: flush writes nothing until the ping timeout",
      source: `${EC}/socket.js:279-294, :257-258, :457`,
    },
    ...stays("ec.error", LIVE, "error", `${EC}/socket.js:621-633, :379-384`),
    { id: "ec.close", from: ["OPENING", "OPEN", "UPGRADING"], on: "close", to: "CLOSING", source: `${EC}/socket.js:595-596` },
    ...stays("ec.close", ["CLOSING", "CLOSED"], "close", `${EC}/socket.js:595`, "close() changes nothing in these states"),
    { id: "ec.ping-timeout", from: [...LIVE], on: "ping-timeout", to: "CLOSED", timer: "ping", source: `${EC}/socket.js:424-426, :639-671` },
    { id: "ec.transport-close", from: [...LIVE], on: "transport-close", to: "CLOSED", source: `${EC}/socket.js:227, :639-671` },
    { id: "ec.transport-error", from: [...LIVE], on: "transport-error", to: "CLOSED", source: `${EC}/socket.js:631-632, :639-671` },
    { id: "ec.forced-close", from: "CLOSING", on: "forced-close", to: "CLOSED", source: `${EC}/socket.js:578-582, :639-671` },
  ],
  observe: {
    readyState: {
      fidelity: "complete",
      states: {
        opening: "OPENING",
        open: "OPEN",
        "open upgrading": "UPGRADING",
        closing: "CLOSING",
        "closing upgrading": "CLOSING",
        closed: "CLOSED",
        "closed upgrading": "CLOSED",
      },
      note: "the value is readyState, and the word upgrading after it while the flag upgrading is on",
    },
  },
} satisfies Machine);
