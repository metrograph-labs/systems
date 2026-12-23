import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { electionRegistry } from "./election-procedures.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

/** This function gives the lab with a capture of its telemetry, and a call of one of its procedures. */
const lab = () => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = electionRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
  const call = async (name: string, input: unknown) => outputValue(await invokePath(["lab", "elections", name], input, { registry }));
  return { capture, call };
};

describe("the procedures of the lab of an elected arbiter", () => {
  it("passes the group with all the rules, and fails the hosts that do not stop their jobs", async () => {
    const { capture, call } = lab();
    expect(await call("sweep", { drawn: 0 })).toMatchObject({ runs: 40, broken: { leader: 0, decision: 0, owner: 0 }, stuck: 0, first: null });
    const control = (await call("sweep", { broken: ["stop"], drawn: 0 })) as { readonly broken: Readonly<Record<string, number>> };
    expect(control.broken["owner"]).toBeGreaterThan(0);

    const spans = await capture.spans();
    expect(spans.map((span) => [span.name, span.attributes["lab.elections.rules"], span.status.code])).toEqual([
      ["lab.elections.sweep", "disk,majority,newest,stop,clock,release", SpanStatusCode.UNSET],
      ["lab.elections.sweep", "disk,majority,newest,clock,release", SpanStatusCode.ERROR],
    ]);
    const points = await capture.metricPoints();
    const of = (metric: string) => points.filter((point) => point.name === metric).map((point) => point.attributes);
    expect(of("lab.elections.runs")).toHaveLength(2);
    expect(of("lab.elections.broken")).toEqual([{ "lab.elections.rules": "disk,majority,newest,clock,release", "lab.elections.check": "owner" }]);
  }, 60_000);

  it("checks a trace that comes as JSON, as a lab of real hosts writes it", async () => {
    const { capture, call } = lab();
    const trace = JSON.parse(JSON.stringify(await call("trace", {}))) as { readonly format: string; readonly events: readonly unknown[]; readonly waiting: readonly number[] };
    expect(trace.waiting).toEqual([]);
    const { format, events } = trace;
    expect(await call("check", { format, events })).toEqual({ findings: [] });
    const second = { ev: "epoch", at: 500_000, host: "host-a", epoch: 1 };
    const third = { ev: "epoch", at: 500_000, host: "host-b", epoch: 1 };
    expect(await call("check", { format, events: [...events, second, third] })).toMatchObject({ findings: expect.arrayContaining([expect.objectContaining({ check: "leader", at: 500_000 })]) });
    expect((await capture.spans()).map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
  });
});
