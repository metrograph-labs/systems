import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { claimRegistry } from "./claim-procedures.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

/** This function gives the lab with a capture of its telemetry, and a call of one of its procedures. */
const lab = () => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = claimRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
  const call = async (name: string, input: unknown) => outputValue(await invokePath(["lab", "claims", name], input, { registry }));
  return { capture, call };
};

describe("the procedures of the lab of a link cut and a promote", () => {
  it("passes the three rules and fails the dispatcher with no claims", async () => {
    const { capture, call } = lab();
    expect(await call("sweep", { drawn: 0 })).toMatchObject({ runs: 144, broken: { owner: 0, fence: 0, linearizable: 0 }, stuck: 0, first: null });
    const control = (await call("sweep", { broken: ["claim"], drawn: 0 })) as { readonly broken: Readonly<Record<string, number>> };
    expect(control.broken["owner"]).toBeGreaterThan(0);

    const spans = await capture.spans();
    expect(spans.map((span) => [span.name, span.attributes["lab.claims.rules"], span.status.code])).toEqual([
      ["lab.claims.sweep", "claim,ack,fence", SpanStatusCode.UNSET],
      ["lab.claims.sweep", "ack,fence", SpanStatusCode.ERROR],
    ]);
    const points = await capture.metricPoints();
    const of = (metric: string) => points.filter((point) => point.name === metric).map((point) => point.attributes);
    expect(of("lab.claims.runs")).toEqual([{ "lab.claims.rules": "claim,ack,fence" }, { "lab.claims.rules": "ack,fence" }]);
    expect(of("lab.claims.broken")).toEqual([{ "lab.claims.rules": "ack,fence", "lab.claims.check": "owner" }]);
  });

  it("checks a trace that comes as JSON, as a lab of real hosts writes it", async () => {
    const { capture, call } = lab();
    const trace = JSON.parse(JSON.stringify(await call("trace", {}))) as { readonly format: string; readonly events: readonly unknown[]; readonly waiting: readonly number[] };
    expect(trace.waiting).toEqual([]);
    const { format, events } = trace;
    expect(await call("check", { format, events })).toEqual({ findings: [] });
    const second = { ev: "vm", at: 500_000, host: "host-a", job: 59 };
    expect(await call("check", { format, events: [...events, second] })).toMatchObject({ findings: [{ check: "owner", at: 500_000 }] });
    expect((await capture.spans()).map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
  });
});
