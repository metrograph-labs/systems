import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, type Meter } from "@opentelemetry/api";
import { invokePath, outputValue, tracingInterceptor, type InvocationSpan } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { mergeRegistry } from "./merge-procedures.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

/** This function gives the lab with a capture of its telemetry, and a call of one of its procedures. */
const lab = () => {
  const capture = captureTelemetry();
  captures.push(capture);
  const registry = mergeRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
  const call = async (name: string, input: unknown) => outputValue(await invokePath(["lab", "merge", name], input, { registry }));
  return { capture, call };
};

/** A record that obeys the law, as the lab writes it for 1,000 edits. The exchange takes 42 ms and more. */
const RECORD = {
  format: "harness-merge/1",
  code: { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false },
  images: { frr: { tag: `frr:1@sha256:${"a".repeat(64)}` } },
  document: "logDocument",
  links: { ab: 40, ac: 80, bc: 60 },
  timers: { connectMs: 500, retryMs: 100, beatMs: 200, silenceMs: 1_000 },
  trip: 40.3,
  reached: { b: false, c: false },
  drops: { direct: 9, detour: 2 },
  moved: false,
  reading: {
    edits: 1_000,
    healMs: 120,
    branched: true,
    early: 0,
    peers: {
      a: { closed: 1_100, opens: 1, open: 340, merged: 390, work: 2, sent: 14_030 },
      b: { closed: 1_100, opens: 1, open: 360, merged: 410, work: 2, sent: 14_030 },
    },
  },
};

describe("the procedures of the lab of a merge after a partition", () => {
  it("gives the law of a plan before a run", async () => {
    const { capture, call } = lab();
    // 140,000 bytes need three round trips more than the first flight
    expect(await call("law", { sent: { a: 14_000, b: 140_000 } })).toEqual({
      heal: { a: { least: 200, most: 800 }, b: { least: 100, most: 700 } },
      exchange: { a: 160, b: 40 },
    });
    expect((await capture.spans()).map((span) => [span.name, span.attributes["lab.merge.sent.b"], span.status.code])).toEqual([["lab.merge.law", 140_000, SpanStatusCode.UNSET]]);
  });

  it("takes a record of the law, and names each difference of another one", async () => {
    const { capture, call } = lab();
    expect(await call("check", { record: RECORD })).toEqual({ problems: [] });
    const open = { ...RECORD, reached: { b: false, c: true } };
    expect(await call("check", { record: open })).toEqual({ problems: ["site a got an echo from c in the partition"] });
    expect((await capture.spans()).map((span) => [span.name, span.attributes["lab.merge.broken.law"], span.status.code])).toEqual([
      ["lab.merge.check", 0, SpanStatusCode.UNSET],
      ["lab.merge.check", 1, SpanStatusCode.ERROR],
    ]);
    const points = (await capture.metricPoints()).filter((point) => point.name === "lab.merge.records");
    expect(points.map((point) => point.attributes)).toEqual([
      { "lab.merge.document": "logDocument", "lab.merge.held": true },
      { "lab.merge.document": "logDocument", "lab.merge.held": false },
    ]);
  });

  it("gives the time of each call, and the type of the error of a call that throws", async () => {
    const { capture, call } = lab();
    await call("law", { sent: { a: 14_000, b: 14_000 } });
    await call("check", { record: RECORD });
    const noCounter = Object.assign(Object.create(capture.meterProvider.getMeter("test")) as Meter, {
      createCounter: () => ({ add: () => { throw new TypeError("the counter is broken"); } }),
    });
    const broken = mergeRegistry({ meter: noCounter, tracer: capture.tracerProvider.getTracer("test") });
    await expect(invokePath(["lab", "merge", "check"], { record: RECORD }, { registry: broken }).then(outputValue)).rejects.toThrow("the counter is broken");
    const points = (await capture.metricPoints()).filter((point) => point.name === "lab.merge.duration");
    expect(points.map((point) => point.attributes)).toEqual([{ "lab.merge.procedure": "lab.merge.law" }, { "lab.merge.procedure": "lab.merge.check" }, { "lab.merge.procedure": "lab.merge.check", "error.type": "TypeError" }]);
  });

  it("refuses a record of another format", async () => {
    const { capture, call } = lab();
    const refused = { record: { ...RECORD, format: "harness-sites/1" } };
    await expect(call("check", refused)).rejects.toThrow(/format/);
    // the refusal is before the handler, thus the span of it comes from an interceptor of the host
    expect(await capture.spans()).toEqual([]);
    const spans: InvocationSpan[] = [];
    const interceptors = [tracingInterceptor({ onSpan: (span) => void spans.push(span), apiSpans: false })];
    await expect(invokePath(["lab", "merge", "check"], refused, { registry: mergeRegistry(), interceptors }).then(outputValue)).rejects.toThrow(/format/);
    expect(spans.map(({ key, status, code }) => [key, status, code])).toEqual([["lab.merge.check", "error", "VALIDATION_ERROR"]]);
  });

  it("names an image with no pin, and refuses a build record of another shape", async () => {
    const { call } = lab();
    const withImage = (build: unknown) => ({ ...RECORD, images: { frr: { tag: "frr:1", build } } });
    expect(((await call("check", { record: withImage(undefined) })) as { problems: string[] }).problems).toEqual([expect.stringContaining("the image frr")]);
    const build = { tag: "frr:2", bases: [], locks: {}, versions: {} };
    expect(await call("check", { record: withImage(build) })).toEqual({ problems: ["the image frr: the build record has the tag frr:2, not the tag of the image frr:1"] });
    await expect(call("check", { record: withImage(null) })).rejects.toThrow(/build/);
  });
});
