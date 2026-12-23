// The live change of a graph. The property is on random sequences of graphs: after each change the nodes that operate are
// the nodes of the new graph, each one holds the values of today, and no node outside the difference started again.

import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { seedOf } from "@mark1russell7/rigor-generators";
import { SpanStatusCode } from "@opentelemetry/api";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { edgesOf, graphOf, type ServiceNode } from "./graph.ts";
import { graphChange, type GraphChangeRecord, graphProblems, liveGraph, type NodeType } from "./graph-live.ts";
import { graphTelemetry } from "./otel.ts";
import type { ServiceDescription } from "./description.ts";
import { fakeClock, testLogger } from "./testing.ts";

const IDS = ["a", "b", "c", "d", "e", "f", "g"];

interface Draw {
  readonly here: boolean;
  readonly type: string;
  readonly size: number;
  readonly slots: boolean;
  readonly edges: ReadonlyArray<"hard" | "soft" | "after" | null>;
}

const draw: fc.Arbitrary<Draw> = fc.record({
  here: fc.boolean(),
  type: fc.constantFrom("store", "route"),
  size: fc.integer({ min: 0, max: 1 }),
  slots: fc.boolean(),
  edges: fc.array(fc.constantFrom(null, null, "hard", "soft", "after"), { minLength: 7, maxLength: 7 }),
});

/**
 * Random sequences of graphs. A node can depend only on the nodes before it in one random order, thus no graph has a
 * cycle. Each graph draws at most three nodes of the graph before it again, thus two graphs of a sequence share nodes.
 */
const sequences = (maxLength: number): fc.Arbitrary<ServiceNode[][]> =>
  fc
    .record({
      ids: fc.shuffledSubarray(IDS, { minLength: 7 }),
      first: fc.array(draw, { minLength: 7, maxLength: 7 }),
      next: fc.array(fc.record({ again: fc.array(fc.tuple(fc.nat(6), draw), { maxLength: 3 }), reverse: fc.boolean() }), { minLength: 1, maxLength }),
    })
    .map(({ ids, first, next }) => {
      const draws = [...first];
      const graph = (reverse: boolean): ServiceNode[] => {
        const nodes = ids.flatMap((id, at): ServiceNode[] => {
          const { here, type, size, slots, edges } = draws[at]!;
          if (!here) return [];
          const refs = ids.slice(0, at).flatMap((ref, place) => (edges[place] === null || !draws[place]!.here ? [] : [{ ref, edge: edges[place]! }]));
          return [{ id, type, size, ...(refs.length === 0 ? {} : { dependencies: slots ? Object.fromEntries(refs.map((ref) => [`on-${ref.ref}`, ref])) : refs }) }];
        });
        // the sequence of the list has no effect on the difference
        return reverse ? nodes.reverse() : nodes;
      };
      return [
        graph(false),
        ...next.map(({ again, reverse }) => {
          for (const [at, drawn] of again) draws[at] = drawn;
          return graph(reverse);
        }),
      ];
    });

interface Work {
  readonly id: string;
  readonly deps: Readonly<Record<string, unknown>>;
  live: boolean;
}

/** This function gives types whose nodes hold their dependencies. Each start and each stop examines the order at once. */
const rig = (fails: { ids: ReadonlySet<string> } = { ids: new Set() }) => {
  const works: Work[] = [];
  const log: string[] = [];
  const type: NodeType = {
    start: async ({ node, deps }) => {
      for (const [name, dep] of Object.entries(deps)) if (!(dep as Work).live) throw new Error(`${node.id} started on ${name}, which does not operate`);
      await Promise.resolve();
      if (fails.ids.has(node.id)) throw new Error("no");
      const work: Work = { id: node.id, deps, live: true };
      works.push(work);
      log.push(`+${node.id}`);
      return {
        value: work,
        stop: () => {
          const holder = works.find((other) => other.live && Object.values(other.deps).includes(work));
          if (holder !== undefined) throw new Error(`${node.id} stopped before ${holder.id}`);
          work.live = false;
          log.push(`-${node.id}`);
        },
      };
    },
  };
  return { types: { store: type, route: type }, works, log };
};

