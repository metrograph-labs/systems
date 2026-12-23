import type { Machine } from "@mark1russell7/automata";
import { algebraProblems, detection, machineProblems, realizationOf, timerOf, transitionOn } from "@mark1russell7/automata";
import { machineSchema } from "@mark1russell7/automata/schema";
import { replay } from "@mark1russell7/automata/replay";
import { describe, expect, it } from "vitest";
import * as root from "./index.ts";
import {
  CONNECT_NODE_SESSION,
  DEADLINE_CALL,
  DHCP_CLIENT,
  FAYE_CLIENT,
  HAPROXY_TCP,
  IOREDIS_STATUS,
  KUBELET_READINESS,
  LINUX_TCP,
  MACHINES,
  MANIFESTATIONS,
  MQTTJS_CLIENT,
  PGPOOL_SESSION,
  PROCEDURES_WS_SERVER,
  SOCKJS_CLIENT,
  SUPAVISOR_CLIENT,
  SUPAVISOR_SERVER,
  UNDICI_RETRY,
  WEBSOCKET_NODE_CLIENT,
  WS_CLIENT,
} from "./index.ts";

/** This function gives the values of the knobs of a document at its defaults. A knob at its off value has no bound. */
const defaults = (doc: Machine) => (name: string) => {
  const knob = doc.knobs[name];
  if (knob === undefined || knob.unit === null || knob.default === null) return undefined;
  return { value: knob.off !== undefined && knob.default === knob.off ? ("infinite" as const) : knob.default, unit: knob.unit };
};

