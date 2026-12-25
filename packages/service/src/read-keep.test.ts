// The laws of the keep: one read for the calls that overlap, a short life for a good answer, and none for an answer that is
// not good. Each case operates on the fake clock.

import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { startNodeContext } from "@mark1russell7/otel-ts/node/context";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { within } from "./channel.ts";
import { readKeepTelemetry } from "./otel.ts";
import { readKeep, type ReadKeepOptions } from "./read-keep.ts";
import { fakeClock } from "./testing.ts";

const KEEP_MS = 1000;

const rig = (options: Partial<ReadKeepOptions<number>> = {}) => {
  const clock = fakeClock();
  const started: string[] = [];
  const keep = readKeep<number>({ name: "checks", keepMs: KEEP_MS, good: (value) => value >= 0, clock, ...options });
  /** This function reads a key. A new read gives `value` after `took` milliseconds. */
  const read = (key: string, took: number, value = 1) =>
    keep.read(key, () => {
      started.push(key);
      return new Promise<number>((resolve) => void clock.after(took, () => resolve(value)));
    });
  return { clock, keep, read, started };
};

describe("readKeep", () => {
  it("shares the read that goes on, and gives its answer for the time of the keep", async () => {
    const { clock, keep, read, started } = rig();
    const first = read("a", 500, 7);
    const second = read("a", 500);
    expect([first.from, second.from]).toEqual(["new", "joined"]);
    expect(second.value).toBe(first.value);
    await clock.advance(500);
    await clock.advance(KEEP_MS - 1);
    const third = read("a", 500);
    expect([third.from, third.ageMs, await third.value]).toEqual(["kept", KEEP_MS - 1, 7]);
    expect(started).toEqual(["a"]);
    await clock.advance(1);
    expect(keep.size).toBe(0);
    expect(read("a", 500).from).toBe("new");
  });

  it("holds the keys apart, and an answer that is not too old stays when an older one goes", async () => {
    const { clock, keep, read } = rig();
    read("slow", 600);
    read("fast", 100);
    await clock.advance(600);
    expect(keep.size).toBe(2);
    await clock.advance(500);
    expect(keep.size).toBe(1);
    expect(read("slow", 1).from).toBe("kept");
    expect(read("fast", 1).from).toBe("new");
  });

  it("keeps no answer that is not good, no error and no throw of the start or of `good`", async () => {
    const { clock, keep, read } = rig();
    const bad = read("bad", 10, -1);
    await clock.advance(10);
    expect(await bad.value).toBe(-1);
    await expect(keep.read("rejects", () => Promise.reject(new Error("no answer"))).value).rejects.toThrow("no answer");
    const thrown = keep.read("throws", () => {
      throw new Error("no start");
    });
    await expect(thrown.value).rejects.toThrow("no start");
    expect(keep.size).toBe(0);
    const strict = readKeep<number>({
      name: "strict",
      keepMs: KEEP_MS,
      good: () => {
        throw new Error("no verdict");
      },
    });
    expect(await strict.read("k", () => 3).value).toBe(3);
    expect(strict.size).toBe(0);
  });

  it("keeps each answer with no `good`, and with the time 0 it only shares a read that goes on", async () => {
    const { clock, read } = rig({ good: undefined });
    read("a", 10, -1);
    await clock.advance(10);
    expect(read("a", 10).from).toBe("kept");
    const none = rig({ keepMs: 0 });
    none.read("a", 10);
    expect(none.read("a", 10).from).toBe("joined");
    await none.clock.advance(10);
    expect(none.keep.size).toBe(0);
    expect(none.read("a", 10).from).toBe("new");
  });

  it("forgets a dropped key, and the end of the dropped read does not touch the newer one", async () => {
    const { clock, keep, read } = rig();
    const old = read("a", 100, 1);
    keep.drop("a");
    const newer = read("a", 300, 2);
    expect(newer.from).toBe("new");
    await clock.advance(100);
    expect(await old.value).toBe(1);
    expect(read("a", 1).from).toBe("joined");
    await clock.advance(200);
    expect(await read("a", 1).value).toBe(2);
    keep.drop("a");
    expect(keep.size).toBe(0);
    read("a", 100);
    read("b", 100);
    keep.clear();
    expect(keep.size).toBe(0);
    await clock.advance(100);
    expect(keep.size).toBe(0);
    // a dropped read that fails does not free the key of the newer read
    keep.read("c", () => new Promise((_, reject) => void clock.after(10, () => reject(new Error("late"))))).value.catch(() => undefined);
    keep.drop("c");
    read("c", 50);
    await clock.advance(10);
    expect(read("c", 1).from).toBe("joined");
  });

  it("loses no work of a caller with a short time limit: the next try takes the answer of the late read", async () => {
    const { clock, read, started } = rig();
    const soon = within(read("a", 500, 7).value, 200, clock);
    await clock.advance(200);
    expect(await soon).toEqual({ ok: false, late: true });
    const next = within(read("a", 500).value, 400, clock);
    await clock.advance(300);
    expect(await next).toEqual({ ok: true, value: 7 });
    expect(started).toEqual(["a"]);
  });

  it("refuses a time that is not a finite number of 0 or more", () => {
    for (const keepMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => readKeep({ name: "x", keepMs })).toThrow(RangeError);
  });

  it("agrees with a model for each order of calls: at most one read of a key at a time, and no answer that is too old", async () => {
    const call = fc.record({ wait: fc.integer({ min: 0, max: 1500 }), took: fc.integer({ min: 1, max: 1500 }), key: fc.constantFrom("a", "b"), good: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(call, { maxLength: 20 }), async (calls) => {
        const { clock, read } = rig();
        const last = new Map<string, { readonly end: number; readonly good: boolean }>();
        for (const { wait, took, key, good } of calls) {
          await clock.advance(wait);
          const now = clock.now();
          const found = read(key, took, good ? 1 : -1);
          const known = last.get(key);
          const from = known === undefined ? "new" : now < known.end ? "joined" : known.good && now - known.end < KEEP_MS ? "kept" : "new";
          expect(found.from).toBe(from);
          expect(found.ageMs).toBe(from === "kept" ? now - known!.end : 0);
          if (from === "new") last.set(key, { end: now + took, good });
        }
      }),
      { seed: 1225, numRuns: 200 },
    );
  });
});

