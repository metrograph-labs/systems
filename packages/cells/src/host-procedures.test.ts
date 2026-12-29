import { HOST_TOPOLOGIES, HOST_TOPOLOGY_NAMES } from "@mark1russell7/harness";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, type Meter } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { hostRegistry } from "./host-procedures.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

/** This function gives the procedures with a capture of their telemetry. */
const lab = (meterOf: (meter: Meter) => Meter = (meter) => meter) => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = hostRegistry({ meter: meterOf(capture.meterProvider.getMeter("test")), tracer: capture.tracerProvider.getTracer("test") });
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
    const topology = { ...HOST_TOPOLOGIES.link, faults: [{ ...HOST_TOPOLOGIES.link.faults![0], fault: { kind: "radio" } }] };
    await expect(call("plan", { topology })).rejects.toThrow(/kind/);
  });
});
