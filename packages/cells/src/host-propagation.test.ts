import { HOST_TOPOLOGIES, type HostFault, type Lab, type OpenLab, type TimedFault } from "@mark1russell7/harness";
import { contextValue, defineContextKeys, withContext, withInternalCall } from "@mark1russell7/otel-ts/context";
import { startNodeTelemetry } from "@mark1russell7/otel-ts/node";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { localTransport, propagationGate, type PropagationTransport } from "@mark1russell7/rigor-testkit/propagation";
import { ROOT_CONTEXT, SpanKind, context, metrics, trace, type Histogram, type Meter } from "@opentelemetry/api";
import { Client, HttpTransport, hostPolicy, invokePath, outputValue, type ProcedureRegistry } from "@procedures/client";
import { WebSocketTransport } from "@procedures/client/node";
import { createPeer, type Peer } from "@procedures/peer";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hostRegistry } from "./host-procedures.ts";

// The propagation gate of rigor-testkit for the procedures of the host faults. The package has no server of its own, thus the
// gate puts the registry on a peer, as a host does. No lab starts: the lab of the play is false, and its faults take milliseconds.

vi.mock("@mark1russell7/harness", async (original) => {
  const harness = await original<typeof import("@mark1russell7/harness")>();
  const short = (time: TimedFault["start"]): TimedFault["start"] => ({ ...time, value: time.value / 1000 });
  const playFaults: typeof harness.playFaults = (lab, faults, onEdge) => harness.playFaults(lab, faults.map(({ fault, start, end }) => ({ fault, start: short(start), end: short(end) })), onEdge);
  return { ...harness, playFaults };
});

const KEY = "request.id";
const capture = captureTelemetry({ sdk: "external" });
let telemetry: ReturnType<typeof startNodeTelemetry> | undefined;
let peer: Peer | undefined;
const clients: Client[] = [];

/** The handler of the gate, and the end of its run. A procedure starts it at its work. */
let handler: (() => Promise<void>) | undefined;
let ended: Promise<void> | undefined;
const atWork = (): Promise<void> => (ended = handler?.() ?? Promise.resolve());

/** This function gives a meter whose histograms also start the handler of the gate. `topology` and `plan` have no other port: they record their time at the end of their work, inside their span. */
const meterAtWork = (meter: Meter): Meter =>
  Object.assign(Object.create(meter) as Meter, {
    createHistogram: (...made: Parameters<Meter["createHistogram"]>): Histogram => {
      const histogram = meter.createHistogram(...made);
      return {
        record: (value, attributes, active) => {
          histogram.record(value, attributes, active);
          // the play starts the handler at its lab
          if (attributes?.["lab.host.procedure"] !== "lab.host.play") void atWork();
        },
      };
    },
  });

/** This lab starts the handler of the gate at the start of a fault: the last work of a play. */
const open: OpenLab = async () =>
  ({
    applyFault: async (_: HostFault) => {
      await atWork();
      return { t0: 1, t1: 2 };
    },
    liftFault: async (_: HostFault) => ({ t0: 3, t1: 4 }),
    probe: async () => ({ exec: async () => "link" }),
    close: async () => undefined,
  }) as unknown as Lab;

type Call = (name: string, input: unknown) => Promise<unknown>;
const calls: Record<"process" | "http" | "websocket", Call> = {} as never;

beforeAll(async () => {
  defineContextKeys({ [KEY]: { cardinality: "high", propagate: "internal" } });
  telemetry = startNodeTelemetry({ enabled: true, stopOnSignals: false, env: {}, traceExporter: capture.spanExporter, logExporter: capture.logExporter, metricReaders: [capture.metricReader] });
  const registry: ProcedureRegistry = hostRegistry({ open, meter: meterAtWork(metrics.getMeter("test")) });
  // the caller is the test itself, thus each call can set the baggage
  peer = await createPeer({ id: "host-faults-test", registry, policy: hostPolicy({ trustBaggage: () => true }), transports: [{ type: "http", port: 0 }, { type: "websocket", port: 0 }] });
  await peer.start();
  const portOf = (type: string): string => new URL(peer!.getEndpoints().find((each) => each.type === type)!.address).port;
  const over = (transport: HttpTransport | WebSocketTransport): Call => {
    const client = new Client({ transport });
    clients.push(client);
    return (operation, input) => client.call({ service: "lab.host", operation }, input);
  };
  calls.process = async (name, input) => outputValue(await invokePath(["lab", "host", name], input, { registry }));
  calls.http = over(new HttpTransport({ baseUrl: `http://127.0.0.1:${portOf("http")}/api` }));
  calls.websocket = over(new WebSocketTransport({ url: `ws://127.0.0.1:${portOf("websocket")}/ws` }));
});
afterAll(async () => {
  for (const client of clients) await client.close();
  await peer?.stop();
  await telemetry?.shutdown();
});