describe("the machine documents", () => {
  it("holds each document once, by its identifier, each a consistent mark1russell7.machine/1 document", () => {
    const documents = Object.values(root).filter(
      (value): value is Machine => typeof value === "object" && value !== null && "format" in value,
    );
    expect(documents.length).toBe(57);
    expect(Object.keys(MACHINES).sort()).toEqual(documents.map((doc) => doc.id).sort());
    for (const [id, doc] of Object.entries(MACHINES)) {
      expect(doc.id, id).toBe(id);
      expect(doc.format, id).toBe("mark1russell7.machine/1");
      expect(machineSchema.safeParse(doc).success, id).toBe(true);
      expect(machineProblems(doc), id).toEqual([]);
      expect(algebraProblems(doc), id).toEqual([]);
      expect(doc.sources.length, id).toBeGreaterThan(0);
    }
    // the format is a contract: a document in another format is refused
    expect(machineSchema.safeParse({ ...LINUX_TCP, format: "another.machine/1" }).success).toBe(false);
  });

  it("names the machine below each document by its identifier in a graph, and each one is a document here", () => {
    for (const doc of Object.values(MACHINES)) {
      if (doc.over === undefined) continue;
      expect(doc.over.machine, doc.id).toMatch(/^systems\.machine\./);
      const lower = MACHINES[doc.over.machine.replace(/^systems\.machine\./, "")];
      expect(lower, doc.id).toBeDefined();
      // each state of the document is on a state of the machine below
      for (const state of Object.values(doc.over.states)) expect(lower!.states[state], `${doc.id} on ${state}`).toBeDefined();
    }
  });

  it("lets through only events of Linux TCP, for each manifestation", () => {
    expect(Object.keys(MANIFESTATIONS).sort()).toEqual(["blackhole", "freeze-process"]);
    for (const [name, events] of Object.entries(MANIFESTATIONS))
      for (const event of events) expect(LINUX_TCP.events[event], `${name}: ${event}`).toBeDefined();
  });

  it("checks what a machine says of the machine it runs on: its states, its end, what it sets", () => {
    const ioredis = IOREDIS_STATUS;
    expect(ioredis.over?.machine).toBe("systems.machine.linux-tcp");
    const wrong: Machine = {
      ...ioredis,
      over: {
        machine: "systems.machine.linux-tcp",
        states: { asleep: "ESTABLISHED" },
        sets: { keepidle: { knob: "nonesuch", unit: "s" } },
        ends: "stream.vanished",
      },
    };
    expect(machineProblems(wrong)).toEqual([
      "over: state asleep",
      "over: ends stream.vanished",
      "over: sets keepidle from knob nonesuch",
    ]);
  });

  it("gives Pgpool-II no timer that ends a query in flight, and a probe of the client each 30 s", () => {
    const doc = PGPOOL_SESSION;
    const values = (name: string) => {
      const knob = doc.knobs[name];
      if (knob === undefined || knob.unit === null || knob.default === null) return undefined;
      return { value: knob.off !== undefined && knob.default === knob.off ? ("infinite" as const) : knob.default, unit: knob.unit };
    };
    // a wait for the backend: the probe starts again each 30 s, thus it is no detector
    const waiting = detection(doc, { state: "waiting", inFlight: true }, { name: "blackhole", passes: [] }, values);
    expect(waiting.detectors).toEqual([]);
    expect(doc.timers["probe"]?.backoff).toEqual({ resets: ["enter:waiting"] });
    expect(timerOf(doc, "probe", values).duration).toEqual({ value: 30, unit: "s" });
    // between two queries: client_idle_limit is off at the defaults, and one tick after its limit when set
    expect(timerOf(doc, "client_idle_limit", values).duration).toEqual({ value: "infinite", unit: "s" });
    const set = (name: string) => (name === "client_idle_limit" ? { value: 12, unit: "s" } : values(name));
    expect(timerOf(doc, "client_idle_limit", set).duration).toEqual({ value: 13, unit: "s" });
    // the FIN of the backend ends the session with a FATAL error, and a reset with a request of failover
    expect(doc.transitions.find((t) => t.id === "pps.backend-eof")).toMatchObject({ to: "ended", errno: "XX000", emits: ["tx.error"] });
    expect(doc.transitions.find((t) => t.id === "pps.backend-error")).toMatchObject({ to: "ended", emits: ["tx.failover"] });
  });

  it("gives Supavisor a heartbeat of an idle client each 60 s, and no idle timer that ends a session", () => {
    const client = SUPAVISOR_CLIENT;
    const values = defaults(client);
    // between two transactions the heartbeat starts again each 60 s, thus it is no detector of the client
    const idle = detection(client, { state: "idle", inFlight: false }, { name: "blackhole", passes: [] }, values);
    expect(idle.detectors).toEqual([]);
    expect(timerOf(client, "heartbeat", values).duration).toEqual({ value: 60, unit: "s" });
    expect(client.timers["heartbeat"]?.backoff).toEqual({ resets: ["enter:idle"] });
    // client_idle_timeout fires an event that no clause takes: the document gives it no timer
    expect(Object.values(client.timers).some((timer) => "knob" in timer.duration && timer.duration.knob === "client_idle_timeout")).toBe(false);
    // a checkout waits 15 s for a server connection, then FATAL XX000
    expect(timerOf(client, "checkout_timeout", values).duration).toEqual({ value: 15000, unit: "ms" });
    expect(client.transitions.find((t) => t.id === "scl.checkout-timed-out")).toMatchObject({ to: "ended", errno: "XX000", emits: ["tx.error"] });
  });

  it("gives a server connection of Supavisor a connect of 5 s, FATAL 08006 at a failure, and no keepalive", () => {
    const server = SUPAVISOR_SERVER;
    const values = defaults(server);
    expect(timerOf(server, "connect_timeout", values).duration).toEqual({ value: 5000, unit: "ms" });
    expect(timerOf(server, "cooldown", values).duration).toEqual({ value: 2500, unit: "ms" });
    expect(server.transitions.find((t) => t.id === "ssv.connect-failed")).toMatchObject({ to: "ended", errno: "08006" });
    // the server socket has no keepalive: keepidle has no bound
    expect(values("keepalive_idle")).toEqual({ value: "infinite", unit: "s" });
    expect(server.over?.states["connecting"]).toBe("SYN_SENT");
  });

  it("gives MQTT.js a PINGREQ after the keepalive, a drop after 1.5 keepalives, and a state for each set of marks", () => {
    const doc = MQTTJS_CLIENT;
    const values = defaults(doc);
    // one tick is half of the keepalive of 60 s: two ticks write PINGREQ, three ticks destroy the stream
    expect(timerOf(doc, "ping", values).duration).toEqual({ value: 60000, unit: "ms" });
    expect(timerOf(doc, "keepalive", values).duration).toEqual({ value: 90000, unit: "ms" });
    const odd = (name: string) => (name === "keepalive" ? { value: 5, unit: "s" } : values(name));
    expect(timerOf(doc, "keepalive", odd).duration).toEqual({ value: 7500, unit: "ms" });
    expect(timerOf(doc, "reconnect", values).duration).toEqual({ value: 1000, unit: "ms" });
    // the view has each subset of the five marks, in their order, and the first rule that applies gives the state
    const view = doc.observe?.["marks"]?.states ?? {};
    expect(Object.keys(view)).toHaveLength(32);
    expect(view[""]).toBe("DISCONNECTED");
    expect(view["stream"]).toBe("CONNECTING");
    expect(view["stream connected"]).toBe("CONNECTED");
    expect(view["closing connected timer"]).toBe("CLOSING");
    expect(view["timer"]).toBe("RECONNECTING");
    expect(view["ending closing stream connected timer"]).toBe("DISCONNECTING");
    for (const state of Object.values(view)) expect(doc.states[state], state).toBeDefined();
  });

  it("gives sockjs-client a time limit of 8 s for /info, a time limit for each transport from the RTO, and a state for each value of the marks", () => {
    const doc = SOCKJS_CLIENT;
    const at = (rtt: number, timeout = 0) => (name: string) =>
      name === "rtt" ? { value: rtt, unit: "ms" } : name === "timeout" ? { value: timeout, unit: "ms" } : defaults(doc)(name);
    // the request of /info starts in a timer of 0 ms (1 ms on Node), then its own timer of 8 s
    expect(timerOf(doc, "info", at(10)).duration).toEqual({ value: 8001, unit: "ms" });
    // the RTO is 300 + rtt up to 100 ms, and 4 * rtt above it, times 2 round trips
    expect(timerOf(doc, "transport", at(10)).duration).toEqual({ value: 620, unit: "ms" });
    expect(timerOf(doc, "transport", at(100)).duration).toEqual({ value: 800, unit: "ms" });
    expect(timerOf(doc, "transport", at(250)).duration).toEqual({ value: 2000, unit: "ms" });
    // the option timeout is the smallest time limit
    expect(timerOf(doc, "transport", at(10, 5000)).duration).toEqual({ value: 5000, unit: "ms" });
    // a failure of a transport in OPENING starts the next one, and the last failure closes the socket
    expect(doc.transitions.filter((t) => t.from === "OPENING" && t.on.includes("transport-close")).map((t) => t.to).sort()).toEqual(["CLOSING", "OPENING"]);
    expect(transitionOn(doc, "OPENING", "rx.open")).toMatchObject({ to: "OPEN" });
    expect(transitionOn(doc, "OPEN", "rx.open")).toMatchObject({ to: "CLOSING" });
    expect(transitionOn(doc, "CLOSING", "closed")).toMatchObject({ to: "CLOSED" });
    // the client has no heartbeat timer, and only the open frame clears a transport timer
    expect(Object.keys(doc.timers).sort()).toEqual(["info", "transport"]);
    expect(doc.timers["transport"]?.cancels).toEqual(["rx.open"]);
    const view = doc.observe?.["marks"]?.states ?? {};
    expect(view).toEqual({ "connecting info": "INFO", "connecting transport": "OPENING", "open transport": "OPEN", closing: "CLOSING", closed: "CLOSED" });
    expect(new Set(Object.values(view))).toEqual(new Set(Object.keys(doc.states)));
  });

  it("gives the ws client a close timer of 30 s, no handshake timer by default, and a state for each value of readyState", () => {
    const doc = WS_CLIENT;
    // the close timer is the option closeTimeout, 30000 ms by default, and only the close of the socket clears it
    expect(timerOf(doc, "close", defaults(doc)).duration).toEqual({ value: 30000, unit: "ms" });
    expect(doc.timers["close"]?.cancels).toEqual(["socket-close"]);
    // the handshake has a timer only with the option handshakeTimeout
    expect(doc.knobs["handshake_timeout"]).toMatchObject({ default: null, off: 0 });
    expect(timerOf(doc, "handshake", (name) => (name === "handshake_timeout" ? { value: 5000, unit: "ms" } : defaults(doc)(name))).duration).toEqual({ value: 5000, unit: "ms" });
    // a reply 101 opens the socket or aborts it, and each other end of the handshake aborts it
    expect(doc.transitions.filter((t) => t.from === "CONNECTING" && t.on.includes("rx.upgrade")).map((t) => t.to).sort()).toEqual(["CLOSING", "OPEN"]);
    for (const on of ["rx.response", "connect-error", "handshake-timeout", "close", "terminate"]) expect(transitionOn(doc, "CONNECTING", on), on).toMatchObject({ to: "CLOSING" });
    for (const on of ["close", "rx.close", "socket-close", "tx-error"]) {
      expect(transitionOn(doc, "OPEN", on), on).toMatchObject({ to: "CLOSING" });
      expect(transitionOn(doc, "CLOSING", on), on).toMatchObject({ to: "CLOSING" });
    }
    expect(transitionOn(doc, "OPEN", "rx.message")).toMatchObject({ to: "OPEN" });
    expect(transitionOn(doc, "CLOSING", "closed")).toMatchObject({ to: "CLOSED" });
    const view = doc.observe?.["readyState"]?.states ?? {};
    expect(view).toEqual({ "0": "CONNECTING", "1": "OPEN", "2": "CLOSING", "3": "CLOSED" });
    expect(new Set(Object.values(view))).toEqual(new Set(Object.keys(doc.states)));
  });

  it("gives the faye client a close timer of 30 s, no handshake timer, and a state for each value of readyState", () => {
    const doc = FAYE_CLIENT;
    // the close timer is the field API.CLOSE_TIMEOUT, and only _finalizeClose clears it
    expect(timerOf(doc, "close", defaults(doc)).duration).toEqual({ value: 30000, unit: "ms" });
    expect(doc.timers["close"]).toMatchObject({ arms: ["close"], cancels: ["closed"], fires: "close-timeout" });
    expect(Object.keys(doc.timers)).toEqual(["close"]);
    // a reply 101 opens the socket, and each other end of the handshake starts the close
    expect(transitionOn(doc, "CONNECTING", "rx.upgrade")).toMatchObject({ to: "OPEN" });
    for (const on of ["rx.response", "close"]) expect(transitionOn(doc, "CONNECTING", on), on).toMatchObject({ to: "CLOSING" });
    for (const on of ["close", "rx.close", "rx.error"]) expect(transitionOn(doc, "OPEN", on), on).toMatchObject({ to: "CLOSING" });
    // _finalizeClose sets CLOSED from each state, and the socket events tell no change of their own
    for (const state of ["CONNECTING", "OPEN", "CLOSING"]) {
      expect(transitionOn(doc, state, "closed"), state).toMatchObject({ to: "CLOSED" });
      for (const on of ["socket-end", "socket-error", "socket-close"]) expect(transitionOn(doc, state, on), `${state} ${on}`).toMatchObject({ to: state });
    }
    expect(transitionOn(doc, "CLOSING", "close-timeout")).toMatchObject({ to: "CLOSING", timer: "close" });
    const view = doc.observe?.["readyState"]?.states ?? {};
    expect(view).toEqual({ "0": "CONNECTING", "1": "OPEN", "2": "CLOSING", "3": "CLOSED" });
    expect(new Set(Object.values(view))).toEqual(new Set(Object.keys(doc.states)));
  });

  it("replays the traces of the main cases of the faye client, and refuses a close frame before the open", () => {
    /** This function replays the steps of one trace, each `from on to`, against the document. */
    const problems = (steps: readonly string[]) =>
      replay(
        FAYE_CLIENT,
        steps.map((step) => {
          const [from = "", on = "", to = ""] = step.split(" ");
          return { instance: "faye 1", from, on, to };
        }),
      );
    const cases: Record<string, readonly string[]> = {
      // the server sends a message and a close frame: the driver answers it, and _beginClose destroys the socket in the same task
      "a server close": ["CONNECTING rx.upgrade OPEN", "OPEN rx.message OPEN", "OPEN rx.close CLOSING", "CLOSING closed CLOSED"],
      // close() sends a close frame, and the close frame of the server ends the close
      "a client close": ["CONNECTING rx.upgrade OPEN", "OPEN close CLOSING", "CLOSING rx.close CLOSING", "CLOSING closed CLOSED"],
      // the driver gives error, then close, for a reply that is not 101
      "a handshake refused": ["CONNECTING rx.response CLOSING", "CLOSING closed CLOSED"],
      // an error of the socket calls _finalizeClose, which sets CLOSED with no CLOSING
      "a connect error": ["CONNECTING socket-error CONNECTING", "CONNECTING closed CLOSED"],
      // the driver gives close at once in close(), and _beginClose destroys the socket
      "a close in CONNECTING": ["CONNECTING close CLOSING", "CLOSING closed CLOSED"],
      // close() at the time limit of a session, then the close timer ends: no close frame came back
      "a close at the time limit": ["CONNECTING rx.upgrade OPEN", "OPEN close CLOSING", "CLOSING close-timeout CLOSING", "CLOSING closed CLOSED"],
      "a frame that the driver refuses": ["CONNECTING rx.upgrade OPEN", "OPEN rx.error CLOSING", "CLOSING closed CLOSED"],
      "an end of the socket in OPEN": ["CONNECTING rx.upgrade OPEN", "OPEN socket-end OPEN", "OPEN closed CLOSED"],
    };
    for (const [name, steps] of Object.entries(cases)) expect(problems(steps), name).toEqual([]);
    // the driver reads frames only after the open, and close() in CONNECTING gives no close frame
    expect(problems(["CONNECTING rx.close CLOSING"])).toEqual(["faye 1: faye-client has no transition from CONNECTING on rx.close to CLOSING"]);
    // _finalizeClose, not the end of the socket, sets CLOSED
    expect(problems(["OPEN socket-end CLOSED"])).toEqual(["faye 1: faye-client has no transition from OPEN on socket-end to CLOSED"]);
  });

  it("gives the WebSocket-Node client a close timer of 5 s, no handshake timer, and a state for each value of the field state", () => {
    const doc = WEBSOCKET_NODE_CLIENT;
    // the close timer is the option closeTimeout of the client, and only close() in OPEN arms it
    expect(timerOf(doc, "close", defaults(doc)).duration).toEqual({ value: 5000, unit: "ms" });
    expect(doc.timers["close"]).toMatchObject({ arms: ["close"], fires: "close-timeout" });
    expect(Object.keys(doc.timers)).toEqual(["close"]);
    // a reply 101 makes the connection, and each other end of the handshake gives no connection
    expect(transitionOn(doc, "CONNECTING", "rx.upgrade")).toMatchObject({ to: "OPEN" });
    for (const on of ["rx.response", "connect-error", "abort"]) expect(transitionOn(doc, "CONNECTING", on), on).toMatchObject({ to: "CLOSED" });
    expect(transitionOn(doc, "OPEN", "close")).toMatchObject({ to: "ENDING" });
    expect(transitionOn(doc, "OPEN", "rx.close")).toMatchObject({ to: "PEER_REQUESTED_CLOSE" });
    // a socket error, the close timer and the answer to close() set CLOSED before the event close
    for (const state of ["OPEN", "PEER_REQUESTED_CLOSE", "ENDING"]) expect(transitionOn(doc, state, "socket-error"), state).toMatchObject({ to: "CLOSED" });
    expect(transitionOn(doc, "ENDING", "close-timeout")).toMatchObject({ to: "CLOSED", timer: "close" });
    expect(transitionOn(doc, "ENDING", "rx.close")).toMatchObject({ to: "CLOSED" });
    // drop() and the close of the socket give the event close in the same call: the event closed holds the change
    for (const state of ["OPEN", "PEER_REQUESTED_CLOSE", "ENDING", "CLOSED"]) {
      expect(transitionOn(doc, state, "closed"), state).toMatchObject({ to: "CLOSED" });
      for (const on of ["drop", "socket-close", "socket-end"]) expect(transitionOn(doc, state, on), `${state} ${on}`).toMatchObject({ to: state });
    }
    const view = doc.observe?.["state"]?.states ?? {};
    expect(view).toEqual({ connecting: "CONNECTING", open: "OPEN", peer_requested_close: "PEER_REQUESTED_CLOSE", ending: "ENDING", closed: "CLOSED" });
    expect(new Set(Object.values(view))).toEqual(new Set(Object.keys(doc.states)));
  });

  it("replays the traces of the main cases of the WebSocket-Node client, and the frames that run after a close frame of the server", () => {
    /** This function replays the steps of one trace, each `from on to`, against the document. */
    const problems = (steps: readonly string[]) =>
      replay(
        WEBSOCKET_NODE_CLIENT,
        steps.map((step) => {
          const [from = "", on = "", to = ""] = step.split(" ");
          return { instance: "websocket 1", from, on, to };
        }),
      );
    const cases: Record<string, readonly string[]> = {
      // the server sends a message and a close frame: the connection answers it, then the socket closes
      "a server close": ["CONNECTING rx.upgrade OPEN", "OPEN rx.message OPEN", "OPEN rx.close PEER_REQUESTED_CLOSE", "PEER_REQUESTED_CLOSE socket-close PEER_REQUESTED_CLOSE", "PEER_REQUESTED_CLOSE closed CLOSED"],
      // close() sends a close frame and reads no more frames: the close of the socket by the server ends it
      "a client close": ["CONNECTING rx.upgrade OPEN", "OPEN close ENDING", "ENDING socket-end ENDING", "ENDING socket-close ENDING", "ENDING closed CLOSED"],
      // no FIN came back in 5 s: the close timer sets CLOSED, then the socket closes
      "a close at the time limit": ["CONNECTING rx.upgrade OPEN", "OPEN close ENDING", "ENDING close-timeout CLOSED", "CLOSED socket-close CLOSED", "CLOSED closed CLOSED"],
      "a handshake refused": ["CONNECTING rx.response CLOSED"],
      "a connect error": ["CONNECTING connect-error CLOSED"],
      "an abort in CONNECTING": ["CONNECTING abort CLOSED"],
      // drop() sends a close frame, sets CLOSED and gives the event close in one call
      "a frame that the connection refuses": ["CONNECTING rx.upgrade OPEN", "OPEN rx.error OPEN", "OPEN closed CLOSED", "CLOSED socket-close CLOSED"],
      // the connection ends its side, then the socket closes
      "an end of the socket in OPEN": ["CONNECTING rx.upgrade OPEN", "OPEN socket-end OPEN", "OPEN socket-close OPEN", "OPEN closed CLOSED"],
      // a reset sets CLOSED at once, and the event close comes at the close of the socket
      "a socket error in OPEN": ["CONNECTING rx.upgrade OPEN", "OPEN socket-error CLOSED", "CLOSED socket-close CLOSED", "CLOSED closed CLOSED"],
    };
    for (const [name, steps] of Object.entries(cases)) expect(problems(steps), name).toEqual([]);
    // a frame that the connection parsed before the close frame ran comes after it (the Autobahn cases of the wirelab gate)
    const late = ["CONNECTING rx.upgrade OPEN", "OPEN rx.close PEER_REQUESTED_CLOSE", "PEER_REQUESTED_CLOSE rx.ping PEER_REQUESTED_CLOSE"];
    expect(problems([...late, "PEER_REQUESTED_CLOSE rx.message PEER_REQUESTED_CLOSE", "PEER_REQUESTED_CLOSE rx.close PEER_REQUESTED_CLOSE"])).toEqual([]);
    // no frame opens the connection again
    expect(problems(["PEER_REQUESTED_CLOSE rx.message OPEN"])).toEqual([
      "websocket 1: websocket-node-client has no transition from PEER_REQUESTED_CLOSE on rx.message to OPEN",
    ]);
    // the close of the socket, not its end, sets CLOSED
    expect(problems(["OPEN socket-end CLOSED"])).toEqual(["websocket 1: websocket-node-client has no transition from OPEN on socket-end to CLOSED"]);
  });

  it("gives a DHCP client three timers from the start of its lease, and waits that halve down to 60 s", () => {
    const doc = DHCP_CLIENT;
    const at = (lease: number) => (name: string) => (name === "lease" ? { value: lease, unit: "s" } : defaults(doc)(name));
    const day = at(86_400);
    // the server does not answer: T1, then T2, then the end of the lease
    const silent = detection(doc, { state: "BOUND", inFlight: false }, { name: "blackhole", passes: [] }, day);
    expect(silent.detectors.map(({ timer, duration }) => [timer, duration])).toEqual([
      ["t1", { value: 43_200, unit: "s" }],
      ["t2", { value: 75_600, unit: "s" }],
      ["expiry", { value: 86_400, unit: "s" }],
    ]);
    // a DHCPACK or a DHCPNAK stops each wait of a request
    for (const timer of ["retransmit", "renew", "rebind"]) for (const on of ["rx.ack", "rx.nak"]) expect(doc.timers[timer]?.cancels, timer).toContain(on);
    const waits = (timer: string, values: ReturnType<typeof at>, count: number) => Array.from({ length: count }, (_, fired) => (timerOf(doc, timer, values, fired).duration as { readonly value: number }).value);
    expect(waits("retransmit", day, 6)).toEqual([4, 8, 16, 32, 64, 64]);
    expect(waits("renew", day, 4)).toEqual([16_200, 8_100, 4_050, 2_025]);
    expect(waits("rebind", day, 3)).toEqual([5_400, 2_700, 1_350]);
    // a lease of 10 minutes: half of the time that is left goes under 60 s at the third wait of the renewal
    expect(waits("renew", at(600), 4)).toEqual([112.5, 60, 60, 60]);
    for (const lease of [600, 3_600, 86_400]) for (const timer of ["renew", "rebind"]) for (const wait of waits(timer, at(lease), 12)) expect(wait).toBeGreaterThanOrEqual(60);
  });

  it("replays the life of a lease, and permits no use of the address after its end", () => {
    /** This function replays the steps of one trace, each `from on to`, against the document. */
    const problems = (steps: readonly string[]) =>
      replay(
        DHCP_CLIENT,
        steps.map((step) => {
          const [from = "", on = "", to = ""] = step.split(" ");
          return { instance: "client 1", from, on, to };
        }),
      );
    const bound = ["INIT app.start SELECTING", "SELECTING rx.offer SELECTING", "SELECTING app.request REQUESTING", "REQUESTING rx.ack BOUND"];
    const cases: Record<string, readonly string[]> = {
      "a renewal": [...bound, "BOUND timer.t1 RENEWING", "RENEWING rx.ack BOUND"],
      "a server that is gone, and a second one that answers": [...bound, "BOUND timer.t1 RENEWING", "RENEWING timer.renew-again RENEWING", "RENEWING timer.t2 REBINDING", "REBINDING rx.ack BOUND"],
      "no server until the end": [...bound, "BOUND timer.t1 RENEWING", "RENEWING timer.t2 REBINDING", "REBINDING timer.rebind-again REBINDING", "REBINDING timer.expiry INIT", "INIT app.start SELECTING"],
      "a refused renewal": [...bound, "BOUND timer.t1 RENEWING", "RENEWING rx.nak INIT"],
      "a restart in a different network": ["INIT-REBOOT app.start REBOOTING", "REBOOTING rx.nak INIT"],
      "an address in use": [...bound, "BOUND local.conflict INIT"],
      "a release": [...bound, "BOUND app.release RELEASED"],
    };
    for (const [name, steps] of Object.entries(cases)) expect(problems(steps), name).toEqual([]);
    expect(problems(["REBINDING timer.expiry BOUND"])).toEqual(["client 1: dhcp-client has no transition from REBINDING on timer.expiry to BOUND"]);
    expect(problems(["INIT rx.ack BOUND"])).toEqual(["client 1: dhcp-client has no transition from INIT on rx.ack to BOUND"]);
  });

  it("gives the session manager of connect-node no PING at its defaults, and a state for each value of state()", () => {
    const doc = CONNECT_NODE_SESSION;
    expect(timerOf(doc, "connect", defaults(doc)).duration).toEqual({ value: 20_000, unit: "ms" });
    expect(timerOf(doc, "ping-timeout", defaults(doc)).duration).toEqual({ value: 15_000, unit: "ms" });
    expect(timerOf(doc, "idle", defaults(doc)).duration).toEqual({ value: 900_000, unit: "ms" });
    expect(defaults(doc)("ping_interval")).toEqual({ value: "infinite", unit: "ms" });
    const view = doc.observe?.["state"]?.states ?? {};
    expect(new Set(Object.values(view))).toEqual(new Set(Object.keys(doc.states)));
  });

  it("replays the traces of the session manager of connect-node, with the two faults of its abort", () => {
    /** This function replays the steps of one trace, each `from on to`, against the document. */
    const problems = (steps: readonly string[]) =>
      replay(
        CONNECT_NODE_SESSION,
        steps.map((step) => {
          const [from = "", on = "", to = ""] = step.split(" ");
          return { instance: "manager 1", from, on, to };
        }),
      );
    const call = ["closed app.request connecting", "connecting socket.connect idle", "idle stream.open open", "open stream.close idle"];
    const cases: Record<string, readonly string[]> = {
      "a call, then the idle timer": [...call, "idle timer.idle closed"],
      "a refused connect, then a new one": ["closed app.request connecting", "connecting connect.error error", "error app.request connecting", "connecting timer.connect error"],
      "a GOAWAY with no stream": [...call, "idle rx.goaway closed"],
      "a GOAWAY with a stream, then a request": [...call.slice(0, 3), "open rx.goaway open", "open app.request connecting", "connecting socket.connect idle"],
      "a check of the session": [...call, "idle app.request verifying", "verifying rx.ping-ack idle", "idle stream.open open"],
      "a check with no answer": [...call, "idle app.request verifying", "verifying timer.ping-timeout error", "error verify.failed connecting"],
      "an abort with a reason": [...call, "idle app.abort error"],
      "an abort of the connect, then a request in a later task": ["closed app.request connecting", "connecting app.abort closed", "closed connect.aborted closed", "closed app.request connecting"],
      // the first fault: the end of the first connect clears the second connect
      "an abort of the connect, then a request in the same task": ["closed app.request connecting", "connecting app.abort closed", "closed app.request connecting", "connecting connect.aborted closed"],
      // the second fault: the check that the abort ended opens a new connection
      "an abort in a check": [...call, "idle app.request verifying", "verifying app.abort closed", "closed verify.failed connecting"],
    };
    for (const [name, steps] of Object.entries(cases)) expect(problems(steps), name).toEqual([]);
    // the idle timer does not end a session with a stream
    expect(problems(["open timer.idle closed"])).toEqual(["manager 1: connect-node-session has no transition from open on timer.idle to closed"]);
  });

  it("gives HAProxy in TCP mode a timer on each side that bytes reset, and a FIN at each timeout", () => {
    const doc = HAPROXY_TCP;
    const at = (client: number, server: number) => (name: string) =>
      name === "timeout_client" ? { value: client, unit: "s" } : name === "timeout_server" ? { value: server, unit: "s" } : defaults(doc)(name);
    // each timer is its timeout, one ms of the clock and one step of the loop early or late
    const client = timerOf(doc, "timeout_client", at(5, 30));
    expect(client.duration).toEqual({ value: 5, unit: "s" });
    for (const bound of [client.lateness, client.early]) expect(bound && "value" in bound ? bound.value : undefined).toBeCloseTo(0.011, 9);
    expect(timerOf(doc, "timeout_server", at(5, 30)).duration).toEqual({ value: 30, unit: "s" });
    // the earlier timer forgets an idle connection, and 0 turns a timer off
    expect(realizationOf(doc, "systems.mechanism.middlebox-idle", at(5, 30))?.duration).toEqual({ value: 5, unit: "s" });
    expect(realizationOf(doc, "systems.mechanism.middlebox-idle", at(0, 30))?.duration).toEqual({ value: 30, unit: "s" });
    expect(timerOf(doc, "timeout_client", at(0, 30)).duration).toEqual({ value: "infinite", unit: "s" });
    // only bytes reset a timer: a read from its side, or a send to it. No keepalive probe is an event
    expect(doc.timers["timeout_client"]?.arms).toEqual(["local.accept", "rx.client-data", "tx.client-data"]);
    expect(doc.timers["timeout_server"]?.arms).toEqual(["local.dialed", "rx.upstream-data", "tx.upstream-data"]);
    expect(Object.keys(doc.events).filter((event) => event.includes("keepalive"))).toEqual([]);
    // timeout server sends a FIN to the client at once; timeout client sends it after the end of the server side
    expect(transitionOn(doc, "linked", "timer.server")).toMatchObject({ to: "ended", emits: ["tx.client-fin"] });
    expect(transitionOn(doc, "linked", "timer.client")).toMatchObject({ to: "upstream-shut", emits: ["tx.upstream-fin"] });
    expect(transitionOn(doc, "upstream-shut", "peer.upstream-fin")).toMatchObject({ to: "ended", emits: ["tx.client-fin"] });
    // the WebSocket server answers that FIN with its own
    expect(transitionOn(PROCEDURES_WS_SERVER, "OPEN", "rx.fin")).toMatchObject({ to: "CLOSED", emits: ["tx.fin"] });
  });

  it("gives the delay of a retry of the RetryAgent of undici: the Retry-After capped at 30 s, or the backoff", () => {
    const retry = UNDICI_RETRY;
    const at = (retryAfter: number) => (name: string) =>
      name === "retry_after" ? { value: retryAfter, unit: "s" } : name === "hz" ? { value: 1000, unit: "Hz" } : defaults(retry)(name);
    // a Retry-After of 5 s: 5 s, late by the slack of epoll (5 ms), 1 ms of the loop clock and one jiffy
    expect(timerOf(retry, "retry_after", at(5))).toEqual({
      duration: { value: 5000, unit: "ms" },
      lateness: { value: 7, unit: "ms" },
      early: { value: 2, unit: "ms" },
    });
    // a Retry-After of 60 s: the cap of 30 s, thus the retry comes 30 s early
    expect(timerOf(retry, "retry_after", at(60)).duration).toEqual({ value: 30000, unit: "ms" });
    expect(timerOf(retry, "retry_after", at(60)).lateness).toEqual({ value: 32, unit: "ms" });
    // no Retry-After: 0.5, 1, 2, 4 and 8 s, and the cap after them
    expect([0, 1, 2, 3, 4, 6].map((fired) => timerOf(retry, "backoff", at(0), fired).duration)).toEqual(
      [500, 1000, 2000, 4000, 8000, 30000].map((value) => ({ value, unit: "ms" })),
    );
    expect(retry.transitions.find((t) => t.id === "ur.give-up")).toMatchObject({ to: "FAILED", errno: "UND_ERR_REQ_RETRY" });
  });

  it("lets only a timer with a backoff read how many times it has fired", () => {
    const tcp = LINUX_TCP;
    expect(tcp.timers["retransmit"]?.backoff).toEqual({ resets: ["rx.ack"] });
    const wrong: Machine = {
      ...tcp,
      knobs: { ...tcp.knobs, fired: { key: "fired", scope: "socket", unit: "count", default: 0 } },
      timers: {
        ...tcp.timers,
        retransmit: { ...tcp.timers["retransmit"]!, backoff: undefined },
        keepalive: { ...tcp.timers["keepalive"]!, backoff: { resets: ["rx.nonesuch"] } },
      },
    };
    expect(machineProblems(wrong)).toEqual([
      "knob fired: the name is a backoff timer's count of its firings",
      "timer retransmit: reads fired, but has no backoff",
      "timer keepalive: backoff resets on rx.nonesuch",
    ]);
  });
});

