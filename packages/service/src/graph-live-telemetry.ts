// The telemetry of a live graph: each change as metrics, a log entry and a span with one child for each step. The entry
// `/otel` gives this function, thus only that entry loads the API of OpenTelemetry.

import { context, type Meter, metrics, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import type { GraphChangeRecord } from "./graph-live.ts";
import type { Logger } from "./logger.ts";

/** These options tell where the telemetry goes. The default is the provider that the program registers. */
export interface GraphTelemetryOptions {
  readonly meter?: Meter | undefined;
  readonly tracer?: Tracer | undefined;
  /** This logger gets one entry for each change. Without it, the telemetry writes no log. */
  readonly logger?: Logger | undefined;
}

/** This function takes the records of one or more live graphs. Give it to the option `record` of `liveGraph`. */
export interface GraphTelemetry {
  readonly record: (record: GraphChangeRecord) => void;
}

/** These bounds are in seconds, from 1 ms to 60 s. */
const STEP_BOUNDS: readonly number[] = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60];

/**
 * This function makes the telemetry on a meter, a tracer and a logger. The id of a node is in a span only, because a
 * metric with it has too many series.
 *
 * - `service.graph.changes` counts the changes, with `service.graph.outcome`.
 * - `service.graph.steps` counts the steps, with `service.graph.step`, `service.graph.result` and `service.node.type`.
 * - `service.graph.step.duration` is a histogram in seconds, with the same attributes.
 * - `service.graph.nodes` is the count of nodes that operate.
 * - The span `service.graph.change` is in the active trace, and each step is a child of it.
 * - A change that is not `done` is a log entry at `warn`, and its span has the status of an error.
 */
export const graphTelemetry = (options: GraphTelemetryOptions = {}): GraphTelemetry => {
  const meter = options.meter ?? metrics.getMeter("@mark1russell7/service");
  const tracer = options.tracer ?? trace.getTracer("@mark1russell7/service");
  const changes = meter.createCounter("service.graph.changes", { unit: "{change}", description: "The changes of a live graph by their outcome." });
  const steps = meter.createCounter("service.graph.steps", { unit: "{step}", description: "The stops and the starts of nodes by their result." });
  const duration = meter.createHistogram("service.graph.step.duration", {
    unit: "s",
    description: "The time of one stop or one start of a node.",
    advice: { explicitBucketBoundaries: [...STEP_BOUNDS] },
  });
  const nodes = meter.createUpDownCounter("service.graph.nodes", { unit: "{node}", description: "The nodes that operate." });
  return {
    record: (record) => {
      const on = { "service.graph.name": record.name };
      const outcome = { ...on, "service.graph.outcome": record.outcome };
      const { change } = record;
      const why = record.outcome === "refused" ? record.problems : record.steps.flatMap((step) => (step.why === undefined ? [] : [`${step.id}: ${step.why}`]));
      changes.add(1, outcome);

      const end = Date.now();
      const begin = end - record.took;
      const span = tracer.startSpan("service.graph.change", {
        startTime: begin,
        attributes: {
          ...outcome,
          ...(change === null
            ? {}
            : {
                "service.graph.left": [...change.left],
                "service.graph.came": [...change.came],
                "service.graph.changed": [...change.changed],
                "service.graph.dependents": [...change.dependents],
                "service.graph.kept": change.kept.length,
              }),
        },
      });
      const inside = trace.setSpan(context.active(), span);
      let moved = 0;
      for (const step of record.steps) {
        const kind = { ...on, "service.graph.step": step.step, "service.graph.result": step.result, "service.node.type": step.type };
        steps.add(1, kind);
        duration.record((step.to - step.from) / 1000, kind);
        // a node counts as stopped after each stop, also after a stop that failed
        if (step.step === "stop") moved -= 1;
        else if (step.result === "done") moved += 1;
        const child = tracer.startSpan(`service.node.${step.step}`, { startTime: begin + step.from, attributes: { ...kind, "service.node.id": step.id } }, inside);
        if (step.result !== "done") child.setStatus({ code: SpanStatusCode.ERROR, message: step.why ?? step.result });
        child.end(begin + step.to);
      }
      if (moved !== 0) nodes.add(moved, on);
      if (record.outcome !== "done") span.setStatus({ code: SpanStatusCode.ERROR, message: why.join("; ") });
      span.end(end);
      options.logger?.log(record.outcome === "done" ? "info" : "warn", `the change of the graph ${record.name} is ${record.outcome}`, {
        ...(change === null ? {} : { left: change.left, came: change.came, changed: change.changed, dependents: change.dependents, kept: change.kept.length }),
        ...(why.length === 0 ? {} : { why }),
        took: record.took,
      });
    },
  };
};
