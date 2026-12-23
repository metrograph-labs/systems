import type { Machine, TransitionDef } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_EARLY_MS as EARLY, nodeLateMs as late, NODE_TIMER_EARLY, nodeTimerLateness } from "./http/timers.ts";

/**
 * This module holds the machine document of one socket of sockjs-client 1.6.1 on Node. It has
 * the request of `/info`, each transport that the client tries, the open socket and its close. Each fact comes from the published tarball, folder `lib` (the entry `main` of its
 * package.json). The sources give the file and the line.
 */

/** This text is the client package at its version. */
const SJ = "sockjs-client 1.6.1 lib";

/** This text is the time limit of one transport in ms. It is the larger of the option `timeout` and the RTO times the round trips. */
const TRANSPORT_LIMIT = "max(timeout, round_trips * max(4 * rtt, 300 + rtt))";

/** This text is the time from the constructor to the end of the timer of `/info` in ms. A timer of 0 ms comes first. */
const INFO_LIMIT = "1 + info_timeout";

/** These are the states where a timer of a transport that the client gave up can still fire. Its callback examines `readyState` and changes nothing (F0096, F0098 of wirelab). */
const AFTER_CONNECT = ["OPEN", "CLOSING", "CLOSED"] as const;

/**
 * These words make the value of the view `marks`, in this order, joined by a space. A test computes them from the
 * socket after each event of its trace and at each write of the fields `readyState`, `_ir` or `_transport`.
 * - The first word is the name of `readyState`: `connecting`, `open`, `closing` or `closed`.
 * - `info`: the field `_ir` has the receiver of `/info`.
 * - `transport`: the field `_transport` has a transport.
 */
const MARK_STATES: Readonly<Record<string, string>> = {
  "connecting info": "INFO",
  "connecting transport": "OPENING",
  "open transport": "OPEN",
  closing: "CLOSING",
  closed: "CLOSED",
};

/** This function gives one transition for each state, from the state to the same state, on one event. */
const stays = (id: string, states: readonly string[], on: string, note: string): TransitionDef[] =>
  states.map((state) => ({ id: `${id}.${state.toLowerCase()}`, from: state, on, to: state, note }));

/**
 * This document is one socket of sockjs-client 1.6.1 on Node.
 *
 * - The constructor starts the request of `/info` in the next tick. Its timer is 8 s, a field of the
 *   class (`InfoReceiver.timeout`), with no option.
 * - A reply with the info starts the first transport. Each transport has its own timer, and a failure
 *   of a transport before the open frame starts the next one. A close code that the application can
 *   set (1000, or 3000 to 4999) and the code 2000 do not start the next transport.
 * - A new transport does not stop the timer of the transport before it. Thus the first timer can
 *   stop the next transport before the end of its own time limit (F0096 of wirelab).
 * - The open frame `o` opens the socket. A second open frame closes it with 1006.
 * - The client has no heartbeat timer: a frame `h` only gives the event heartbeat.
 * - Each close goes through `_close`: `readyState` is `closing` in that task, and a timer of 0 ms
 *   then sets `closed` and gives the event close.
 * - The state is not one field. The view `marks` gives the state of each value of the marks (refer to `MARK_STATES`).
 */
