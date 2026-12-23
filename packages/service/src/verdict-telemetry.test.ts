import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, describe, expect, it } from "vitest";
import { canary } from "./canary.ts";
import { verdictTelemetry } from "./otel.ts";
import { removalGuard } from "./removal.ts";
import { fakeClock, testLogger } from "./testing.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});
const s = (value: number) => ({ value, unit: "s" }) as const;

/** The points of the last collection, as `metric {attributes} value`. */
const pointsOf = async (capture: OwnSdkTelemetryCapture): Promise<string[]> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics
    .flatMap((scope) => scope.metrics)
    .flatMap((metric) =>
      metric.dataPoints.map((point) => {
        const value = typeof point.value === "number" ? point.value : (point.value as { readonly sum?: number }).sum;
        return `${metric.descriptor.name} ${Object.values(point.attributes).join(" ")} = ${value}`;
      }),
    )
    .sort();
};

describe("the telemetry of the guard and of the canary", () => {
  it("counts each change of the decision, and holds the count of removed services", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const logger = testLogger();
    const guard = removalGuard(
      { name: "api", places: 1, fresh: s(30), silence: "indeterminate" },
      { clock: fakeClock(), onDecision: verdictTelemetry({ meter: capture.meterProvider.getMeter("test"), logger }).onDecision },
    );
    guard.report({ view: "inside", from: "api", outcome: "error" });
    guard.report({ view: "outside", from: "zone-a", outcome: "error" });
    guard.report({ view: "outside", from: "zone-a", outcome: "error" });
    expect(await pointsOf(capture)).toEqual([
      "service.removal.decisions api keep unconfirmed = 1",
      "service.removal.decisions api remove agree = 1",
      "service.removal.removed api = 1",
    ]);
    expect(logger.entries.map(({ level, message }) => `${level} ${message}`)).toEqual(["info the guard keeps api: unconfirmed", "warn the guard removes api: agree"]);
  });

  it("gives the answer of a canary as a point, a duration, a log entry and a span", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const logger = testLogger();
    const telemetry = verdictTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test"), logger });
    const clock = fakeClock();
    const verdict = await telemetry.span("next", async () => {
      const made = canary({ name: "next", trials: 5, limit: 0.5, deadline: s(9), baseline: "none" }, { clock, onVerdict: telemetry.onVerdict });
      await clock.advance(2000);
      for (let i = 0; i < 5; i += 1) made.record("canary", "error");
      return made.settled;
    });
    expect(verdict.outcome).toBe("failed");
    expect(await pointsOf(capture)).toEqual(["service.canary.answers next failed over-limit = 1", "service.canary.duration next failed over-limit = 2"]);
    expect(logger.entries).toMatchObject([{ level: "warn", message: "the canary next is failed: over-limit", fields: { outcome: "failed" } }]);
    expect((await capture.spans()).map((span) => ({ name: span.name, status: span.status, outcome: span.attributes["service.canary.outcome"] }))).toEqual([
      { name: "canary next", status: { code: 2, message: "over-limit" }, outcome: "failed" },
    ]);
  });
});
