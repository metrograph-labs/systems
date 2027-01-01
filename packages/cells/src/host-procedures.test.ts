import { HOST_CLIENT, HOST_TOPOLOGIES, HOST_TOPOLOGY_NAMES, type HostFault, type Lab, type OpenLab } from "@mark1russell7/harness";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, context, type Meter } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { invokePath, outputValue } from "@procedures/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { hostRegistry } from "./host-procedures.ts";

// a host registers the context manager, and the span of an act then has the span of its play as its parent
beforeAll(() => void context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable()));
afterAll(() => context.disable());

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

/** This function gives the procedures with a capture of their telemetry. */
const lab = (meterOf: (meter: Meter) => Meter = (meter) => meter, open?: OpenLab) => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = hostRegistry({ meter: meterOf(capture.meterProvider.getMeter("test")), tracer: capture.tracerProvider.getTracer("test"), ...(open === undefined ? {} : { open }) });
  const call = async (name: string, input: unknown) => outputValue(await invokePath(["lab", "host", name], input, { registry }));
  return { capture, call };
};

describe("the procedures of the host faults", () => {
  it("give each topology of the harness as data, and a plan with no problem for it", async () => {
    const { capture, call } = lab();
    for (const part of HOST_TOPOLOGY_NAMES) {
      const topology = await call("topology", { part });
      expect(topology, part).toEqual(HOST_TOPOLOGIES[part]);
      const { problems, edges } = (await call("plan", { topology })) as { problems: string[]; edges: Array<{ at: number; state: string }> };
      expect(problems, part).toEqual([]);
      expect(edges, part).toHaveLength(2 * HOST_TOPOLOGIES[part].faults!.length);
    }
    const spans = await capture.spans();
    expect(spans.filter((span) => span.name === "lab.host.topology").map((span) => span.attributes["lab.host.part"])).toEqual([...HOST_TOPOLOGY_NAMES]);
    expect(spans.every((span) => span.status.code === SpanStatusCode.UNSET)).toBe(true);
  });

  it("name the problems of a topology, and give no sequence for it", async () => {
    const { capture, call } = lab();
    const topology = { ...HOST_TOPOLOGIES.lease, host: {} };
    const missing = "lease: the topology has no DHCP server (host.dhcp)";
    expect(await call("plan", { topology })).toEqual({ problems: [missing, missing, missing], edges: [] });
    expect(await call("plan", { topology: { name: "bare", hops: [] } })).toEqual({ problems: [], edges: [] });
    expect((await capture.spans()).map((span) => [span.name, span.attributes["lab.host.faults"], span.attributes["lab.host.broken.plan"], span.status.code])).toEqual([
      ["lab.host.plan", 3, 3, SpanStatusCode.ERROR],
      ["lab.host.plan", 0, 0, SpanStatusCode.UNSET],
    ]);
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === "lab.host.plans").map((point) => point.attributes)).toEqual([{ "lab.host.held": false }, { "lab.host.held": true }]);
    expect(points.filter((point) => point.name === "lab.host.duration").map((point) => point.attributes)).toEqual([{ "lab.host.procedure": "lab.host.plan" }]);
  });

  it("keep the type of an error of a handler, and refuse a fault of another shape", async () => {
    const { capture, call } = lab((meter) => Object.assign(Object.create(meter) as Meter, { createCounter: () => ({ add: () => { throw new TypeError("the counter is broken"); } }) }));
    await expect(call("plan", { topology: HOST_TOPOLOGIES.link })).rejects.toThrow("the counter is broken");
    const [span] = await capture.spans();
    expect([span?.status.code, span?.events.map((event) => event.name)]).toEqual([SpanStatusCode.ERROR, ["exception"]]);
    expect((await capture.metricPoints()).map((point) => point.attributes)).toEqual([{ "lab.host.procedure": "lab.host.plan", "error.type": "TypeError" }]);
    const topology = { ...HOST_TOPOLOGIES.link, faults: [{ ...HOST_TOPOLOGIES.link.faults![0], fault: { kind: "sun" } }] };
    await expect(call("plan", { topology })).rejects.toThrow(/kind/);
  });

  /** This function gives a false lab whose tool tells the state of the link, and the log of what the procedure did. */
  const falseLab = (fail?: "on" | "off" | "close") => {
    const log: unknown[] = [];
    let link = "UP";
    let now = 0;
    const act = (state: "on" | "off") => async (fault: HostFault) => {
      log.push(`${fault.kind} ${state}`);
      if (state === fail) throw new RangeError("no sidecar");
      link = state === "on" ? "DOWN" : "UP";
      return { t0: (now += 1), t1: (now += 1) };
    };
    const open: OpenLab = async (...args) => {
      log.push(args);
      return {
        applyFault: act("on"),
        liftFault: act("off"),
        probe: async () => ({ exec: async (argv: readonly string[]) => `${argv.slice(4).join(" ")}: ${link}` }),
        close: async () => {
          log.push("closed");
          if (fail === "close") throw new Error("the module stays");
        },
      } as unknown as Lab;
    };
    return { open, log };
  };
  const target = { image: "node", port: 80, ready: "listening" };
  const topology = { ...HOST_TOPOLOGIES.link, faults: [] };

  it("play the faults of a part on a lab, and give the text of a tool in each state", async () => {
    const { open, log } = falseLab();
    const { capture, call } = lab(undefined, open);
    const { before, played } = (await call("play", { part: "link", target, read: ["ip", "link"] })) as { before: string; played: Array<Record<string, unknown>> };
    expect(before).toBe("ip link: UP");
    expect(played).toEqual([
      { at: 1, state: "on", fault: { kind: "link-down" }, t0: 1, t1: 2, output: "ip link: DOWN" },
      { at: 4, state: "off", fault: { kind: "link-down" }, t0: 3, t1: 4, output: "ip link: UP" },
    ]);
    expect(log).toEqual([[target, HOST_CLIENT, { ...topology, faults: HOST_TOPOLOGIES.link.faults }, [], { prober: false }], "link-down on", "link-down off", "closed"]);
    const spans = await capture.spans();
    const [root] = spans.filter((span) => span.name === "lab.host.play");
    const acts = spans.filter((span) => span.name === "lab.host.act");
    expect(acts.map((span) => [span.attributes["lab.host.fault"], span.attributes["lab.host.state"], span.parentSpanContext?.spanId])).toEqual([
      ["link-down", "on", root?.spanContext().spanId],
      ["link-down", "off", root?.spanContext().spanId],
    ]);
    expect((await capture.metricPoints()).filter((point) => point.name === "lab.host.acts").map((point) => point.attributes)).toEqual([
      { "lab.host.fault": "link-down", "lab.host.state": "on" },
      { "lab.host.fault": "link-down", "lab.host.state": "off" },
    ]);
  }, 20_000);

  it("close the lab of a play whose act fails, and keep the error on the span of the act and of the play", async () => {
    const { open, log } = falseLab("on");
    const { capture, call } = lab(undefined, open);
    await expect(call("play", { part: "link", target, read: ["ip", "link"] })).rejects.toThrow("no sidecar");
    // the play repairs the fault that did not start whole, and then the lab closes
    expect(log.slice(1)).toEqual(["link-down on", "link-down off", "closed"]);
    const spans = await capture.spans();
    expect(spans.filter((span) => span.status.code === SpanStatusCode.ERROR).map((span) => [span.name, span.attributes["lab.host.state"]])).toEqual([["lab.host.act", "on"], ["lab.host.play", undefined]]);
    expect((await capture.metricPoints()).filter((point) => point.name === "lab.host.duration").map((point) => point.attributes)).toEqual([{ "lab.host.procedure": "lab.host.play", "error.type": "RangeError" }]);
  }, 20_000);

  it("count one duration, with the error, for a play whose lab does not close", async () => {
    const { open } = falseLab("close");
    const { capture, call } = lab(undefined, open);
    await expect(call("play", { part: "link", target, read: ["ip", "link"] })).rejects.toThrow("the module stays");
    expect((await capture.metricPoints()).filter((point) => point.name === "lab.host.duration").map((point) => point.attributes)).toEqual([{ "lab.host.procedure": "lab.host.play", "error.type": "Error" }]);
  }, 20_000);
});