export const SOCKJS_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "sockjs-client",
  title: "One socket of sockjs-client 1.6.1 on Node, with the request of /info and the fallback of its transports",
  layer: "driver",
  version: "1.6.1",
  conditions: { "sockjs-client": "1.6.1", node: "24.21.0" },
  sources: [
    {
      ref: `${SJ}/main.js:40 readyState CONNECTING; :51 the option timeout, 0 by default; :124-125 the constructor makes the receiver of /info, and its event finish calls _receiveInfo; ${SJ}/info-receiver.js:23-25 the request starts in a timer of 0 ms; :52-55 the timer of InfoReceiver.timeout ends the request with no info; :87 InfoReceiver.timeout = 8000`,
      rung: "implemented",
    },
    {
      ref: `${SJ}/info-ajax.js:20-36 a reply with the status 200 and JSON gives the info and the round-trip time; each other reply gives no info; ${SJ}/main.js:176-197 _receiveInfo: no info closes with 1002 (:180), else the RTO (:186) and the transports (:193), then _connect`,
      rung: "implemented",
    },
    {
      ref: `${SJ}/main.js:199-231 _connect: the time limit of a transport is max(timeout, rto * roundTrips || 5000) (:215), a new timer each time (:216), the next transport (:226), or close 2000 when no transport is left (:230); :371-382 countRTO: 4 * rtt above 100 ms, else 300 + rtt; ${SJ}/transport/websocket.js:97 roundTrips 2, and each transport of Node has 2`,
      rung: "implemented",
    },
    {
      ref: `${SJ}/main.js:233-242 _transportTimeout: only in CONNECTING, it closes the transport and calls _transportClose(2007); :297-311 _transportClose: a code that is not 1000, 3000 to 4999 or 2000 in CONNECTING starts the next transport (:304-307), else _close`,
      rung: "implemented",
    },
    {
      ref: `${SJ}/main.js:244-295 _transportMessage: o calls _open (:254), h gives heartbeat (:257), a and m give messages (:277-288), c with a code and a reason calls _close (:289-292); :313-329 _open: in CONNECTING it clears the last timer (:317) and sets OPEN (:320), else close 1006 (:327)`,
      rung: "implemented",
    },
    {
      ref: `${SJ}/main.js:134-152 close(): an invalid code throws, and CLOSING or CLOSED returns (:146-148); :331-365 _close: it closes the receiver of /info and the transport (:333-343), sets CLOSING (:350), and a timer of 0 ms sets CLOSED and gives close (:351-364)`,
      rung: "implemented",
    },
    {
      ref: `${SJ}/transport/websocket.js:47-55 a close or an error of the WebSocket gives the event close of the transport; :67-73 close() removes the listeners first; ${SJ}/transport/lib/polling.js:36-50 the end of a receiver gives close, and close() removes the listeners`,
      rung: "implemented",
    },
  ],
  states: {
    INFO: { initial: true, note: "the constructor started the request of /info, and it did not end: readyState CONNECTING" },
    OPENING: { note: "a transport waits for the open frame: readyState CONNECTING, and the timer of the transport runs" },
    OPEN: { note: "after the open frame: readyState OPEN" },
    CLOSING: { note: "_close ran: readyState CLOSING until a timer of 0 ms" },
    CLOSED: { final: true, note: "readyState CLOSED, after the event close" },
  },
  events: {
    "rx.info": { kind: "rx", note: "the end of the request of /info: a status 200 with JSON gives the info, each other reply gives none" },
    "info-timeout": { kind: "timer" },
    "rx.open": { kind: "rx", note: "the frame o" },
    "rx.heartbeat": { kind: "rx", note: "the frame h" },
    "rx.message": { kind: "rx", note: "a frame a or m" },
    "rx.close": { kind: "rx", note: "a frame c with a code and a reason" },
    "transport-close": { kind: "local", note: "the event close of the transport: a WebSocket close or error, or the end of a receiver of HTTP" },
    "transport-timeout": { kind: "timer" },
    close: { kind: "app", note: "close() of the application with a valid code, in CONNECTING or OPEN" },
    closed: { kind: "local", note: "the timer of 0 ms after _close: readyState CLOSED, then the event close" },
  },
  knobs: {
    timeout: { key: "timeout", scope: "client", unit: "ms", default: 0, note: "the smallest time limit of a transport" },
    rtt: { key: "rtt (the time of the request of /info)", scope: "server", unit: "ms", default: null, note: "the RTO is 4 * rtt above 100 ms, else 300 + rtt: the larger of the two" },
    round_trips: { key: "roundTrips (of the transport class)", scope: "client", unit: "count", default: 2, note: "2 for each transport of Node: websocket, xhr-streaming, xhr-polling and eventsource" },
    info_timeout: { key: "InfoReceiver.timeout", scope: "global", unit: "ms", default: 8000, note: "a field of the class, with no option" },
    hz: {
      key: "CONFIG_HZ",
      scope: "global",
      unit: "Hz",
      default: null,
      note: "the HZ of the kernel, for the step of the coarse loop clock of libuv (http/timers.ts)",
    },
  },
  timers: {
    info: {
      duration: { expr: INFO_LIMIT, unit: "ms" },
      lateness: { expr: `${late("1")} + ${late("info_timeout")}`, unit: "ms" },
      early: { expr: `2 * (${EARLY})`, unit: "ms" },
      arms: ["enter:INFO"],
      cancels: ["rx.info", "close"],
      fires: "info-timeout",
      note: "two timers: 0 ms (1 ms on Node), then info_timeout. A close() in the tick of the constructor does not stop the second timer (F0068 of wirelab), but the socket does not see its end",
    },
    transport: {
      duration: { expr: TRANSPORT_LIMIT, unit: "ms" },
      lateness: nodeTimerLateness(TRANSPORT_LIMIT),
      early: NODE_TIMER_EARLY,
      arms: ["enter:OPENING"],
      cancels: ["rx.open"],
      fires: "transport-timeout",
      note: "each transport arms a new timer, also the next transport after a failure in OPENING. Only the open frame clears one: the last. The timer of a transport before it still runs (F0096 of wirelab), and a close does not clear it (F0098)",
    },
  },
  transitions: [
    {
      id: "sj.info",
      from: "INFO",
      on: "rx.info",
      to: "OPENING",
      guard: "the info, and one transport or more that the info and the option transports allow",
      source: `${SJ}/main.js:176-197`,
    },
    {
      id: "sj.info-fail",
      from: "INFO",
      on: "rx.info",
      to: "CLOSING",
      guard: "no info (close 1002), or no transport that is allowed (close 2000)",
      source: `${SJ}/main.js:180, :230`,
    },
    { id: "sj.info-timeout", from: "INFO", on: "info-timeout", to: "CLOSING", timer: "info", source: `${SJ}/info-receiver.js:52-55; ${SJ}/main.js:180` },
    { id: "sj.open", from: "OPENING", on: "rx.open", to: "OPEN", source: `${SJ}/main.js:313-324` },
    {
      id: "sj.next",
      from: "OPENING",
      on: ["transport-close", "transport-timeout"],
      to: "OPENING",
      guard: "a code that is not 1000, 3000 to 4999 or 2000, and a transport is left",
      source: `${SJ}/main.js:233-242, :297-307`,
      note: "the next transport: the state stays, thus a trace has no transition for it",
    },
    {
      id: "sj.give-up",
      from: "OPENING",
      on: ["transport-close", "transport-timeout"],
      to: "CLOSING",
      guard: "no transport is left (close 2000), or a code 1000, 3000 to 4999 or 2000",
      source: `${SJ}/main.js:230, :308-310`,
    },
    {
      id: "sj.close-frame",
      from: ["OPENING", "OPEN"],
      on: "rx.close",
      to: "CLOSING",
      source: `${SJ}/main.js:289-292`,
      note: "a frame c before the open frame also closes the socket",
    },
    { id: "sj.second-open", from: "OPEN", on: "rx.open", to: "CLOSING", source: `${SJ}/main.js:325-328`, note: "close 1006 Server lost session" },
    { id: "sj.rx", from: "OPENING", on: ["rx.heartbeat", "rx.message"], to: "OPENING", note: "a message before the open frame still gives an event message" },
    { id: "sj.rx-open", from: "OPEN", on: ["rx.heartbeat", "rx.message"], to: "OPEN" },
    {
      id: "sj.drop",
      from: "OPEN",
      on: "transport-close",
      to: "CLOSING",
      source: `${SJ}/main.js:297-310`,
      note: "on Node, a drop in an xhr-streaming response gives no event close of the transport, and the socket stays OPEN (F0097 of wirelab)",
    },
    { id: "sj.close", from: ["INFO", "OPENING", "OPEN"], on: "close", to: "CLOSING", source: `${SJ}/main.js:134-152, :331-350` },
    { id: "sj.closed", from: "CLOSING", on: "closed", to: "CLOSED", source: `${SJ}/main.js:351-364` },
    ...stays("sj.late-timer", AFTER_CONNECT, "transport-timeout", "a timer of a transport fires after the connect, and _transportTimeout changes nothing outside CONNECTING"),
  ],
  observe: {
    marks: {
      fidelity: "derived",
      states: MARK_STATES,
      note: "a test computes the name of readyState, then info and transport (refer to MARK_STATES in sockjs.ts), joined by a space. The values connecting, connecting info transport and open with no transport occur only in one task, between two writes: they have no state, thus the state stays",
    },
  },
} satisfies Machine);
