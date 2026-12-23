// The telemetry of the runner of `/fallback`: each message as metrics and as a span. The entry `/otel` gives
// `fallbackTelemetry`, thus only that entry loads the API of OpenTelemetry.

import { type Meter, metrics, ROOT_CONTEXT, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { isContext } from "./diagnosis-telemetry.ts";
import type { FallbackRecord } from "./fallback.ts";

/** These options tell where the telemetry goes. The default is the provider that the program registers. */
export interface FallbackTelemetryOptions {
  readonly meter?: Meter | undefined;
  readonly tracer?: Tracer | undefined;
}

/** This function takes the records of one or more messages. Give it to the option of the same name of `fallback()`. */
export interface FallbackTelemetry {
  readonly record: (record: FallbackRecord) => void;
}

/** These bounds of the buckets of `fallback.duration` are in milliseconds. */
export const FALLBACK_BOUNDS: readonly number[] = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000, 600000];

/**
 * This function makes the telemetry on a meter and a tracer.
 *
 * - `fallback.messages` counts the messages by their kind and their end state.
 * - `fallback.tries` counts the tries by the kind of the message, the path and the result of the try.
 * - `fallback.duration` is a histogram in milliseconds, from the start to the end of the message.
 * - The span `fallback` is in the trace of the message. It has one event for each try, with the text of its refusal.
 */
export const fallbackTelemetry = (options: FallbackTelemetryOptions = {}): FallbackTelemetry => {
  const meter = options.meter ?? metrics.getMeter("@mark1russell7/service");
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const messages = meter.createCounter("fallback.messages", { unit: "{message}", description: "The messages by their end state." });
  const tries = meter.createCounter("fallback.tries", { unit: "{try}", description: "The tries of each path by their result." });
  const duration = meter.createHistogram("fallback.duration", {
    unit: "ms",
    description: "The time from the start to the end of a message.",
    advice: { explicitBucketBoundaries: [...FALLBACK_BOUNDS] },
  });
  return {
    record: (record) => {
      const on = { "fallback.name": record.name, "fallback.state": record.state };
      messages.add(1, on);
      duration.record(record.took, on);
      for (const one of record.tries) tries.add(1, { "fallback.name": record.name, "fallback.path": one.path, "fallback.result": one.result });

      const end = Date.now();
      const from = end - record.took;
      const first = record.tries[0]?.start ?? 0;
      const span = tracer.startSpan(
        "fallback",
        { startTime: from, attributes: { ...on, "fallback.tries": record.tries.length, ...(record.path === null ? {} : { "fallback.path": record.path }) } },
        isContext(record.trace) ? record.trace : ROOT_CONTEXT,
      );
      for (const one of record.tries) {
        span.addEvent(
          "fallback.try",
          { "fallback.path": one.path, "fallback.result": one.result, "fallback.took": one.end - one.start, ...(one.error === null ? {} : { "fallback.error": one.error }) },
          from + (one.start - first),
        );
      }
      if (record.state === "exhausted") span.setStatus({ code: SpanStatusCode.ERROR, message: record.fault ?? "no path confirmed the message" });
      span.end(end);
    },
  };
};
