import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import { checkGraph, NODE_RESTART, planGraph } from "./plan.ts";
import { defineType, ROLE_CAPS, slot, typeRegistry } from "./types.ts";

const config = { type: "object", additionalProperties: false } as const;
const types = typeRegistry([
  defineType({ type: "part", role: "resource", config, slots: { "*": slot<unknown>()({ edge: "hard" }) }, create: () => null }),
  defineType({ type: "route", role: "source", config, slots: { "*": slot<unknown>()({ edge: "hard" }) }, caps: { drain: { value: 2, unit: "s" } }, create: () => null }),
]);
const node = (id: string, needs: Record<string, unknown> = {}, more: object = {}): object => ({ id, type: "part", dependencies: needs, ...more });
const graph = (...nodes: readonly object[]): unknown => ({ format: GRAPH_FORMAT, name: "shop", nodes });

const EDGE = fc.constantFrom("hard", "soft", "after");
/** Each edge goes from a node to a node with a lower index, thus the graph has no cycle. The sequence of the records is random. */
const acyclic = fc
  .array(fc.array(fc.tuple(fc.nat(40), EDGE), { maxLength: 4 }), { minLength: 1, maxLength: 24 })
  .chain((rows) => {
    const nodes = rows.map((row, at) =>
      node(`n${at}`, Object.fromEntries(at === 0 ? [] : row.map(([to, edge], index) => [`d${index}`, { ref: `n${to % at}`, edge }]))),
    );
    return fc.shuffledSubarray(nodes, { minLength: nodes.length, maxLength: nodes.length });
  });
const anyGraph = fc
  .array(fc.array(fc.tuple(fc.nat(40), EDGE), { maxLength: 3 }), { minLength: 1, maxLength: 16 })
  .map((rows) => rows.map((row, at) => node(`n${at}`, Object.fromEntries(row.map(([to, edge], index) => [`d${index}`, { ref: `n${to % rows.length}`, edge }])))));

type Raw = { id: string; dependencies: Record<string, { ref: string }> };
const refs = (nodes: readonly object[]): Map<string, string[]> => new Map((nodes as Raw[]).map((each) => [each.id, Object.values(each.dependencies).map(({ ref }) => ref)]));
/** The oracle of a cycle: a node that reaches itself, by a plain walk. */
const reachesItself = (from: string, needs: Map<string, string[]>): boolean => {
  const seen = new Set<string>();
  const walk = [...needs.get(from)!];
  for (let at = walk.pop(); at !== undefined; at = walk.pop()) {
    if (at === from) return true;
    if (!seen.has(at)) walk.push(...needs.get(at)!);
    seen.add(at);
  }
  return false;
};

describe("the check and the plan of a graph (SYS-174)", () => {
  it("puts each edge of a random graph from a lower layer to a higher layer, and each node in one layer", () => {
    fc.assert(
      fc.property(acyclic, (nodes) => {
        const result = planGraph(graph(...nodes), { types });
        if (!result.ok) throw new Error(JSON.stringify(result.problems));
        const { layers, nodes: planned } = result.plan;
        const layer = new Map(layers.flatMap((ids, index) => ids.map((id) => [id, index] as const)));
        expect([...layer.keys()].sort()).toEqual((nodes as Raw[]).map(({ id }) => id).sort());
        expect(layers.flat()).toHaveLength(nodes.length);
        for (const [id, needs] of refs(nodes)) {
          for (const need of needs) expect(layer.get(need)!).toBeLessThan(layer.get(id)!);
          // the layer is the earliest one: a node waits for no node that it does not need
          expect(layer.get(id)).toBe(needs.length === 0 ? 0 : 1 + Math.max(...needs.map((need) => layer.get(need)!)));
        }
        expect(planned.map(({ id }) => id)).toEqual(layers.flat());
        expect(planned.every((each) => each.layer === layer.get(each.id))).toBe(true);
      }),
    );
  });

  it("refuses each cycle of a random graph with its members, and gives a plan only for a graph with none", () => {
    fc.assert(
      fc.property(anyGraph, (nodes) => {
        const needs = refs(nodes);
        const inCycle = [...needs.keys()].filter((id) => reachesItself(id, needs));
        const result = planGraph(graph(...nodes), { types });
        expect(result.ok).toBe(inCycle.length === 0);
        if (result.ok) return;
        const cycles = result.problems.filter(({ code }) => code === "cycle").map(({ cycle }) => cycle!);
        expect(cycles.length).toBeGreaterThan(0);
        for (const cycle of cycles) {
          expect(new Set(cycle).size).toBe(cycle.length);
          cycle.forEach((id, index) => expect(needs.get(id)).toContain(cycle[(index + 1) % cycle.length]));
        }
        // each node of a cycle is in one group with a reported cycle: it reaches a member, and the member reaches it
        const reach = (from: string, to: string): boolean => from === to || reachesItself(from, new Map([...needs].map(([id, each]) => [id, id === to ? [...each, from] : each])));
        for (const id of inCycle) expect(cycles.some((cycle) => reach(id, cycle[0]!) && reach(cycle[0]!, id))).toBe(true);
      }),
    );
  });

  it("gives the path of a cycle in the problem, and the pointer of its first node", () => {
    const problems = checkGraph(graph(node("free"), node("a", { x: "b" }), node("b", { x: "c" }), node("c", { x: { ref: "a", edge: "after" } })), { types });
    expect(problems).toEqual([{ code: "cycle", path: "/nodes/1/dependencies", node: "a", problem: "the nodes need each other: a -> b -> c -> a", cycle: ["a", "b", "c"] }]);
    expect(checkGraph(graph(node("a", { x: "a" })), { types }).map(({ problem }) => problem)).toEqual(["the nodes need each other: a -> a"]);
  });

  it("gives an unknown id and a cycle in one check, and does not throw for a value that is no graph", () => {
    expect(checkGraph(graph(node("a", { x: "b", y: "gone" }), node("b", { x: "a" })), { types }).map(({ code }) => code)).toEqual(["unknown-node", "cycle"]);
    for (const value of [null, 3, "x", [], {}, { nodes: 3 }, { format: GRAPH_FORMAT, name: "x", nodes: [null, 3] }]) expect(planGraph(value, { types }).ok).toBe(false);
  });

  it("is data: each node with its caps and its restart rule, and the most time of the start and of the stop", () => {
    const result = planGraph(
      graph(
        node("db", {}, { run: { caps: { start: { value: 60, unit: "s" } }, restart: { rule: "one" } } }),
        node("cache"),
        { id: "orders", type: "route", dependencies: { db: "db", cache: { ref: "cache", edge: "soft" } } },
      ),
      { types },
    );
    if (!result.ok) throw new Error("no plan");
    const { plan } = result;
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(plan.layers).toEqual([["db", "cache"], ["orders"]]);
    expect(plan.nodes[0]).toMatchObject({ caps: { ...ROLE_CAPS.resource, start: { value: 60, unit: "s" } }, restart: { ...NODE_RESTART, rule: "one" } });
    // the type changes the cap of its role, and the node changes the cap of its type
    expect(plan.nodes[2]).toMatchObject({ layer: 1, role: "source", caps: { drain: { value: 2, unit: "s" } }, restart: NODE_RESTART });
    // the nodes of a layer go at one time: the longest cap of the layer counts, and not the sum
    expect(plan.budget).toEqual({ start: { value: 1000 + 60_000 + 5000 + 1000 + 5000 + 5000, unit: "ms" }, stop: { value: 1000 + 5000 + 5000 + 1000 + 2000 + 5000, unit: "ms" } });
  });
});