/** The input of each procedure, and the spans of its own work in one call. */
const PROCEDURES = {
  topology: { input: { part: "link" }, spans: ["lab.host.topology"] },
  plan: { input: { topology: HOST_TOPOLOGIES.link }, spans: ["lab.host.plan"] },
  play: { input: { part: "link", target: { image: "node", port: 80, ready: "listening" }, read: ["ip", "link"] }, spans: ["lab.host.act", "lab.host.act", "lab.host.play"] },
} as const;
type Name = keyof typeof PROCEDURES;

/** This function gives the spans of one call by their kind and their name, in the sequence of the letters. On a wire, the client adds a span with the name of the procedure. */
const spansOf = (on: keyof typeof calls, name: Name): string[] => [...(on === "process" ? [] : [`CLIENT lab.host.${name}`]), ...PROCEDURES[name].spans.map((span) => `INTERNAL ${span}`)];
const NAMES = Object.keys(PROCEDURES) as Name[];

/** This function gives a transport of the gate: one call of a procedure. Each span of the call must have the id and the trace of the caller. */
const transportOf = (on: keyof typeof calls, name: Name): PropagationTransport => ({
  name: on,
  call: async (gate) => {
    const id = contextValue(KEY);
    const traceId = trace.getActiveSpan()?.spanContext().traceId;
    handler = gate;
    ended = undefined;
    try {
      // a call in the process has no wire, thus it needs no mark of an internal call
      const send = (): Promise<unknown> => calls[on](name, PROCEDURES[name].input);
      await (on === "process" ? send() : withInternalCall(send));
      await ended;
    } finally {
      handler = undefined;
    }
    const spans = (await capture.spans()).filter((span) => span.name.startsWith("lab.host.")).map((span) => ({ title: `${SpanKind[span.kind]} ${span.name}`, held: span.attributes[KEY] === id && span.spanContext().traceId === traceId }));
    expect(spans.map(({ title }) => title).sort()).toEqual(spansOf(on, name));
    const lost = spans.flatMap(({ title, held }) => (held ? [] : [title])).sort();
    if (lost.length > 0) throw new Error(`not in the context of the caller: ${lost.join(", ")}`);
  },
});

/** The broken copy of a transport: the call drops the context, but the transport still knows the id and the trace of the caller. */
const droppingCall = (on: keyof typeof calls, name: Name): PropagationTransport => {
  const { call } = transportOf(on, name);
  return {
    name: `${on} (the call drops the context)`,
    call: async (gate) => {
      const sent = calls[on];
      calls[on] = (...given) => context.with(ROOT_CONTEXT, () => sent(...given));
      try {
        await call!(gate);
      } finally {
        calls[on] = sent;
      }
    },
  };
};

const SERVED = ["process", "http", "websocket"] as const;
const runGate = (transports: readonly PropagationTransport[], flip?: false) =>
  propagationGate({ key: KEY, capture, transports, ...(flip === undefined ? {} : { flip }), withValue: (key, value, fn) => withContext({ [key]: value }, fn), readValue: (key) => contextValue(key) });

describe("the propagation gate of the procedures of the host faults", () => {
  it("names each procedure of the registry", () => {
    expect(hostRegistry().getAll().map(({ path }) => path.join(".")).sort()).toEqual(NAMES.map((name) => `lab.host.${name}`).sort());
  });

  it.each(NAMES)("carries the context of the caller to the work of lab.host.%s on each transport", async (name) => {
    const report = await runGate([
      localTransport(withInternalCall),
      ...SERVED.map((on) => transportOf(on, name)),
      { name: "cli", noRead: "no package of this repository gives the procedures a command line" },
      { name: "mcp", noRead: "@procedures/mcp-server is not a dependency of this repository" },
    ]);
    expect(report.lines.map(({ transport, verdict, faults }) => [transport, verdict, verdict === "no read" ? [] : faults])).toEqual([
      ["local", "pass", []],
      ["process", "pass", []],
      ["http", "pass", []],
      ["websocket", "pass", []],
      ["cli", "no read", []],
      ["mcp", "no read", []],
    ]);
  });

  it.each(NAMES)("fails for lab.host.%s on each transport when the call drops the context", async (name) => {
    const report = await runGate(SERVED.map((on) => droppingCall(on, name)), false);
    expect(report.lines.map(({ verdict, faults }) => [verdict, faults])).toEqual(SERVED.map((on) => ["fail", [`the call failed: not in the context of the caller: ${spansOf(on, name).join(", ")}`]]));
  });
});
