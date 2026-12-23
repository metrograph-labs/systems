// The layers of a graph of needs, on random graphs. The layers are compared with the definition: the longest path of needs
// below an id. Each cycle is examined edge by edge.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { layering } from "./layers.ts";

type Needs = ReadonlyMap<string, readonly string[]>;

/** Random graphs of up to 12 ids, with unknown needs, needs of the id itself and double needs. */
const graphs: fc.Arbitrary<Needs> = fc.integer({ min: 0, max: 12 }).chain((size) =>
  fc
    .array(fc.array(fc.integer({ min: 0, max: Math.max(0, size) }), { maxLength: 3 }), { minLength: size, maxLength: size })
    // the number `size` names no id: it is an unknown need
    .map((rows) => new Map(rows.map((row, index) => [`n${index}`, row.map((need) => `n${need}`)]))),
);

/** The length of the longest path of needs below an id, or null for an id that has no layer. It is the definition, with no reuse. */
const depth = (needs: Needs, id: string, path: readonly string[] = []): number | null => {
  const wants = needs.get(id);
  if (wants === undefined || path.includes(id)) return null;
  let deepest = 0;
  for (const need of wants) {
    const below = depth(needs, need, [...path, id]);
    if (below === null) return null;
    deepest = Math.max(deepest, below + 1);
  }
  return deepest;
};

describe("the layers of a graph of needs", () => {
  it("puts each id in the layer of its longest path of needs, in the sequence of the graph", () => {
    fc.assert(
      fc.property(graphs, (needs) => {
        const { layers, blocked } = layering(needs);
        const expected: string[][] = [];
        const none: string[] = [];
        for (const id of needs.keys()) {
          const at = depth(needs, id);
          if (at === null) none.push(id);
          else (expected[at] ??= []).push(id);
        }
        expect(layers).toEqual(expected);
        expect(blocked).toEqual(none);
      }),
      { numRuns: 500 },
    );
  });

  it("gives each cycle as a path of real needs, one for each group of ids that need each other", () => {
    fc.assert(
      fc.property(graphs, (needs) => {
        const { cycles } = layering(needs);
        const reaches = (from: string, to: string): boolean => {
          const seen = new Set<string>(needs.get(from) ?? []);
          for (const id of seen) for (const need of needs.get(id) ?? []) seen.add(need);
          return seen.has(to);
        };
        const inCycle = [...needs.keys()].filter((id) => reaches(id, id));
        for (const cycle of cycles) {
          expect(new Set(cycle).size).toBe(cycle.length);
          cycle.forEach((id, index) => expect(needs.get(id)).toContain(cycle[(index + 1) % cycle.length]));
        }
        for (const id of inCycle) expect(cycles.filter(([first]) => first === id || (reaches(id, first!) && reaches(first!, id)))).toHaveLength(1);
        expect(cycles.length === 0).toBe(inCycle.length === 0);
      }),
      { numRuns: 500 },
    );
  });

  it("goes through a long chain with no recursion fault", () => {
    const chain = new Map(Array.from({ length: 20_000 }, (_, index) => [`n${index}`, index === 0 ? [] : [`n${index - 1}`]]));
    expect(layering(chain).layers).toHaveLength(20_000);
  });
});
