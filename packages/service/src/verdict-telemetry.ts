// The telemetry of the removal guard and of the canary: each decision and each answer as metrics, a log entry and a span.
// The entry `/otel` gives this function, thus only that entry loads the API of OpenTelemetry.

import { type Meter, metrics, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import type { CanaryVerdict } from "./canary.ts";
import type { Logger } from "./logger.ts";
import type { RemovalDecision } from "./removal.ts";

/** These options tell where the telemetry goes. The default is the provider that the program registers. */
export interface VerdictTelemetryOptions {
  readonly meter?: Meter | undefined;
  readonly tracer?: Tracer | undefined;
  /** This logger gets one entry for each decision and each answer. Without it, the telemetry writes no log. */
  readonly logger?: Logger | undefined;
}

/** These functions take the decisions and the answers. Give the first two to the options of the guard and of the canary. */
export interface VerdictTelemetry {
  readonly onDecision: (decision: RemovalDecision) => void;
  readonly onVerdict: (verdict: CanaryVerdict) => void;
  /** This function does a canary in a span, thus the span of each trial is a child of it. */
  readonly span: (name: string, run: () => Promise<CanaryVerdict>) => Promise<CanaryVerdict>;
}

/**
 * This function makes the telemetry on a meter, a tracer and a logger.
 *
 * - `service.removal.decisions` counts the changes of the decision, with `service.removal.action` and `service.removal.reason`.
 * - `service.removal.removed` is the count of services that a guard holds away from their callers.
 * - `service.canary.answers` counts the answers, with `service.canary.outcome` and `service.canary.reason`.
 * - `service.canary.duration` is a histogram in seconds.
 * - Each removal and each `failed` canary is a log entry at `warn`. The others are at `info`.
 */
export const verdictTelemetry = (options: VerdictTelemetryOptions = {}): VerdictTelemetry => {
  const meter = options.meter ?? metrics.getMeter("@mark1russell7/service");
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const decisions = meter.createCounter("service.removal.decisions", { unit: "{decision}", description: "The changes of the decision of a removal guard." });
  const removed = meter.createUpDownCounter("service.removal.removed", { unit: "{service}", description: "The services that a guard holds away from their callers." });
  const answers = meter.createCounter("service.canary.answers", { unit: "{canary}", description: "The answers of the canaries." });
  const duration = meter.createHistogram("service.canary.duration", {
    unit: "s",
    description: "The time from the start of a canary to its answer.",
    advice: { explicitBucketBoundaries: [0.1, 0.5, 1, 5, 10, 30, 60, 300, 900, 3600] },
  });
  const away = new Set<string>();

  return {
    onDecision: (decision) => {
      const service = { "service.removal.service": decision.service };
      decisions.add(1, { ...service, "service.removal.action": decision.action, "service.removal.reason": decision.reason });
      const remove = decision.action === "remove";
      if (remove !== away.has(decision.service)) {
        removed.add(remove ? 1 : -1, service);
        if (remove) away.add(decision.service);
        else away.delete(decision.service);
      }
      options.logger?.log(remove ? "warn" : "info", `the guard ${remove ? "removes" : "keeps"} ${decision.service}: ${decision.reason}`, { ...decision });
    },
    onVerdict: (verdict) => {
      const attributes = { "service.canary.name": verdict.name, "service.canary.outcome": verdict.outcome, "service.canary.reason": verdict.reason };
      answers.add(1, attributes);
      duration.record(verdict.took / 1000, attributes);
      options.logger?.log(verdict.outcome === "failed" ? "warn" : "info", `the canary ${verdict.name} is ${verdict.outcome}: ${verdict.reason}`, { ...verdict });
    },
    span: (name, run) =>
      tracer.startActiveSpan(`canary ${name}`, async (span) => {
        try {
          const verdict = await run();
          span.setAttributes({
            "service.canary.name": name,
            "service.canary.outcome": verdict.outcome,
            "service.canary.reason": verdict.reason,
            "service.canary.failed": verdict.canary.failed,
            "service.canary.passed": verdict.canary.passed,
          });
          if (verdict.outcome === "failed") span.setStatus({ code: SpanStatusCode.ERROR, message: verdict.reason });
          return verdict;
        } catch (error) {
          span.recordException(error instanceof Error ? error : String(error));
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      }),
  };
};
