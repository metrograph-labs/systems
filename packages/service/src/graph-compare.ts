// The comparison of two nodes of a graph. The live graph and the runner of a service graph use this one rule.

import { canonicalJson } from "@mark1russell7/rigor-generators";
import { edgesOf, type ServiceNode } from "./graph.ts";

/** This function gives the text of a node for a comparison. The sequence of its fields and the short form of an edge have no effect. */
export const comparableNode = (node: ServiceNode): string => {
  const { dependencies: _dependencies, ...config } = node;
  const edges = edgesOf(node);
  // the slots of a map have no sequence
  return canonicalJson({ config, edges: edges.some(({ slot }) => slot !== null) ? edges.sort((a, b) => (a.slot! < b.slot! ? -1 : 1)) : edges });
};
