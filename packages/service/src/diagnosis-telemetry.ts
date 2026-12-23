// The telemetry of the diagnosis port (SYS-139 parts 1 and 3): each verdict and each park as metrics and as a span. The entry `/otel` gives
// `diagnosisTelemetry`, thus only that entry loads the API of OpenTelemetry.

import { type Context, type Meter, metrics, ROOT_CONTEXT, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import type { DiagnosisEvent, DiagnosisRecord, Failure, Verdict } from "./diagnosis.ts";

/** These options tell where the telemetry goes. The default is the provider that the program registers. */
export interface DiagnosisTelemetryOptions {
  readonly meter?: Meter | undefined;
  readonly tracer?: Tracer | undefined;
}

/** These functions take the records and the events of one or more runners. Spread them in the options of `diagnosis()`. */
export interface DiagnosisTelemetry {
  readonly record: (record: DiagnosisRecord) => void;
  readonly event: (event: DiagnosisEvent) => void;
}

/** These bounds of the buckets of `diagnosis.duration` are in milliseconds. */
export const DIAGNOSIS_BOUNDS: readonly number[] = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

/** These bounds of the buckets of `diagnosis.park.duration` are in seconds. */
export const DIAGNOSIS_PARK_BOUNDS: readonly number[] = [0.1, 0.5, 1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];

/**
 * This map has the context of the span of each round that `tracedRound` starts, by the scope of the round. A round starts
 * its own trace after its scope, thus the scope does not have it. A round of another copy of service has no entry here,
 * and its diagnosis then has a trace of its own.
 */
export const roundTraces: WeakMap<object, Context> = new WeakMap();

/** This function tells if a value is a context of OpenTelemetry. The core keeps a trace as `unknown`. */
export const isContext = (value: unknown): value is Context => typeof (value as Partial<Context> | null | undefined)?.getValue === "function";

/**
 * This function makes the telemetry on a meter and a tracer.
 *
 * - `diagnosis.verdicts` counts each verdict, and `diagnosis.declined` counts each verdict below the floor of its action.
 * - `diagnosis.duration` is a histogram in milliseconds, from the failure to the verdict.
 * - `diagnosis.probes` counts the probes that each diagnosis spent.
 * - `diagnosis.parked` counts the parked sources. `diagnosis.park.duration` is a histogram in seconds of each
 *   park, with its end as an attribute: `bound`, `resume` or `stop`.
 * - `diagnosis.stops` counts each source that stopped for a permanent fault, one time until its next pass.
 * - `diagnosis.recovery.probes` counts each probe of a wait on the network, with its answer: `back`, `down` or `fault`.
 * - Their attributes are only the cause, the kind of the action and the kind of the source. Thus the count of series is bounded.
 * - The span `diagnosis` has the text of the failure, its target and the facts. It is in the trace of the scope of the failure, or in the
 *   trace of the round that failed (`tracedRound`).
 * - The span `diagnosis.park` is one park from its start to its end, in the same trace.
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
  const parked = meter.createUpDownCounter("diagnosis.parked", { unit: "{source}", description: "The sources that are parked now." });
  const parkDuration = meter.createHistogram("diagnosis.park.duration", {
    unit: "s",
    description: "The time from the start of a park to its end.",
    advice: { explicitBucketBoundaries: [...DIAGNOSIS_PARK_BOUNDS] },
  });
  const stops = meter.createCounter("diagnosis.stops", { unit: "{source}", description: "The sources that stopped for a permanent fault." });
  const recoveryProbes = meter.createCounter("diagnosis.recovery.probes", { unit: "{probe}", description: "The probes of the waits on the network." });
  const seriesOf = (failure: Failure, verdict: Verdict) => ({ "diagnosis.cause": verdict.cause, "diagnosis.action": verdict.action.kind, "diagnosis.source": failure.source.kind });
  const parentOf = (failure: Failure): Context => (isContext(failure.scope.trace) ? failure.scope.trace : (roundTraces.get(failure.scope) ?? ROOT_CONTEXT));
  return {
    event: (event) => {
      if (event.kind === "probed") {
        recoveryProbes.add(1, { "diagnosis.answer": event.fault !== null ? "fault" : event.back ? "back" : "down" });
        return;
      }
      const on = seriesOf(event.failure, event.verdict);
      if (event.kind === "parked") parked.add(1, on);
      else if (event.kind === "stopped") stops.add(1, on);
      else {
        parked.add(-1, on);
        parkDuration.record(event.took / 1000, { ...on, "diagnosis.park.end": event.by });
        const end = Date.now();
        const attributes = { ...on, "diagnosis.park.end": event.by, "diagnosis.source.name": event.failure.source.name };
        tracer.startSpan("diagnosis.park", { startTime: end - event.took, attributes }, parentOf(event.failure)).end(end);
      }
    },
    record: (record) => {
      const { failure, verdict } = record;
      const on = seriesOf(failure, verdict);
      verdicts.add(1, on);
      duration.record(record.took, on);
      if (record.reason === "floor") declined.add(1, on);
      if (record.probes > 0) probes.add(record.probes, on);

      const end = Date.now();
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
        parentOf(failure),
      );
      if (record.fault !== null) span.setStatus({ code: SpanStatusCode.ERROR, message: record.fault });
      span.end(end);
    },
  };
};