describe("readKeepTelemetry", () => {
  it("gives each new read a span and a duration, and counts each call by the source of its answer", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startNodeContext({ spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }) });
    try {
      const { clock, keep, read } = rig({ telemetry: readKeepTelemetry() });
      const parent = trace.getTracer("test").startSpan("caller");
      await context.with(trace.setSpan(context.active(), parent), async () => {
        read("a", 10);
        read("a", 10);
        await clock.advance(10);
        await clock.advance(250);
        read("a", 10);
      });
      parent.end();
      read("bad", 10, -1);
      await clock.advance(10);
      await keep.read("fails", () => Promise.reject(new TypeError("no answer"))).value.catch(() => undefined);

      const spans = await capture.spans();
      const reads = spans.filter((span) => span.name === "read_keep.read");
      expect(reads.map((span) => [span.attributes["read_keep.outcome"], span.attributes["error.type"], span.status.code, span.status.message])).toEqual([
        ["good", undefined, SpanStatusCode.UNSET, undefined],
        ["not_good", undefined, SpanStatusCode.UNSET, undefined],
        ["error", "TypeError", SpanStatusCode.ERROR, "no answer"],
      ]);
      expect(reads[0]?.spanContext().traceId).toBe(parent.spanContext().traceId);
      // the callers with no read of their own have the source of the answer in their span
      expect(spans.find((span) => span.name === "caller")?.events.map((event) => [event.name, event.attributes])).toEqual([
        ["read_keep.answer", { "read_keep.name": "checks", "read_keep.from": "joined", "read_keep.age": 0 }],
        ["read_keep.answer", { "read_keep.name": "checks", "read_keep.from": "kept", "read_keep.age": 0.25 }],
      ]);

      const { resourceMetrics } = await capture.metricReader.collect();
      const points = Object.fromEntries(
        resourceMetrics.scopeMetrics
          .flatMap((scope) => scope.metrics)
          .map((metric) => [metric.descriptor.name, metric.dataPoints.map((point) => [point.attributes, (point.value as { count?: number }).count ?? point.value])]),
      );
      const named = { "read_keep.name": "checks" };
      expect(points["read_keep.calls"]).toEqual([
        [{ ...named, "read_keep.from": "new" }, 3],
        [{ ...named, "read_keep.from": "joined" }, 1],
        [{ ...named, "read_keep.from": "kept" }, 1],
      ]);
      expect(points["read_keep.read.duration"]).toEqual([
        [{ ...named, "read_keep.outcome": "good" }, 1],
        [{ ...named, "read_keep.outcome": "not_good" }, 1],
        [{ ...named, "read_keep.outcome": "error", "error.type": "TypeError" }, 1],
      ]);
    } finally {
      await telemetry.shutdown();
    }
  });
});
