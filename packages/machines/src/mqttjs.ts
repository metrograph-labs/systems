import type { Machine } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { NODE_EARLY_MS as EARLY, nodeLateMs as late, nodeTimerLateness, NODE_TIMER_EARLY } from "./http/timers.ts";

/** This text is the client package of MQTT.js at its version. */
const MQ = "mqtt 5.16.1 build/lib";

/** This text is one tick of the keepalive interval, in ms: half of the keepalive, rounded up. The knob is in seconds. */
const TICK = "ceil(keepalive * 500)";

/**
 * These marks make the value of the view `marks`, in this order, joined by a space. A test computes each mark from
 * the client after each event of its trace. It also computes them at each write of a field of the client:
 * `connected`, `reconnecting`, `disconnecting`, `disconnected`, `reconnectTimer` or `stream`.
 * - `ending`: the application called `end()`, and the client did not emit `end` after it.
 * - `closing`: the field `stream` has a destroyed stream, and the client did not emit `close` for that stream.
 * - `stream`: the field `stream` has a stream that is not destroyed.
 * - `connected`: the field `connected` is true.
 * - `timer`: the field `reconnectTimer` has a timer.
 */
const MARKS = ["ending", "closing", "stream", "connected", "timer"] as const;

/** This function gives the state of the document for a set of marks. The first rule that applies gives the state. */
const stateOf = (marks: ReadonlySet<string>): string => {
  if (marks.has("ending")) return "DISCONNECTING";
  if (marks.has("closing")) return "CLOSING";
  if (marks.has("stream")) return marks.has("connected") ? "CONNECTED" : "CONNECTING";
  return marks.has("timer") ? "RECONNECTING" : "DISCONNECTED";
};

/** This map gives the state of each value of the marks: each subset of `MARKS`, in their order. */
const MARK_STATES: Readonly<Record<string, string>> = Object.fromEntries(
  Array.from({ length: 2 ** MARKS.length }, (_, bits) => {
    const marks = MARKS.filter((_, index) => (bits & (2 ** index)) !== 0);
    return [marks.join(" "), stateOf(new Set(marks))];
  }),
);

/**
 * This document is one MqttClient of MQTT.js 5.16.1 over TCP (`mqtt://`), over its Linux TCP socket.
 *
 * - `connect()` makes a stream, writes CONNECT, and starts the timer `connectTimeout`. Only a CONNACK or the close
 *   event of the stream stops that timer. At its end the client destroys the stream.
 * - A CONNACK with the code 0 starts the keepalive. One interval of keepalive / 2 counts the ticks. Two ticks with
 *   no reset write PINGREQ, and three ticks destroy the stream. A PINGRESP resets the count. An acknowledgement
 *   resets it too, while `reschedulePings` is on, its default. A PUBLISH that arrives does not reset it.
 * - A CONNACK with another code, a second CONNACK, and each protocol error of a received packet destroy the stream.
 * - Each close event of the stream starts the wait of `reconnectPeriod` when it is above 0. A call of `end()` and a
 *   refusal stop that wait. The wait has no backoff and no jitter.
 * - `end()` writes DISCONNECT when no packet is in flight. Then the client closes the stream, and it emits `end`.
 * - The state is not one field of the client. The view `marks` gives the state of each set of marks (refer to `MARKS`).
 */
