// The telemetry of an admission: its records as instruments of OpenTelemetry, its queue and its amounts as gauges, and a
// span for each request that asks for a lease. The entry `/otel` gives these functions, thus only that entry loads the API
// of OpenTelemetry. A request has no id in a metric.

import { type Attributes, type Meter, metrics, SpanKind, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import type { Admission, AdmissionRecord } from "./admission.ts";

/** The instruments of one or more admissions. */
export interface AdmissionMetrics {
  /** This method takes a record. Give it to the option `record` of `openAdmission`. */
  readonly record: (record: AdmissionRecord) => void;
  /** This method reads an admission at each collection of the metrics. It gives the function that stops the reads. */
  readonly observe: (admission: Admission) => () => void;
}

/** These bounds of the wait are in seconds, from 1 ms to 10 s. */
const WAIT_BOUNDS: readonly number[] = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/**
 * This function makes the instruments of the admissions on a meter. The default meter is the meter `@mark1russell7/service` of
 * the provider that the program registers. Each instrument has the attribute `admission.name`.
 *
 * - `admission.requests` counts the answers, with `admission.outcome` (admitted or shed). A refusal also has `error.type`
 *   (the reason) and `admission.resource` (the resource with no room).
 * - `admission.wait.duration` is the wait in the queue, with `admission.outcome`.
 * - `admission.lease.duration` is the time from the lease to its return.
 * - `admission.queue.length` is the count of requests that wait. It is the signal to add an instance.
 * - `admission.used` and `admission.size` are the amounts, by `admission.resource`.
 */
export const admissionMetrics = (meter: Meter = metrics.getMeter("@mark1russell7/service")): AdmissionMetrics => {
  const requests = meter.createCounter("admission.requests", { unit: "{request}", description: "The requests that asked for a lease, by the answer." });
  const wait = meter.createHistogram("admission.wait.duration", { unit: "s", description: "The wait of a request for its lease.", advice: { explicitBucketBoundaries: [...WAIT_BOUNDS] } });
  const held = meter.createHistogram("admission.lease.duration", { unit: "s", description: "The time from a lease to its return.", advice: { explicitBucketBoundaries: [...WAIT_BOUNDS] } });
  const length = meter.createObservableGauge("admission.queue.length", { unit: "{request}", description: "The requests that wait for a lease." });
  const used = meter.createObservableGauge("admission.used", { description: "The amount of a resource that the leases hold." });
  const size = meter.createObservableGauge("admission.size", { description: "The amount of a resource that the service has." });
  return {
    record: (record) => {
      const on: Attributes = { "admission.name": record.name };
      if (record.kind === "released") {
        held.record(record.held / 1000, on);
        return;
      }
      const outcome: Attributes = { ...on, "admission.outcome": record.kind };
      wait.record(record.waited / 1000, outcome);
      requests.add(
        1,
        record.kind === "admitted"
          ? outcome
          : { ...outcome, "error.type": record.reason, ...(record.resource === undefined ? {} : { "admission.resource": record.resource }) },
      );
    },
    observe: (admission) => {
      const on: Attributes = { "admission.name": admission.name };
      const read: Parameters<Meter["addBatchObservableCallback"]>[0] = (result) => {
        const reading = admission.reading();
        result.observe(length, reading.waiting, on);
        for (const [resource, value] of Object.entries(reading.used)) result.observe(used, value, { ...on, "admission.resource": resource });
        for (const [resource, value] of Object.entries(reading.size)) result.observe(size, value, { ...on, "admission.resource": resource });
      };
      const instruments = [length, used, size];
      meter.addBatchObservableCallback(read, instruments);
      return () => meter.removeBatchObservableCallback(read, instruments);
    },
  };
};

/**
 * This function wraps an admission. Each `take` is a span `admission <name>` in the active trace, from the request to the
 * answer. Thus a trace shows the time in the queue apart from the time of the work. The span has the outcome and the cost
 * of each resource. A refusal sets `error.type`, and it does not set the status of the span to error: the service did what
 * its declaration tells.
 */
export const tracedAdmission = (admission: Admission, options: { readonly tracer?: Tracer | undefined } = {}): Admission => {
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  return {
    ...admission,
    take: async (cost, takeOptions) => {
      const span = tracer.startSpan(`admission ${admission.name}`, { kind: SpanKind.INTERNAL, attributes: { "admission.name": admission.name } });
      try {
        for (const [resource, value] of Object.entries(cost)) span.setAttribute(`admission.cost.${resource}`, value);
        const answer = await admission.take(cost, takeOptions);
        span.setAttribute("admission.outcome", answer.ok ? "admitted" : "shed");
        if (!answer.ok) {
          span.setAttribute("error.type", answer.reason);
          if (answer.resource !== undefined) span.setAttribute("admission.resource", answer.resource);
        }
        return answer;
      } catch (error) {
        // only a cost that is not whole comes here
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute("error.type", error instanceof Error ? error.name : "_OTHER");
        throw error;
      } finally {
        span.end();
      }
    },
  };
};