/** The oracle of the difference, apart from the code: a node keeps its work when it and each node that it holds are equal. */
const keeps = (from: readonly ServiceNode[], to: readonly ServiceNode[]): Set<string> => {
  const old = new Map(from.map((node) => [node.id, node]));
  const now = new Map(to.map((node) => [node.id, node]));
  const equal = (id: string): boolean => {
    const [a, b] = [old.get(id), now.get(id)];
    if (a === undefined || b === undefined || a.type !== b.type || a["size"] !== b["size"]) return false;
    const form = (node: ServiceNode) => JSON.stringify(Array.isArray(node.dependencies) ? edgesOf(node) : edgesOf(node).sort((x, y) => x.slot!.localeCompare(y.slot!)));
    return form(a) === form(b) && edgesOf(b).every(({ ref, edge }) => edge === "after" || equal(ref));
  };
  return new Set(to.map(({ id }) => id).filter(equal));
};

const runs = { seed: seedOf("graph-live"), numRuns: 300 };

describe("a live change of a graph", () => {
  it("gives the new graph, starts no node outside the difference again, and leaves no node with an old value", async () => {
    const seen = { kept: 0, again: 0 };
    await fc.assert(
      fc.asyncProperty(sequences(4), async (sequence) => {
        const { types, works } = rig();
        const live = liveGraph({ name: "g", types });
        let before: readonly ServiceNode[] = [];
        let round = 0;
        for (const nodes of sequence) {
          const held = new Map(before.map(({ id }) => [id, live.value(id)]));
          const record = await live.apply({ nodes });
          expect(record.outcome, JSON.stringify(record.steps)).toBe("done");
          const byId = (list: readonly ServiceNode[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
          expect(byId(live.nodes())).toEqual(byId(nodes));
          const kept = keeps(before, nodes);
          expect(new Set(record.change!.kept)).toEqual(kept);
          seen.kept += kept.size;
          if (round > 0) seen.again += record.change!.dependents.length;
          round += 1;
          for (const { id } of nodes) expect(live.value(id) === held.get(id), id).toBe(kept.has(id));
          for (const node of nodes) {
            const work = live.value(node.id) as Work;
            const edges = edgesOf(node).filter(({ edge }) => edge !== "after");
            expect(work.deps).toEqual(Object.fromEntries(edges.map(({ slot, ref }) => [slot ?? ref, live.value(ref)])));
          }
          expect(works.filter((work) => work.live).length).toBe(nodes.length);
          before = nodes;
        }
        await live.stop();
        expect(works.some((work) => work.live)).toBe(false);
      }),
      runs,
    );
    // the draws have nodes that keep their work and nodes that start again only for a dependency
    expect(seen.kept).toBeGreaterThan(300);
    expect(seen.again).toBeGreaterThan(50);
  });

  it("gets to the new graph after a start that failed, when the cause is gone", async () => {
    await fc.assert(
      fc.asyncProperty(sequences(1), fc.subarray(IDS), async ([first = [], second = []], broken) => {
        const fails = { ids: new Set<string>() };
        const { types, works } = rig(fails);
        const live = liveGraph({ name: "g", types });
        await live.apply({ nodes: first });
        fails.ids = new Set(broken);
        const record = await live.apply({ nodes: second });
        // the nodes that operate are a part of the new graph, and each other one is in the record with its reason
        const missing = second.filter(({ id }) => live.value(id) === undefined).map(({ id }) => id);
        expect(new Set(record.steps.filter(({ result }) => result !== "done").map(({ id }) => id))).toEqual(new Set(missing));
        expect(record.outcome).toBe(missing.length === 0 ? "done" : "partial");
        for (const node of second) for (const { ref, edge } of edgesOf(node)) if (edge === "hard" && missing.includes(ref)) expect(missing).toContain(node.id);
        fails.ids = new Set();
        expect((await live.apply({ nodes: second })).outcome).toBe("done");
        expect(works.filter((work) => work.live).length).toBe(second.length);
        for (const node of second)
          for (const { slot, ref, edge } of edgesOf(node)) if (edge !== "after") expect((live.value(node.id) as Work).deps[slot ?? ref]).toBe(live.value(ref));
      }),
      runs,
    );
  });

  it("stops the dependents first and starts the dependencies first, also over an after edge", async () => {
    const { types, log } = rig();
    const live = liveGraph({ name: "g", types });
    const nodes = (size: number): ServiceNode[] => [
      { id: "http", type: "route", dependencies: ["orders", { ref: "warm", edge: "after" }] },
      { id: "orders", type: "route", dependencies: { db: "db", cache: { ref: "cache", edge: "soft" } } },
      { id: "warm", type: "store" },
      { id: "cache", type: "store", size },
      { id: "db", type: "store" },
    ];
    await live.apply({ nodes: nodes(1) });
    expect(log.splice(0)).toEqual(["+warm", "+cache", "+db", "+orders", "+http"]);
    const record = await live.apply({ nodes: nodes(2) });
    expect(log.splice(0)).toEqual(["-http", "-orders", "-cache", "+cache", "+orders", "+http"]);
    expect(record.change).toEqual({ left: [], came: [], changed: ["cache"], dependents: ["http", "orders"], kept: ["warm", "db"], stop: [["http"], ["orders"], ["cache"]], start: [["cache"], ["orders"], ["http"]] });
    // the same graph with its other forms is no change
    const same = nodes(2).reverse().map((node) => (node.id === "http" ? { ...node, dependencies: [{ ref: "orders", edge: "hard" as const }, { ref: "warm", edge: "after" as const }] } : node));
    expect((await live.apply({ nodes: same })).steps).toEqual([]);
  });

  it("refuses a graph with a problem before it touches a node", async () => {
    const { types, log } = rig();
    const live = liveGraph({ name: "g", types: { ...types, sized: { start: types.store.start, problems: (node) => (typeof node["size"] === "number" ? [] : ["size is not a number"]) } } });
    await live.apply({ nodes: [{ id: "a", type: "store" }] });
    log.splice(0);
    const record = await live.apply({
      nodes: [
        { id: "x", type: "store", dependencies: ["z"] },
        { id: "y", type: "store", dependencies: ["x"] },
        { id: "z", type: "store", dependencies: ["y", "gone"] },
        { id: "me", type: "toString", dependencies: ["me"] },
        { id: "me", type: "sized", make: () => 1 },
      ],
    });
    expect(record).toMatchObject({ outcome: "refused", change: null, steps: [] });
    expect(record.problems).toEqual([
      "two nodes have the id me",
      expect.stringMatching(/^the config of me is not JSON: /),
      "z depends on gone, which is not a node",
      expect.stringMatching(/^a cycle of dependencies: (x -> z -> y -> x|y -> x -> z -> y|z -> y -> x -> z)$/),
      "me has the unknown type toString",
      "me: size is not a number",
    ]);
    expect(log).toEqual([]);
    expect(live.nodes().map(({ id }) => id)).toEqual(["a"]);
    expect(graphProblems([{ id: "me", type: "store", dependencies: ["me"] }])).toEqual(["a cycle of dependencies: me -> me"]);
  });

  it("ends a slow step at its own limit, stops a node that comes later, and does two changes in sequence", async () => {
    const clock = fakeClock();
    const log: string[] = [];
    const slow = (start: number, stop: number): NodeType => ({
      start: ({ node, signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => log.push(`abort ${node.id}`));
          clock.after(start, () => resolve({ value: node.id, stop: () => new Promise((end) => clock.after(stop, () => (log.push(`stopped ${node.id}`), end()))) }));
        }),
    });
    const live = liveGraph({ name: "g", clock, startLimit: 100, stopLimit: 50, types: { quick: slow(10, 10), never: slow(300, 10), stuck: slow(10, 500) } });
    const first = live.apply({ nodes: [{ id: "q", type: "quick" }, { id: "n", type: "never" }, { id: "s", type: "stuck" }] });
    const second = live.apply({ nodes: [{ id: "q", type: "quick" }] });
    await clock.advance(1000);
    expect((await first).steps).toEqual([
      { id: "q", type: "quick", step: "start", result: "done", from: 0, to: 10 },
      { id: "s", type: "stuck", step: "start", result: "done", from: 0, to: 10 },
      { id: "n", type: "never", step: "start", result: "timeout", from: 0, to: 100, why: "it took longer than 100 ms" },
    ]);
    expect((await second).steps).toEqual([{ id: "s", type: "stuck", step: "stop", result: "timeout", from: 0, to: 50, why: "it took longer than 50 ms" }]);
    expect(log).toEqual(["abort n", "stopped n", "stopped s"]);
    expect(live.nodes().map(({ id }) => id)).toEqual(["q"]);
  });

  it("takes the graph of a service that exists: a changed dependency starts its controllers and its checks again", () => {
    const of = (ms: number): readonly ServiceNode[] => {
      const dependency = (name: string, connect: number) => ({ name, system: null, knobs: { connect: { value: connect, unit: "ms" } }, operations: [] });
      const parts = {
        name: "shop",
        partial: false,
        transports: [{ kind: "server", name: "api", knobs: {} }],
        dependencies: [dependency("db", ms), dependency("mail", 5)],
        controllers: [
          { name: "orders", routes: ["/orders"], requires: ["db"] },
          { name: "letters", routes: ["/letters"], requires: ["mail"] },
        ],
        checks: [{ name: "db", dependency: "db", step: "ready", ownConnection: true, gates: [], poll: null }],
      };
      return graphOf(parts as unknown as ServiceDescription).nodes;
    };
    expect(graphProblems(of(1))).toEqual([]);
    expect(graphChange(of(1), of(2))).toEqual({
      left: [],
      came: [],
      changed: ["dependency/db"],
      dependents: ["controller/orders", "check/db"],
      kept: ["dependency/mail", "server/api", "controller/letters"],
      stop: [["controller/orders", "check/db"], ["dependency/db"]],
      start: [["dependency/db"], ["controller/orders", "check/db"]],
    });
  });
});

describe("the telemetry of a live graph", () => {
  it("gives each change as a count, a log entry and a span with one child for each step", async () => {
    const capture = captureTelemetry();
    const logger = testLogger();
    const clock = fakeClock();
    const records: GraphChangeRecord[] = [];
    const telemetry = graphTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test"), logger });
    const fails = { ids: new Set(["b"]) };
    const live = liveGraph({
      name: "g",
      clock,
      types: rig(fails).types,
      record: (record) => {
        records.push(record);
        telemetry.record(record);
      },
    });
    const nodes: ServiceNode[] = [{ id: "a", type: "store" }, { id: "b", type: "store" }, { id: "c", type: "route", dependencies: ["b"] }];
    await live.apply({ nodes });
    await live.apply({ nodes: [{ id: "a", type: "gone" }] });
    const { resourceMetrics } = await capture.metricReader.collect();
    const points = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).flatMap((metric) =>
      metric.dataPoints.filter((point) => typeof point.value === "number").map((point) => `${metric.descriptor.name} ${Object.values(point.attributes).join(" ")} = ${String(point.value)}`),
    );
    expect(points.sort()).toEqual([
      "service.graph.changes g partial = 1",
      "service.graph.changes g refused = 1",
      "service.graph.nodes g = 1",
      "service.graph.steps g start blocked route = 1",
      "service.graph.steps g start done store = 1",
      "service.graph.steps g start failed store = 1",
    ]);
    const spans = await capture.spans();
    const [partial, refused] = spans.filter((span) => span.name === "service.graph.change");
    const children = spans.filter((span) => span.name === "service.node.start");
    expect(children.map((span) => [span.attributes["service.node.id"], span.attributes["service.graph.result"], span.status.message])).toEqual([["a", "done", undefined], ["b", "failed", "no"], ["c", "blocked", "it needs b"]]);
    expect(children.every((span) => span.parentSpanContext?.spanId === partial!.spanContext().spanId)).toBe(true);
    expect(partial!.status).toEqual({ code: SpanStatusCode.ERROR, message: "b: no; c: it needs b" });
    expect(refused!.status).toEqual({ code: SpanStatusCode.ERROR, message: "a has the unknown type gone" });
    expect(logger.entries.map(({ level, message }) => `${level} ${message}`)).toEqual(["warn the change of the graph g is partial", "warn the change of the graph g is refused"]);
    expect(records).toHaveLength(2);
    await capture.shutdown();
  });
});
