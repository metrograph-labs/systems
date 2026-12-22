import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { invokePath, outputValue } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { shareRegistry } from "./shares.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

/** This function gives the lab with a capture of its telemetry, and a call of one of its procedures. */
const lab = () => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = shareRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
  const call = async (name: string, input: unknown) => outputValue(await invokePath(["lab", "shares", name], input, { registry }));
  return { capture, call };
};

describe("the procedures of the lab of the memory shares", () => {
  it("passes the reference brokers and fails the brokers with no rule of silence", async () => {
    const { capture, call } = lab();
    expect(await call("sweep", { drawn: 20 })).toMatchObject({ broken: { sum: 0, silence: 0, slot: 0 }, stuck: 0, first: null });
    const control = (await call("sweep", { brokers: "no-silence", drawn: 20 })) as { readonly broken: Readonly<Record<string, number>>; readonly runs: number };
    for (const check of ["sum", "silence", "slot"]) expect(control.broken[check]).toBeGreaterThan(0);

    const spans = await capture.spans();
    expect(spans.map((span) => [span.name, span.attributes["lab.shares.brokers"], span.status.code])).toEqual([
      ["lab.shares.sweep", "reference", SpanStatusCode.UNSET],
      ["lab.shares.sweep", "no-silence", SpanStatusCode.ERROR],
    ]);
    const points = await capture.metricPoints();
    const of = (metric: string) => points.filter((point) => point.name === metric).map((point) => point.attributes);
    expect(of("lab.shares.runs")).toEqual([{ "lab.shares.brokers": "reference" }, { "lab.shares.brokers": "no-silence" }]);
    expect(of("lab.shares.broken").map((attributes) => [attributes["lab.shares.brokers"], attributes["lab.shares.check"]])).toEqual([
      ["no-silence", "sum"],
      ["no-silence", "silence"],
      ["no-silence", "slot"],
    ]);
  });

  it("checks a trace that comes as JSON, as the lab of real daemons writes it", async () => {
    const { capture, call } = lab();
    const trace = JSON.parse(JSON.stringify(await call("trace", {}))) as { readonly events: readonly unknown[] };
    expect(await call("check", trace)).toEqual({ findings: [] });
    const late = { ev: "limit", at: 500_000, child: "vm-a", limit: 12_288 };
    expect(await call("check", { ...trace, events: [...trace.events, late] })).toMatchObject({ findings: [{ check: "silence", child: "vm-a", at: 500_000 }] });
    expect((await capture.spans()).map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
  });

  it("refuses a name of brokers that it does not have, and records the error in the span", async () => {
    const { capture, call } = lab();
    await expect(call("sweep", { brokers: "constructor" })).rejects.toThrow('the lab has no brokers "constructor", it has reference, no-silence');
    expect((await capture.spans())[0]?.events.map((event) => event.name)).toEqual(["exception"]);
  });
});
