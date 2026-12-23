// The records of a graph runner, and the port of its telemetry. The runner loads no package of OpenTelemetry: the entry `/otel`
// makes the telemetry, and the runner loads it by its name when the program has telemetry.

import type { NodeCheckReport, NodeHealth, NodePhase, NodeReason, NodeRole, NodeStep } from "./types.ts";

/** The state of a run: `stopping` starts at the request of the stop, and `stopped` comes after the last step. */
export type GraphState = "starting" | "running" | "stopping" | "stopped";

/** The end of a step. `late` is a step that did not end in its cap: the runner goes on without it. */
export type StepOutcome = "done" | "failed" | "late";

/** A graph record is one event of a runner. The times are in milliseconds on the clock of the runner. */
export type GraphRecord = { readonly at: number } & (
  | { readonly kind: "state"; readonly from: GraphState; readonly to: GraphState; readonly cause: string }
  | { readonly kind: "phase"; readonly node: string; readonly from: NodePhase; readonly to: NodePhase }
  | { readonly kind: "step"; readonly node: string; readonly step: NodeStep; readonly took: number; readonly outcome: StepOutcome; readonly error?: unknown }
  | { readonly kind: "check"; readonly node: string; readonly check: string; readonly state: NodeCheckReport["state"]; readonly cause: string | null }
  | { readonly kind: "health"; readonly node: string; readonly from: NodeHealth; readonly to: NodeHealth; readonly because: readonly NodeReason[] }
);

/** A sweep is one walk of the runner over the layers: the start and the stop of the graph. */
export type SweepName = "start" | "stop";

/** The facts of a node that its telemetry has. */
export interface NodeFacts {
  readonly id: string;
  readonly type: string;
  readonly role: NodeRole;
  readonly layer: number;
}

/** The end of a step for its telemetry. */
export interface StepEnd {
  readonly outcome: StepOutcome;
  readonly error?: unknown;
}

/** The graph telemetry gives a span to each sweep and to each step, and takes each record. `graphTelemetry` of the entry `/otel` makes it. */
export interface GraphTelemetry {
  sweep<T>(name: SweepName, graph: string, run: () => Promise<T>): Promise<T>;
  step(node: NodeFacts, step: NodeStep, run: () => Promise<StepEnd>): Promise<StepEnd>;
  record(record: GraphRecord): void;
}