describe("the call with a deadline, and the readiness probe of the kubelet", () => {
  const s = (value: number) => ({ value, unit: "s" });
  const values = (given: Readonly<Record<string, { value: number; unit: string }>>) => (name: string) => given[name];

  it("gives the time from one try of a call to the next: its deadline, then a backoff that doubles up to its cap", () => {
    expect(DEADLINE_CALL.knobs["timeout"]).toMatchObject({ default: null, off: 0 });
    const call = values({ timeout: { value: 1000, unit: "ms" }, backoff: { value: 200, unit: "ms" }, backoff_cap: { value: 500, unit: "ms" } });
    const waits = [0, 1, 2, 3].map((fired) => timerOf(DEADLINE_CALL, "retry", call, fired).duration);
    expect(waits).toEqual([1200, 1400, 1500, 1500].map((value) => ({ value, unit: "ms" })));
    expect(timerOf(DEADLINE_CALL, "deadline", call).duration).toEqual({ value: 1000, unit: "ms" });
    // a timeout of 0 is no deadline
    expect(timerOf(DEADLINE_CALL, "deadline", values({ timeout: { value: 0, unit: "ms" } })).duration).toEqual({ value: "infinite", unit: "ms" });
    expect(DEADLINE_CALL.over?.machine).toBe("systems.machine.linux-tcp");
  });

  it("marks a pod unready one period, then threshold - 1 intervals, then a timeout after the fault, at the defaults of 1.37.0", () => {
    const probe = defaults(KUBELET_READINESS);
    expect([probe("period"), probe("threshold"), probe("timeout")]).toEqual([s(10), { value: 3, unit: "count" }, s(1)]);
    // 10 + 2 × 10 + 1: the first probe within one period, thus 21 s to 31 s
    expect(timerOf(KUBELET_READINESS, "unready", probe)).toMatchObject({ duration: s(31), early: s(10) });
    expect(timerOf(KUBELET_READINESS, "probe", probe, 0).duration).toEqual(s(10));
  });

  it("starts the next probe at once after a probe longer than a period, as a Go ticker keeps one tick", () => {
    const slow = values({ period: s(2), threshold: { value: 3, unit: "count" }, timeout: s(5) });
    expect(timerOf(KUBELET_READINESS, "probe", slow, 0).duration).toEqual(s(5));
    // 2 + 2 × 5 + 5, not 3 × 2 + 5
    expect(timerOf(KUBELET_READINESS, "unready", slow).duration).toEqual(s(17));
  });
});
