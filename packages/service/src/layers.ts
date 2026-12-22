// The layers of a graph of needs (SYS-181, SYS-174). One function gives the start sequence of the programs of a host
// group and of the nodes of a service graph. The levels come from collections `./dag` and the cycles from collections
// `./graph`. The two entries import nothing, thus a client in a browser can use this file.

import { buildLeveledDAG } from "@mark1russell7/collections/dag";
import { stronglyConnectedComponents } from "@mark1russell7/collections/graph";

/** A layering is the layers of a graph of needs, with the ids that have no layer. */
export interface Layering {
  /** Each id of a layer needs only ids of the layers before it. The ids of a layer keep the sequence of the graph. */
  readonly layers: string[][];
  /** Each cycle is a path of ids: each id needs the next id, and the last id needs the first id. */
  readonly cycles: string[][];
  /** These ids are in no layer: an id in a cycle, an id with an unknown need, and each id that needs such an id. */
  readonly blocked: string[];
}

/** This function gives the shortest cycle through the first id of a component, along the needs that stay in the component. */
const cyclePath = (component: readonly string[], needs: ReadonlyMap<string, readonly string[]>): string[] => {
  const inside = new Set(component);
  const first = component[0]!;
  const from = new Map<string, string>();
  const queue = [first];
  for (const id of queue) {
    for (const need of needs.get(id) ?? []) {
      if (need === first) {
        const path = [id];
        for (let at = from.get(id); at !== undefined; at = from.get(at)) path.push(at);
        return path.reverse();
      }
      if (!inside.has(need) || from.has(need)) continue;
      from.set(need, id);
      queue.push(need);
    }
  }
  return [];
};

/**
 * This function gives the layers of a graph of needs: for each id, the ids that come before it.
 * An id with an unknown need and an id in a cycle are in no layer. The function gives one path for each group of ids
 * that need each other.
 */
export const layering = (needs: ReadonlyMap<string, readonly string[]>): Layering => {
  const place = new Map([...needs.keys()].map((id, index) => [id, index]));
  const inSequence = (a: string, b: string): number => place.get(a)! - place.get(b)!;
  const cycles = stronglyConnectedComponents<string>(needs.keys(), (id) => (needs.get(id) ?? []).filter((need) => needs.has(need)))
    .filter((component) => component.length > 1 || (needs.get(component[0]!) ?? []).includes(component[0]!))
    .map((component) => cyclePath([...component].sort(inSequence), needs))
    .sort((a, b) => inSequence(a[0]!, b[0]!));

  const dependents = new Map<string, string[]>();
  const blocked = new Set(cycles.flat());
  for (const [id, wants] of needs) {
    for (const need of wants) {
      if (!needs.has(need)) blocked.add(id);
      else if (dependents.get(need)?.push(id) === undefined) dependents.set(need, [id]);
    }
  }
  // a set gives each id that joins it in the loop, thus the block goes to each dependent
  for (const id of blocked) for (const dependent of dependents.get(id) ?? []) blocked.add(dependent);

  const nodes = new Map([...needs].filter(([id]) => !blocked.has(id)).map(([id, wants]) => [id, { id, dependencies: [...wants] }]));
  return {
    layers: buildLeveledDAG(nodes).levels.map((level) => level.map(({ id }) => id).sort(inSequence)),
    cycles,
    blocked: [...blocked].sort(inSequence),
  };
};
