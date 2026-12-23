// The readiness of the nodes of a graph (SYS-178), as one pure function of the causes of each node. A node is ready when it has
// no cause of its own and each hard dependency is ready. A soft dependency that is down makes the node degraded, not down.

import type { ResolvedEdge } from "./check.ts";
import type { NodeHealth, NodeReason } from "./types.ts";

/** An own reason is a cause of the node itself: its phase, or a check that does not pass. */
export type OwnReason = Pick<NodeReason, "check" | "since">;

/** The readiness of one node: its health, and each cause of it with the path of dependencies to the cause. */
export interface NodeReadiness {
  readonly health: NodeHealth;
  readonly because: readonly NodeReason[];
}

/** This function keeps one reason for each cause: the reason with the shortest path. Two paths of a diamond then give one reason. */
const shortest = (reasons: readonly NodeReason[]): NodeReason[] => {
  const found = new Map<string, NodeReason>();
  for (const reason of reasons) {
    const key = JSON.stringify([reason.node, reason.check]);
    const other = found.get(key);
    if (other === undefined || reason.path.length < other.path.length) found.set(key, reason);
  }
  return [...found.values()];
};

/**
 * This function gives the readiness of each node. `nodes` has each node after its dependencies, as the nodes of a plan. `own`
 * gives the causes of a node itself. An edge `after` has no effect.
 */
export const readinessOf = (
  nodes: ReadonlyArray<{ readonly id: string; readonly edges: readonly ResolvedEdge[] }>,
  own: (id: string) => readonly OwnReason[],
): Map<string, NodeReadiness> => {
  const all = new Map<string, NodeReadiness>();
  for (const { id, edges } of nodes) {
    const from = (kind: "hard" | "soft", health: NodeHealth): NodeReason[] =>
      edges
        .filter(({ edge, ref }) => edge === kind && all.get(ref)!.health === health)
        .flatMap(({ ref }) => all.get(ref)!.because.map((reason) => ({ ...reason, path: [id, ...reason.path] })));
    const down = [...own(id).map(({ check, since }) => ({ node: id, check, since, path: [id] })), ...from("hard", "down")];
    const degraded = [...from("hard", "degraded"), ...from("soft", "down")];
    if (down.length > 0) all.set(id, { health: "down", because: shortest(down) });
    else all.set(id, { health: degraded.length > 0 ? "degraded" : "ready", because: shortest(degraded) });
  }
  return all;
};
