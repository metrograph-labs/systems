// The telemetry of the worker threads of `/thread`: a span and a duration for each job, and the counts of the stops and of
// the fallbacks. The entry `/otel` gives `threadTelemetry`, thus only that entry loads the API of OpenTelemetry.

import { runInIncomingSpan } from "@mark1russell7/otel-ts/incoming-span";
import { errorMessage } from "@mark1russell7/text";
import { context, type Counter, type Histogram, type MeterProvider, metrics, propagation, SpanKind, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import type { ThreadTelemetry } from "./thread.ts";

/** These options name the telemetry of the threads of a program. */
export interface ThreadTelemetryOptions {
  /** This name is the scope of the tracer and of the meter. The default is `@mark1russell7/service`. */
  readonly scope?: string | undefined;
  /** This text starts the name of the span, of each metric and of each attribute. The default is `job_thread`. */
  readonly prefix?: string | undefined;
}

/** These bounds of the buckets of `job_thread.call.duration` are in seconds. */
export const THREAD_BOUNDS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

interface ThreadInstruments {
  readonly provider: MeterProvider;
  readonly duration: Histogram;
  readonly stops: Counter;
  readonly fallbacks: Counter;
}

/**
 * This function makes the telemetry of the threads. Give it to the option `telemetry` of a `JobThread` and of
 * `serveThread`. The names below have the default prefix.
 *
 * - The span `job_thread.call` has the time from the send to the answer, in the trace of the caller. The job of the worker
 *   gets a child span with the name of the job.
 * - `job_thread.call.duration` is a histogram in seconds, by the thread, the job and the outcome.
 * - `job_thread.stops` counts the stops that no caller asked for, by the thread and the reason.
 * - `job_thread.fallbacks` counts the jobs that the main thread did, by the thread and the job.
 *
 * The instruments follow the global meter provider. Thus a program can call this function before its telemetry starts.
 */
export const threadTelemetry = (options: ThreadTelemetryOptions = {}): ThreadTelemetry => {
  const { scope = "@mark1russell7/service", prefix = "job_thread" } = options;
  const tracer = (): Tracer => trace.getTracer(scope);
  let made: ThreadInstruments | undefined;
  const instruments = (): ThreadInstruments => {
    const provider = metrics.getMeterProvider();
    if (made?.provider === provider) return made;
    const meter = provider.getMeter(scope);
    made = {
      provider,
      duration: meter.createHistogram(`${prefix}.call.duration`, {
        unit: "s",
        description: "The time of a job of a worker thread, with its wait.",
        advice: { explicitBucketBoundaries: [...THREAD_BOUNDS] },
      }),
      stops: meter.createCounter(`${prefix}.stops`, { unit: "{stop}", description: "The stops of a worker thread that no caller asked for." }),
      fallbacks: meter.createCounter(`${prefix}.fallbacks`, { unit: "{job}", description: "The jobs that the main thread did because the worker thread was not up." }),
    };
    return made;
  };
  return {
    call: ({ thread, job }, send) => {
      const labels = { [`${prefix}.name`]: thread, [`${prefix}.job`]: job };
      const start = performance.now();
      return tracer().startActiveSpan(`${prefix}.call`, { kind: SpanKind.INTERNAL, attributes: labels }, async (span) => {
        let outcome = "ok";
        try {
          const headers: Record<string, string> = {};
          propagation.inject(context.active(), headers);
          return await send(headers);
        } catch (error) {
          outcome = "error";
          span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
          throw error;
        } finally {
          span.setAttribute(`${prefix}.outcome`, outcome);
          span.end();
          instruments().duration.record((performance.now() - start) / 1000, { ...labels, [`${prefix}.outcome`]: outcome });
        }
      });
    },
    stopped: ({ thread, reason }) => instruments().stops.add(1, { [`${prefix}.name`]: thread, [`${prefix}.reason`]: reason }),
    fellBack: ({ thread, job }) => instruments().fallbacks.add(1, { [`${prefix}.name`]: thread, [`${prefix}.job`]: job }),
    serve: (job, headers, work) => runInIncomingSpan(job, headers, work, { tracer: tracer() }),
  };
};
