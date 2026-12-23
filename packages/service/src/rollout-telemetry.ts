// The telemetry of a rollout: a span for the rollout with a child for each step, two counters and a log entry for each step.
// The entry `/otel` gives this function, thus only that entry loads the API of OpenTelemetry.

import { type Attributes, metrics, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import type { RolloutEvent, RolloutTelemetry } from "./rollout.ts";
import type { VerdictTelemetryOptions } from "./verdict-telemetry.ts";

/**
 * This function makes the telemetry of a rollout, for the option `telemetry` of `runRollout`.
 *
 * - `service.rollout.steps` counts the steps, with `service.rollout.step` (`deploy`, `gate` or `undo`) and `service.rollout.outcome`.
 * - `service.rollout.answers` counts the rollouts, with `service.rollout.outcome`.
 * - The span of a step is a child of the span of its rollout. A step that does not pass has the status of an error.
 */
export const rolloutTelemetry = (options: VerdictTelemetryOptions = {}): RolloutTelemetry => {
  const meter = options.meter ?? metrics.getMeter("@mark1russell7/service");
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const steps = meter.createCounter("service.rollout.steps", { unit: "{step}", description: "The steps of the rollouts that ended." });
  const answers = meter.createCounter("service.rollout.answers", { unit: "{rollout}", description: "The rollouts that ended." });

  const spanned = <T>(name: string, attributes: Attributes, run: (span: Span) => Promise<T>): Promise<T> =>
    tracer.startActiveSpan(name, { attributes }, async (span) => {
      try {
        return await run(span);
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  /** The outcome of a step. A step that the owner stopped has no event. */
  const outcomeOf = (event: RolloutEvent | null): string => (event === null ? "stopped" : event.ev === "gate" ? event.verdict.outcome : event.outcome);
  const end = (span: Span, outcome: string, bad: boolean, reason: string | null): void => {
    span.setAttribute("service.rollout.outcome", outcome);
    if (bad) span.setStatus({ code: SpanStatusCode.ERROR, message: reason ?? outcome });
  };

  return {
    rollout: (plan, run) =>
      spanned(`rollout ${plan.name}`, { "service.rollout.name": plan.name, "service.rollout.from": plan.from, "service.rollout.to": plan.to }, async (span) => {
        const result = await run();
        const bad = result.outcome === "refused" || result.outcome === "stuck";
        end(span, result.outcome, bad, result.reason);
        answers.add(1, { "service.rollout.name": plan.name, "service.rollout.outcome": result.outcome });
        options.logger?.log(bad ? "warn" : "info", `the rollout ${plan.name} to ${plan.to} is ${result.outcome}`, { cell: result.cell, reason: result.reason, versions: result.versions });
        return result;
      }),
    step: (plan, step, run) => {
      const kind = step.do === "deploy" && step.version === plan.from ? "undo" : step.do;
      const attributes = { "service.rollout.name": plan.name, "service.rollout.step": kind };
      return spanned(`rollout ${kind}`, { ...attributes, "service.rollout.cell": step.cell }, async (span) => {
        const event = await run();
        const outcome = outcomeOf(event);
        const bad = event !== null && outcome !== "ok";
        end(span, outcome, bad, event === null ? null : event.ev === "gate" ? event.verdict.reason : event.error);
        steps.add(1, { ...attributes, "service.rollout.outcome": outcome });
        options.logger?.log(bad ? "warn" : "info", `the ${kind} of the cell ${step.cell} is ${outcome}`, { rollout: plan.name, cell: step.cell });
        return event;
      });
    },
  };
};
