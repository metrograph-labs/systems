// The telemetry of the diagnosis port (SYS-139 part 1): each verdict as metrics and as a span. The entry `/otel` gives
// `diagnosisTelemetry`, thus only that entry loads the API of OpenTelemetry.

import { type Context, type Meter, metrics, ROOT_CONTEXT, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import type { DiagnosisRecord } from "./diagnosis.ts";

/** These options tell where the telemetry goes. The default is the provider that the program registers. */
export interface DiagnosisTelemetryOptions {
  readonly meter?: Meter | undefined;
  readonly tracer?: Tracer | undefined;
}

/** This function takes the records of one or more runners. Give it to the option of the same name of `diagnosis()`. */
export interface DiagnosisTelemetry {
  readonly record: (record: DiagnosisRecord) => void;
}

/** These bounds of the buckets of `diagnosis.duration` are in milliseconds. */
export const DIAGNOSIS_BOUNDS: readonly number[] = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

/** This function tells if a value is a context of OpenTelemetry. The core keeps a trace as `unknown`. */
export const isContext = (value: unknown): value is Context => typeof (value as Partial<Context> | null | undefined)?.getValue === "function";

/**
 * This function makes the telemetry on a meter and a tracer.
 *
 * - `diagnosis.verdicts` counts each verdict, and `diagnosis.declined` counts each verdict below the floor of its action.
 * - `diagnosis.duration` is a histogram in milliseconds, from the failure to the verdict.
 * - `diagnosis.probes` counts the probes that each diagnosis spent.
 * - Their attributes are only the cause, the kind of the action and the kind of the source. Thus the count of series is bounded.
 * - The span `diagnosis` has the text of the failure, its target and the facts. It is in the trace of the scope of the failure.
 */
export const diagnosisTelemetry = (options: DiagnosisTelemetryOptions = {}): DiagnosisTelemetry => {
  const meter = options.meter ?? metrics.getMeter("@mark1russell7/service");
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const verdicts = meter.createCounter("diagnosis.verdicts", { unit: "{verdict}", description: "The verdicts of the diagnosis port." });
  const declined = meter.createCounter("diagnosis.declined", { unit: "{verdict}", description: "The verdicts below the floor of their action." });
  const probes = meter.createCounter("diagnosis.probes", { unit: "{probe}", description: "The probes that the diagnoses spent." });
  const duration = meter.createHistogram("diagnosis.duration", {
    unit: "ms",
    description: "The time from a failure to its verdict.",
    advice: { explicitBucketBoundaries: [...DIAGNOSIS_BOUNDS] },
  });
  return {
    record: (record) => {
      const { failure, verdict } = record;
      const on = { "diagnosis.cause": verdict.cause, "diagnosis.action": verdict.action.kind, "diagnosis.source": failure.source.kind };
      verdicts.add(1, on);
      duration.record(record.took, on);
      if (record.reason === "floor") declined.add(1, on);
      if (record.probes > 0) probes.add(record.probes, on);

      const end = Date.now();
      const parent = isContext(failure.scope.trace) ? failure.scope.trace : ROOT_CONTEXT;
      const span = tracer.startSpan(
        "diagnosis",
        {
          startTime: end - record.took,
          attributes: {
            ...on,
            "diagnosis.taken": record.taken,
            "diagnosis.confidence": verdict.confidence,
            "diagnosis.shared": record.shared,
            "diagnosis.facts": [...verdict.facts],
            "diagnosis.failure": failure.cause,
            "diagnosis.source.name": failure.source.name,
            ...(record.reason === null ? {} : { "diagnosis.reason": record.reason }),
            ...(record.droppedLabel === null ? {} : { "diagnosis.dropped_label": record.droppedLabel }),
            ...(failure.target === null ? {} : { "server.address": failure.target.host, "server.port": failure.target.port }),
          },
        },
        parent,
      );
      if (record.fault !== null) span.setStatus({ code: SpanStatusCode.ERROR, message: record.fault });
      span.end(end);
    },
  };
};
