// The telemetry of an admission: the metrics of the entry `/otel` count the answers and read the queue, and each request
// for a lease is a span of the active trace.

import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, describe, expect, it } from "vitest";
import { openAdmission } from "./admission.ts";
import { admissionMetrics, tracedAdmission } from "./otel.ts";
import { fakeClock } from "./testing.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
  context.disable();
});

const capture = (): OwnSdkTelemetryCapture => {
  const made = captureTelemetry();
  captures.push(made);
  return made;
};

/** This function gives the value of each series, by its metric and its attributes. A histogram gives its count and its sum. */
const series = async (telemetry: OwnSdkTelemetryCapture): Promise<Record<string, unknown>> => {
  const { resourceMetrics } = await telemetry.metricReader.collect();
  const out: Record<string, unknown> = {};
  for (const scope of resourceMetrics.scopeMetrics)
    for (const metric of scope.metrics)
      for (const point of metric.dataPoints as readonly { readonly attributes: Readonly<Record<string, unknown>>; readonly value: unknown }[]) {
        const value = point.value as number | { readonly count: number; readonly sum: number };
        const { "admission.name": name, ...rest } = point.attributes;
        expect(name).toBe("api");
        out[`${metric.descriptor.name} ${Object.values(rest).sort().join(" ")}`.trim()] = typeof value === "number" ? value : [value.count, value.sum];
      }
  return out;
};

describe("the metrics of an admission", () => {
  it("count the answers by their reason, and read the queue and the amounts at each collection", async () => {
    const telemetry = capture();
    const clock = fakeClock();
    const meters = admissionMetrics(telemetry.meterProvider.getMeter("admission-test"));
    const admission = openAdmission({ name: "api", size: { memory: 2 }, queue: { length: 1, wait: 500 }, clock, record: meters.record });
    const stop = meters.observe(admission);
    const lease = await admission.take({ memory: 2 });
    void admission.take({ memory: 1 });
    await admission.take({ memory: 1 });
    await admission.take({ memory: 3 });
    await clock.advance(250);
    if (lease.ok) lease.release();
    void admission.take({ memory: 2 });
    expect(await series(telemetry)).toEqual({
      "admission.requests admitted": 2,
      "admission.requests memory queue-full shed": 1,
      "admission.requests memory shed too-large": 1,
      "admission.wait.duration admitted": [2, 0.25],
      "admission.wait.duration shed": [2, 0],
      "admission.lease.duration": [1, 0.25],
      "admission.queue.length": 1,
      "admission.used memory": 1,
      "admission.size memory": 2,
    });
    stop();
    admission.close();
  });
});

describe("the span of a request for a lease", () => {
  it("is a child of the active span, with the cost and the outcome, and a refusal is not an error", async () => {
    const telemetry = capture();
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const tracer = telemetry.tracerProvider.getTracer("admission-test");
    const admission = tracedAdmission(openAdmission({ name: "api", size: { memory: 2 }, queue: { length: 0, wait: 0 }, clock: fakeClock() }), { tracer });
    await tracer.startActiveSpan("request", async (parent) => {
      await admission.take({ memory: 2 });
      await admission.take({ memory: 1 });
      await admission.take({ memory: 0.5 }).catch(() => {});
      parent.end();
    });
    const spans = await telemetry.spans();
    const parent = spans.find((span) => span.name === "request")!;
    const asked = spans.filter((span) => span.name === "admission api");
    expect(asked.map((span) => span.parentSpanContext?.spanId)).toEqual([parent.spanContext().spanId, parent.spanContext().spanId, parent.spanContext().spanId]);
    expect(asked.map((span) => span.attributes)).toEqual([
      { "admission.name": "api", "admission.cost.memory": 2, "admission.outcome": "admitted" },
      { "admission.name": "api", "admission.cost.memory": 1, "admission.outcome": "shed", "error.type": "queue-full", "admission.resource": "memory" },
      { "admission.name": "api", "admission.cost.memory": 0.5, "error.type": "RangeError" },
    ]);
    // a refusal is a result of the declaration. An amount that is not whole is an error of the caller
    expect(asked.map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
    expect(trace.getActiveSpan()).toBeUndefined();
  });
});
