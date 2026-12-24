// The telemetry of a graph runner: a span for each sweep and for each step, the time of each step, and the readiness of each
// node. The entry `/otel` gives this function, thus only that entry loads the API of OpenTelemetry.

import { type Context, context, type Meter, metrics, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { errorTypeOf } from "../loop-metrics.ts";
import type { GraphTelemetry } from "./records.ts";

/** These options tell where the telemetry of a graph goes. The default is the provider that the program registers. */
export interface GraphRunnerTelemetryOptions {
  readonly meter?: Meter | undefined;
  readonly tracer?: Tracer | undefined;
}

/** These bounds of the buckets are in seconds. A step of a node takes from some milliseconds to its cap. */
export const NODE_STEP_BOUNDS: readonly number[] = [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60];

/**
 * This function makes the telemetry of a graph on a meter and a tracer.
 *
 * - `service.graph.start`, `service.graph.stop`, `service.graph.restart`, `service.graph.drain` and `service.graph.change` are the spans of the sweeps. `service.node.<step>` is the span of each step.
 * - `service.graph.changes` counts the live changes, with `service.graph.outcome`. The span of a change has the ids of its difference.
 * - `service.node.step.duration` is a histogram in seconds, with the node, its type, the step and its outcome.
 * - `service.node.failures` counts the failures of a node, with `service.node.escalated` for a failure past the limit.
 * - `service.node.check.passing` is 1 for a check that passes, and 0 for a check that fails.
 * - `service.node.ready` is 1 for a node that is ready or degraded, and 0 for a node that is down.
 *
 * The spans of the steps are not active, as the span of the start of `run()`. A loop that a step starts operates for days, and
 * its calls are not children of the start.
 */
export const graphRunnerTelemetry = (options: GraphRunnerTelemetryOptions = {}): GraphTelemetry => {
  const meter = options.meter ?? metrics.getMeter("@mark1russell7/service");
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const duration = meter.createHistogram("service.node.step.duration", {
    unit: "s",
    description: "The time of one step of a node of the service graph.",
    advice: { explicitBucketBoundaries: [...NODE_STEP_BOUNDS] },
  });
  const ready = meter.createGauge("service.node.ready", { unit: "1", description: "1 for a node that is ready or degraded, and 0 for a node that is down." });
  const passing = meter.createGauge("service.node.check.passing", { unit: "1", description: "1 for a check of a node that passes, and 0 for a check that fails." });
  const failures = meter.createCounter("service.node.failures", { unit: "{failure}", description: "The failures of a node of the service graph." });
  const changes = meter.createCounter("service.graph.changes", { unit: "{change}", description: "The changes of a live graph by their outcome." });
  // the runner does one sweep at a time, thus each step in it has this parent
  let parent: Context | undefined;

  return {
    async sweep(name, graph, run) {
      const span = tracer.startSpan(`service.graph.${name}`, { attributes: { "service.graph.name": graph } });
      const outer = parent;
      parent = trace.setSpan(context.active(), span);
      try {
        return await run();
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setAttribute("error.type", errorTypeOf(error));
        span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
        throw error;
      } finally {
        parent = outer;
        span.end();
      }
    },
    async step({ id, type, role, layer }, step, run) {
      const node = { "service.node.id": id, "service.node.type": type };
      const span = tracer.startSpan(`service.node.${step}`, { attributes: { ...node, "service.node.role": role, "service.node.layer": layer } }, parent ?? context.active());
      const started = performance.now();
      const end = await run();
      const failed = end.outcome !== "done";
      const attributes = { ...node, "service.node.step": step, "service.node.step.outcome": end.outcome, ...(failed ? { "error.type": errorTypeOf(end.error) } : {}) };
      duration.record((performance.now() - started) / 1000, attributes);
      span.setAttribute("service.node.step.outcome", end.outcome);
      if (failed) {
        span.recordException(end.error instanceof Error ? end.error : String(end.error));
        span.setAttribute("error.type", errorTypeOf(end.error));
        span.setStatus({ code: SpanStatusCode.ERROR, message: end.error instanceof Error ? end.error.message : String(end.error) });
      }
      span.end();
      return end;
    },
    record(record) {
      if (record.kind === "change") {
        const outcome = { "service.graph.name": record.graph, "service.graph.outcome": record.outcome };
        changes.add(1, outcome);
        const { difference, down } = record;
        // a refused change has no sweep, thus it has no span of its own
        if (difference === null || parent === undefined) return;
        const span = trace.getSpan(parent)!;
        span.setAttributes({
          ...outcome,
          "service.graph.left": [...difference.left],
          "service.graph.came": [...difference.came],
          "service.graph.changed": [...difference.changed],
          "service.graph.dependents": [...difference.dependents],
          "service.graph.kept": difference.kept.length,
          "service.graph.down": [...down],
        });
        if (record.outcome !== "done") span.setStatus({ code: SpanStatusCode.ERROR, message: `these nodes are down: ${down.join(", ")}` });
        return;
      }
      if (record.kind === "health") ready.record(record.to === "down" ? 0 : 1, { "service.node.id": record.node });
      if (record.kind === "restart" || record.kind === "escalation")
        failures.add(1, { "service.node.id": record.node, "service.node.escalated": record.kind === "escalation", "error.type": errorTypeOf(record.error) });
      if (record.kind === "check") passing.record(record.state === "passing" ? 1 : 0, { "service.node.id": record.node, "service.node.check.name": record.check });
    },
  };
};
