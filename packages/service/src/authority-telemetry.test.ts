// The telemetry of the arbiter of a lease: the metrics of the entry `/otel` count the records of the arbiter, and
// each append to the log is a span of the active trace, with the names of the semantic conventions of a database.

import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorityLog, Lease } from "./authority.ts";
import { memoryLog, openAuthority } from "./authority.ts";
import { authorityMetrics, tracedAuthorityLog } from "./otel.ts";

const top: Lease = {
  id: "all",
  size: { memory: 10 },
  holder: "rack",
  arbiter: { kind: "dedicated", primary: "a", standby: ["b"], promote: "by-hand" },
  children: [
    { id: "x", size: { memory: 5 }, holder: "x", children: [] },
    { id: "y", size: { memory: 5 }, holder: "y", children: [] },
  ],
};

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

interface RawPoint {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: number;
}

/** This function gives the sum of each series, by its metric and its attributes. */
const sums = async (telemetry: OwnSdkTelemetryCapture): Promise<Record<string, number>> => {
  const { resourceMetrics } = await telemetry.metricReader.collect();
  const out: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics)
    for (const metric of scope.metrics)
      for (const point of metric.dataPoints as readonly RawPoint[]) {
        const key = `${metric.descriptor.name} ${JSON.stringify(Object.fromEntries(Object.entries(point.attributes).sort()))}`;
        out[key] = (out[key] ?? 0) + point.value;
      }
  return out;
};

describe("the metrics of an arbiter", () => {
  it("count the epochs by their reason, the grants, and the refusals by their kind, with no lease id", async () => {
    const telemetry = capture();
    const meters = authorityMetrics(telemetry.meterProvider.getMeter("authority-test"));
    const log = memoryLog();
    const a = openAuthority({ tree: top, lease: "all", process: "a", log, record: meters.record });
    const b = openAuthority({ tree: top, lease: "all", process: "b", log, record: meters.record });
    a.start();
    a.grant("all", "x", { memory: 4 });
    a.grant("all", "y", { memory: 7 });
    b.promote();
    a.grant("all", "y", { memory: 1 });
    b.grant("all", "y", { memory: 6 });
    expect(await sums(telemetry)).toEqual({
      'authority.epochs {"authority.kind":"dedicated","authority.reason":"start"}': 1,
      'authority.epochs {"authority.kind":"dedicated","authority.reason":"promote"}': 1,
      'authority.grants {"authority.kind":"dedicated"}': 2,
      // each process that takes the epoch makes the 2 boxes live. The refusal of a freezes y, and its late write freezes x
      'authority.box.changes {"authority.box.state":"live","authority.kind":"dedicated"}': 4,
      'authority.box.changes {"authority.box.state":"frozen","authority.kind":"dedicated"}': 2,
      'authority.refusals {"authority.action":"grant","authority.kind":"dedicated","error.type":"no-fit"}': 1,
      'authority.refusals {"authority.action":"grant","authority.kind":"dedicated","error.type":"stale-epoch"}': 1,
    });
  });
});

describe("the spans of the log of an arbiter", () => {
  it("make one client span for each append, in the active trace, with its outcome", async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const telemetry = capture();
    const tracer = telemetry.tracerProvider.getTracer("authority-test");
    const log = tracedAuthorityLog(memoryLog(), { tracer, system: "sqlite", collection: "leases" });
    const a = openAuthority({ tree: top, lease: "all", process: "a", log });
    const parent = tracer.startActiveSpan("split", (span) => {
      a.start();
      a.grant("all", "x", { memory: 11 });
      span.end();
      return span.spanContext();
    });
    const spans = (await telemetry.spans()).filter((span) => span.name !== "split");
    expect(
      spans.map((span) => ({
        name: span.name,
        kind: span.kind,
        trace: span.spanContext().traceId,
        parent: span.parentSpanContext?.spanId,
        attributes: span.attributes,
      })),
    ).toEqual([
      {
        name: "append leases",
        kind: SpanKind.CLIENT,
        trace: parent.traceId,
        parent: parent.spanId,
        attributes: {
          "db.operation.name": "append",
          "db.collection.name": "leases",
          "db.system.name": "sqlite",
          "authority.lease": "all",
          "authority.epoch": 1,
          "authority.event": "epoch",
          "authority.outcome": "added",
        },
      },
      {
        name: "append leases",
        kind: SpanKind.CLIENT,
        trace: parent.traceId,
        parent: parent.spanId,
        attributes: {
          "db.operation.name": "append",
          "db.collection.name": "leases",
          "db.system.name": "sqlite",
          "authority.lease": "all",
          "authority.epoch": 1,
          "authority.event": "grant",
          "authority.outcome": "refused",
          "authority.refusal": "no-fit",
        },
      },
    ]);
  });

  it("set the status error and error.type when the log throws, and the error goes on to the caller", async () => {
    const telemetry = capture();
    const broken: AuthorityLog = {
      append: () => {
        throw new RangeError("the disk is full");
      },
      entries: () => [],
      head: () => 0,
    };
    const log = tracedAuthorityLog(broken, { tracer: telemetry.tracerProvider.getTracer("authority-test") });
    expect(() => openAuthority({ tree: top, lease: "all", process: "a", log }).start()).toThrow("the disk is full");
    const [span] = await telemetry.spans();
    expect(span?.name).toBe("append authority");
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes["error.type"]).toBe("RangeError");
    expect(span?.attributes["db.system.name"]).toBeUndefined();
    expect(span?.events.map((event) => event.name)).toEqual(["exception"]);
  });
});
