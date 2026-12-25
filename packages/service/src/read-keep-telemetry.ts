// The telemetry of the keeps of `/read-keep`: a span and a duration for each new read, and the count of the calls by the
// source of their answer. The entry `/otel` gives `readKeepTelemetry`, thus only that entry loads the API of OpenTelemetry.

import { ATTR_ERROR_TYPE } from "@mark1russell7/otel-ts/semconv";
import { errorMessage } from "@mark1russell7/text";
import { type Counter, type Histogram, type MeterProvider, metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { errorTypeOf } from "./loop-metrics.ts";
import type { ReadKeepTelemetry } from "./read-keep.ts";

/** These bounds of the buckets of `read_keep.read.duration` are in seconds. */
export const READ_KEEP_BOUNDS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

const SCOPE = "@mark1russell7/service";

interface KeepInstruments {
  readonly provider: MeterProvider;
  readonly calls: Counter;
  readonly duration: Histogram;
}

/**
 * This function makes the telemetry of the keeps of a program. Give it to the option `telemetry` of `readKeep`.
 *
 * - `read_keep.calls` counts the calls by the name of the keep and by `read_keep.from`: `new`, `joined` or `kept`.
 * - `read_keep.read.duration` is a histogram in seconds of the new reads, by the name and the outcome: `good`, `not_good` or `error`.
 * - The span `read_keep.read` has the time of a new read, in the trace of the caller that started it.
 * - The active span of a caller with a `joined` or a `kept` answer gets the event `read_keep.answer`, with the age of the answer in seconds.
 *
 * The instruments follow the global meter provider. Thus a program can call this function before its telemetry starts.
 */
export const readKeepTelemetry = (): ReadKeepTelemetry => {
  let made: KeepInstruments | undefined;
  const instruments = (): KeepInstruments => {
    const provider = metrics.getMeterProvider();
    if (made?.provider === provider) return made;
    const meter = provider.getMeter(SCOPE);
    made = {
      provider,
      calls: meter.createCounter("read_keep.calls", { unit: "{call}", description: "The calls of a keep of reads, by the source of the answer." }),
      duration: meter.createHistogram("read_keep.read.duration", {
        unit: "s",
        description: "The time of a new read of a keep.",
        advice: { explicitBucketBoundaries: [...READ_KEEP_BOUNDS] },
      }),
    };
    return made;
  };
  return {
    called: (name, { from, ageMs }) => {
      instruments().calls.add(1, { "read_keep.name": name, "read_keep.from": from });
      if (from !== "new") trace.getActiveSpan()?.addEvent("read_keep.answer", { "read_keep.name": name, "read_keep.from": from, "read_keep.age": ageMs / 1000 });
    },
    load: (name, read) => {
      const start = performance.now();
      return trace.getTracer(SCOPE).startActiveSpan("read_keep.read", { kind: SpanKind.INTERNAL, attributes: { "read_keep.name": name } }, async (span) => {
        const labels: Record<string, string> = { "read_keep.name": name, "read_keep.outcome": "error" };
        try {
          const end = await read();
          labels["read_keep.outcome"] = end.good ? "good" : "not_good";
          return end;
        } catch (error) {
          labels[ATTR_ERROR_TYPE] = errorTypeOf(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
          throw error;
        } finally {
          span.setAttributes(labels);
          span.end();
          instruments().duration.record((performance.now() - start) / 1000, labels);
        }
      });
    },
  };
};