export const MQTTJS_CLIENT: Machine = machineSchema.parse({
  format: "mark1russell7.machine/1",
  id: "mqttjs-client",
  title: "One MqttClient of MQTT.js 5.16.1 over TCP",
  layer: "driver",
  version: "5.16.1",
  conditions: { mqtt: "5.16.1", transport: "tcp", node: "24.21.0", kernel: "Linux 6.6" },
  sources: [
    {
      ref: `${MQ}/client.js:56-70 the defaults: keepalive 60 (:63), reschedulePings true (:64), reconnectPeriod 1000 (:67), connectTimeout 30000 (:68)`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/client.js:300-441 connect(): it clears the reconnect timer (:315), makes the stream (:325), sends the close event of the stream to the client (:380-385), and starts the CONNACK timer (:440-441); :444-448 at its end, _cleanUp(true) and the error "connack timeout"`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/handlers/connack.js:14-20 a second CONNACK destroys the stream; :26-33 a topicAliasMaximum above 65535 destroys it; :38-40 the code 0 clears reconnecting and calls _onConnect; :42-55 another code stops the reconnect and destroys the stream, and reconnectOnConnackError starts it again`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/client.js:1265-1278 _onConnect sets connected and starts the keepalive; ${MQ}/KeepaliveManager.js reschedule: an interval of ceil(keepalive / 2), the tick 2 calls sendPing, a tick after 2 calls onKeepaliveTimeout; ${MQ}/client.js:1227-1231 onKeepaliveTimeout: _cleanUp(true) and the error "Keepalive timeout"`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/handlers/index.js:36-37 the event packetreceive comes before the handler of each packet; :42-75 each acknowledgement and AUTH call reschedulePing(); :76-79 PINGRESP calls reschedulePing(true); ${MQ}/client.js:1212-1222 reschedulePing resets the count only while reschedulePings is on, or with force`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/client.js:239-251 the close event: connected goes false, the CONNACK timer and the keepalive stop, then _setupReconnect; :951-971 _setupReconnect: no wait while disconnecting, after a refusal, while a wait runs, or at reconnectPeriod 0; else an interval of reconnectPeriod that calls _reconnect; :937-950 _reconnect emits reconnect, then connect()`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/client.js:773-835 end(): a second call only calls back (:819-822); it clears the reconnect timer and sets disconnecting (:822-823); after the close of the stream, closeStores emits end (:788-811); :980-1012 _cleanUp: forced destroys the stream, else DISCONNECT, then stream.end()`,
      rung: "implemented",
    },
    {
      ref: `${MQ}/connect/tcp.js:21 net.createConnection with the port, the host and the path, and no socket option: no SO_KEEPALIVE and no TCP_NODELAY`,
      rung: "implemented",
    },
  ],
  states: {
    DISCONNECTED: { initial: true, note: "no stream and no wait: before connect(), after end(), or after a close with no reconnect" },
    CONNECTING: { note: "a stream with CONNECT written, before its CONNACK: the CONNACK timer runs" },
    CONNECTED: { note: "after a CONNACK with the code 0: the keepalive runs" },
    CLOSING: { note: "the client destroyed its stream, and the close event of the stream did not come yet" },
    RECONNECTING: { note: "the wait of reconnectPeriod before the next connect()" },
    DISCONNECTING: { note: "from end() to the event end" },
  },
  events: {
    connect: { kind: "app", note: "connect() of the application" },
    "rx.connack": { kind: "rx", note: "a CONNACK: the code 0 connects, another code refuses, a second CONNACK is a protocol error" },
    "connect-timeout": { kind: "timer" },
    "ping-due": { kind: "timer", note: "two ticks of the keepalive with no reset: the client writes PINGREQ" },
    "rx.pingresp": { kind: "rx" },
    "rx.ack": { kind: "rx", note: "PUBACK, PUBREC, PUBREL, PUBCOMP, SUBACK, UNSUBACK or AUTH" },
    "rx.publish": { kind: "rx" },
    "rx.disconnect": { kind: "rx", note: "a DISCONNECT of the broker (MQTT 5): the client only emits it" },
    "protocol-error": { kind: "local", note: "an error with a reason code that no received packet of the same task caused, for example a packet above maximumPacketSize" },
    "keepalive-timeout": { kind: "timer" },
    drop: { kind: "local", note: "the close event of the stream: a FIN, a reset, a destroy, or a give-up of the kernel" },
    "reconnect-due": { kind: "timer" },
    close: { kind: "app", note: "end() of the application, when no end() runs" },
    end: { kind: "local", note: "the event end: the stores closed after the close of the stream" },
  },
  knobs: {
    keepalive: { key: "keepalive", scope: "client", unit: "s", default: 60, off: 0, note: "0 turns the keepalive off" },
    reconnect_period: { key: "reconnectPeriod", scope: "client", unit: "ms", default: 1000, off: 0, note: "0 turns the reconnect off" },
    connect_timeout: { key: "connectTimeout", scope: "client", unit: "ms", default: 30000, note: "the time limit of each CONNACK" },
    hz: {
      key: "CONFIG_HZ",
      scope: "global",
      unit: "Hz",
      default: null,
      note: "the HZ of the kernel, for the step of the coarse loop clock of libuv (http/timers.ts)",
    },
  },
  timers: {
    connect: {
      duration: { knob: "connect_timeout", unit: "ms" },
      lateness: nodeTimerLateness("connect_timeout"),
      early: NODE_TIMER_EARLY,
      arms: ["enter:CONNECTING"],
      cancels: ["rx.connack", "drop"],
      fires: "connect-timeout",
      note: "end() does not stop it: only a CONNACK or the close event of the stream",
    },
    ping: {
      duration: { expr: `2 * ${TICK}`, unit: "ms" },
      lateness: { expr: `2 * (${late(TICK)})`, unit: "ms" },
      early: { expr: `2 * (${EARLY})`, unit: "ms" },
      arms: ["enter:CONNECTED", "rx.pingresp", "rx.ack"],
      cancels: ["drop", "close", "keepalive-timeout"],
      fires: "ping-due",
      note: "two ticks of one setInterval: each tick can be late, thus two latenesses. An acknowledgement resets it only while reschedulePings is on",
    },
    keepalive: {
      duration: { expr: `3 * ${TICK}`, unit: "ms" },
      lateness: { expr: `3 * (${late(TICK)})`, unit: "ms" },
      early: { expr: `3 * (${EARLY})`, unit: "ms" },
      arms: ["enter:CONNECTED", "rx.pingresp", "rx.ack"],
      cancels: ["drop", "close"],
      fires: "keepalive-timeout",
      note: "three ticks of the same setInterval as the timer ping. PINGREQ at the tick 2 does not reset the count",
    },
    reconnect: {
      duration: { knob: "reconnect_period", unit: "ms" },
      lateness: nodeTimerLateness("reconnect_period"),
      early: NODE_TIMER_EARLY,
      arms: ["enter:RECONNECTING"],
      cancels: ["close"],
      fires: "reconnect-due",
      note: "a setInterval, and connect() clears it. After a connect timeout of the first try, it starts at the timeout, one tick before the close event",
    },
  },
  transitions: [
    { id: "mq.connect", from: "DISCONNECTED", on: "connect", to: "CONNECTING", source: `${MQ}/client.js:300-325` },
    { id: "mq.connack", from: "CONNECTING", on: "rx.connack", to: "CONNECTED", guard: "the code 0", source: `${MQ}/handlers/connack.js:38-40` },
    {
      id: "mq.connack-fail",
      from: ["CONNECTING", "CONNECTED"],
      on: "rx.connack",
      to: "CLOSING",
      guard: "another code, a topicAliasMaximum above 65535, or a second CONNACK",
      source: `${MQ}/handlers/connack.js:14-33, :42-55`,
    },
    { id: "mq.connect-timeout", from: "CONNECTING", on: "connect-timeout", to: "CLOSING", timer: "connect", source: `${MQ}/client.js:444-448` },
    { id: "mq.ping", from: "CONNECTED", on: "ping-due", to: "CONNECTED", timer: "ping", emits: ["tx.pingreq"] },
    { id: "mq.rx", from: "CONNECTED", on: ["rx.pingresp", "rx.ack", "rx.publish", "rx.disconnect"], to: "CONNECTED" },
    {
      id: "mq.rx-fail",
      from: "CONNECTED",
      on: ["rx.ack", "rx.publish"],
      to: "CLOSING",
      guard: "a protocol error of the packet, for example a Topic Alias that is not valid",
    },
    { id: "mq.protocol-error", from: ["CONNECTING", "CONNECTED"], on: "protocol-error", to: "CLOSING", source: `${MQ}/handlers/index.js:24-35` },
    {
      id: "mq.keepalive-timeout",
      from: "CONNECTED",
      on: "keepalive-timeout",
      to: "CLOSING",
      timer: "keepalive",
      source: `${MQ}/client.js:1227-1231`,
    },
    {
      id: "mq.drop",
      from: ["CONNECTING", "CONNECTED", "CLOSING"],
      on: "drop",
      to: "RECONNECTING",
      guard: "reconnectPeriod above 0, and no refusal stopped the reconnect",
      source: `${MQ}/client.js:239-251, :951-971`,
    },
    {
      id: "mq.drop-off",
      from: ["CONNECTING", "CONNECTED", "CLOSING"],
      on: "drop",
      to: "DISCONNECTED",
      guard: "reconnectPeriod 0, or a refusal stopped the reconnect",
      source: `${MQ}/client.js:951-971`,
    },
    { id: "mq.reconnect", from: "RECONNECTING", on: "reconnect-due", to: "CONNECTING", timer: "reconnect", source: `${MQ}/client.js:937-950` },
    {
      id: "mq.close",
      from: ["DISCONNECTED", "CONNECTING", "CONNECTED", "CLOSING", "RECONNECTING"],
      on: "close",
      to: "DISCONNECTING",
      source: `${MQ}/client.js:773-835`,
    },
    {
      id: "mq.disconnecting",
      from: "DISCONNECTING",
      on: ["rx.connack", "rx.pingresp", "rx.ack", "rx.publish", "rx.disconnect", "ping-due", "connect-timeout", "keepalive-timeout", "drop"],
      to: "DISCONNECTING",
      note: "end() waits for the packets in flight and for the close of the stream. The timers of the connection can still end in that time",
    },
    { id: "mq.end", from: "DISCONNECTING", on: "end", to: "DISCONNECTED", source: `${MQ}/client.js:788-811` },
  ],
  over: {
    machine: "systems.machine.linux-tcp",
    states: { CONNECTED: "ESTABLISHED" },
    sets: {},
    ends: "drop",
    note: "MQTT.js sets no socket option, thus the keepalive sysctls of the namespace do not reach the socket",
  },
  observe: {
    marks: {
      fidelity: "derived",
      states: MARK_STATES,
      note: "a test computes the marks ending, closing, stream, connected and timer from the client and its events (refer to MARKS in mqttjs.ts), and joins them by a space",
    },
  },
} satisfies Machine);
