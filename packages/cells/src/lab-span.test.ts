import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { expect, it } from "vitest";
import { asyncLabSpans, labSpans } from "./lab-span.ts";

it("ends the span of work that throws, with the status of an error, and throws the same error", async () => {
  const capture = captureTelemetry();
  const tracer = capture.tracerProvider.getTracer("test");
  const error = new Error("no disk");
  const work = (): never => {
    throw error;
  };
  expect(() => labSpans(tracer, "lab.x", ["owner"], "broken")("plain", work)).toThrow(error);
  await expect(asyncLabSpans(tracer, "lab.x", ["owner"], "broken")("promise", async () => work())).rejects.toBe(error);
  expect((await capture.spans()).map((span) => [span.name, span.status.code])).toEqual([["plain", SpanStatusCode.ERROR], ["promise", SpanStatusCode.ERROR]]);
  await capture.shutdown();
});
