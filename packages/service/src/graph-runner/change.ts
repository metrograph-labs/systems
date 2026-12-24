// The live change of a service graph that runs (SYS-183): the difference of the graph of today and a new graph, as data. The
// runner applies it (`GraphRun.change`), and a view can show it before the change.

import type { ServiceNode } from "../graph.ts";
import { comparableNode } from "../graph-compare.ts";
import type { ServicePlan } from "./plan.ts";
import { touchedNodes } from "./plan.ts";

/** A graph difference has each node of the two graphs in one of five lists. */
export interface GraphDifference {
  /** These nodes are only in the old graph. They stop. */
  readonly left: readonly string[];
  /** These nodes are only in the new graph. They start. */
  readonly came: readonly string[];
  /** These nodes have another type, another config, other settings of the runner or other dependencies. They start again. */
  readonly changed: readonly string[];
  /** These nodes did not change, but they need a node of `changed` through hard edges. They start again. */
  readonly dependents: readonly string[];
  /** These nodes keep their work. */
  readonly kept: readonly string[];
}

/** The result of a live change: its difference, and the nodes that are not open after it. */
export interface GraphChangeResult {
  /** `done` tells that each node of the new graph is open. `partial` tells that a node of it is down. */
  readonly outcome: "done" | "partial";
  readonly difference: GraphDifference;
  /** These nodes of the new graph are not open. A node that failed starts again by its restart rule, and an operator can hold a node. */
  readonly down: readonly string[];
}

/**
 * This function gives the difference of a list of nodes and the plan of a new graph. `to` has the records of the new graph.
 * The lists of the old graph have its sequence, and the other lists have the sequence of the new plan.
 *
 * A node with a soft edge to a changed node keeps its work, because each read of a dependency gives the value of that time.
 * A dependency that comes or that leaves changes the edges of the node itself.
 */
export const graphDifference = (from: readonly ServiceNode[], to: readonly ServiceNode[], plan: Pick<ServicePlan, "nodes">): GraphDifference => {
  const before = new Map(from.map((node) => [node.id, node]));
  const after = new Map(to.map((node) => [node.id, node]));
  const ids = plan.nodes.map(({ id }) => id);
  const came = ids.filter((id) => !before.has(id));
  const changed = ids.filter((id) => before.has(id) && comparableNode(before.get(id)!) !== comparableNode(after.get(id)!));
  const direct = new Set([...came, ...changed]);
  const need = new Set(changed.flatMap((id) => touchedNodes(plan.nodes, id, "dependents")));
  const dependents = ids.filter((id) => need.has(id) && !direct.has(id));
  return {
    left: from.filter(({ id }) => !after.has(id)).map(({ id }) => id),
    came,
    changed,
    dependents,
    kept: ids.filter((id) => !direct.has(id) && !need.has(id)),
  };
};
