// The live change of a graph that runs (SYS-183). The property is on random sequences of graphs: after each change the graph
// that runs is the new graph, each node holds the values of today, and no node outside the difference started again.

import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { graphRunnerTelemetry } from "../otel.ts";
import { crash, type Edge, nodesOf, pass, rig, type Rig, type Row, rule } from "./parts-fixture.ts";
import { GraphError } from "./runner.ts";

const IDS = ["a", "b", "c", "d", "e", "f", "g"];
const draw = fc.record({
  here: fc.boolean(),
  size: fc.nat(1),
  edges: fc.array(fc.constantFrom<Edge | null>(null, null, "hard", "hard", "soft", "after"), { minLength: 7, maxLength: 7 }),
});

/** Random sequences of graphs. A node depends only on the nodes before it in one random order. Two graphs of a sequence share nodes. */
const sequences = fc
  .record({
    ids: fc.shuffledSubarray(IDS, { minLength: 7 }),
    first: fc.array(draw, { minLength: 7, maxLength: 7 }),
    next: fc.array(fc.array(fc.tuple(fc.nat(6), draw), { maxLength: 3 }), { minLength: 1, maxLength: 4 }),
  })
  .map(({ ids, first, next }) => {
    const draws = [...first];
    const graph = (): Row[] => {
      const all = ids.flatMap((id, at): Row[] => {
        const { here, size, edges } = draws[at]!;
        const deps = ids.slice(0, at).flatMap((ref, place) => (edges[place] === null || !draws[place]!.here ? [] : [[ref, edges[place]!] as const]));
        return here ? [{ id, size, deps }] : [];
      });
      // a graph has one node or more
      return all.length === 0 ? [{ id: "z", size: 0, deps: [] }] : all;
    };
    return [
      graph(),
      ...next.map((again) => {
        for (const [at, drawn] of again) draws[at] = drawn;
        return graph();
      }),
    ];
  });

/** The oracle, apart from the code: a node keeps its work when it is equal, and each node that it needs is equal too. */
const keeps = (from: readonly Row[], to: readonly Row[]): string[] => {
  const equal = (id: string): boolean => {
    const [old, now] = [from, to].map((graph) => graph.find((row) => row.id === id));
    return old !== undefined && now !== undefined && JSON.stringify(old) === JSON.stringify(now) && now.deps.every(([ref, edge]) => edge !== "hard" || equal(ref));
  };
  return to.map(({ id }) => id).filter(equal);
};

const change = ({ run }: Rig, graph: readonly Row[]) => run.change({ nodes: nodesOf(graph) });

/** This function examines that each node that operates holds the values of today. */
const holdsToday = ({ part }: Rig, graph: readonly Row[]): void => {
  for (const { id, deps, size } of graph) {
    expect(part(id)).toMatchObject({ id, size });
    expect([...part(id).nodes].sort()).toEqual(graph.map((row) => row.id).sort());
    for (const [at, [ref, edge]] of deps.entries()) {
      if (edge === "hard") expect(part(id).deps[`d${at}`]).toBe(part(ref));
      if (edge === "soft") expect((part(id).deps[`d${at}`] as { value: unknown }).value).toBe(part(ref));
    }
  }
};

describe("a live change of a graph that runs (SYS-183)", () => {
  it("gives the new graph, and touches no node outside the difference, for random sequences of graphs", async () => {
    const seen = { kept: 0, dependents: 0, soft: 0 };
    await fc.assert(
      fc.asyncProperty(sequences, async ([first, ...next]) => {
        const all = rig(first!);
        const { run, clock, log } = all;
        await run.started;
        let from = first!;
        for (const to of next) {
          const before = new Map(from.map(({ id }) => [id, run.value(id)]));
          log.length = 0;
          const { outcome, difference, down } = await change(all, to);
          expect([outcome, down]).toEqual(["done", []]);

          // the graph that runs is the new graph
          expect(run.graph).toMatchObject({ name: "random", nodes: nodesOf(to) });
          expect(run.plan.nodes.map(({ id }) => id).sort()).toEqual(to.map(({ id }) => id).sort());
          expect(all.phases()).toEqual(Object.fromEntries(to.map(({ id }) => [id, "running"])));
          holdsToday(all, to);
          for (const { id } of from) if (!to.some((row) => row.id === id)) expect([run.health(id), run.value(id)]).toEqual([null, null]);

          // each node outside the difference has the same value, and it did no step
          const kept = keeps(from, to);
          expect([...difference.kept].sort()).toEqual([...kept].sort());
          for (const id of kept) expect(run.value(id)).toBe(before.get(id));
          const steps = (graph: readonly Row[], names: readonly string[]) => graph.filter(({ id }) => !kept.includes(id)).flatMap(({ id }) => names.map((name) => `${name} ${id}`));
          expect([...log].sort()).toEqual([...steps(from, ["close", "drain", "stop"]), ...steps(to, ["create", "start", "open"])].sort());

          // a node stops after the nodes that use it, and it starts before them
          const at = (step: string, id: string) => log.indexOf(`${step} ${id}`);
          for (const [graph, names, sign] of [[from, ["close", "drain", "stop"], 1], [to, ["create", "start", "open"], -1]] as const)
            for (const { id, deps } of graph)
              for (const [ref] of deps) if (!kept.includes(id) && !kept.includes(ref)) for (const name of names) expect(Math.sign(at(name, ref) - at(name, id))).toBe(sign);
          expect(Math.max(...from.map(({ id }) => at("stop", id)))).toBeLessThan(Math.min(...to.map(({ id }) => at("create", id)).filter((place) => place >= 0), Infinity));

          seen.kept += kept.length;
          seen.dependents += difference.dependents.length;
          seen.soft += to.filter(({ id, deps }) => kept.includes(id) && deps.some(([ref, edge]) => edge === "soft" && !kept.includes(ref))).length;
          from = to;
        }
        void run.stop();
        await pass(clock, 100);
        expect(await run.done).toBe(0);
      }),
      { seed: seedOf("graph-runner-change"), numRuns: 200 },
    );
    // the draws reach each kind of node
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(20);
  });

  it("refuses a graph with a problem before it stops a node", async () => {
    const all = rig([{ id: "a", deps: [] }, { id: "b", deps: [["a", "hard"]] }]);
    await all.run.started;
    all.log.length = 0;
    const graph = all.run.graph;
    const error = await change(all, [{ id: "a", deps: [["c", "hard"]] }]).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(GraphError);
    expect((error as GraphError).problems).toMatchObject([{ node: "a" }]);
    expect((error as GraphError).message).toMatch(/^the graph random cannot change: \/nodes\/0/);
    expect([all.log, all.run.graph, all.phases()]).toEqual([[], graph, { a: "running", b: "running" }]);
    expect(all.records.at(-1)).toMatchObject({ kind: "change", graph: "random", outcome: "refused", difference: null, problems: [expect.stringContaining("/nodes/0")] });
    expect((await change(all, [{ id: "a", deps: [] }])).difference).toEqual({ left: ["b"], came: [], changed: [], dependents: [], kept: ["a"] });
  });

  it("keeps the other nodes when a new node does not start, and the restart rule starts it later", async () => {
    const all = rig([{ id: "a", deps: [] }], { refuse: (id, step, life) => id === "new" && step === "start" && life === 1 });
    const { run, clock, part, records } = all;
    await run.started;
    const a = part("a");
    const to: Row[] = [{ id: "a", deps: [] }, { id: "new", deps: [["a", "hard"]], run: rule("one") }, { id: "user", deps: [["new", "hard"]] }];
    expect(await change(all, to)).toMatchObject({ outcome: "partial", down: ["new", "user"], difference: { came: ["new", "user"], kept: ["a"] } });
    expect(records.filter(({ kind }) => kind === "change")).toMatchObject([{ outcome: "partial", down: ["new", "user"] }]);
    expect(all.phases()).toEqual({ a: "running", new: "backoff", user: "waiting" });
    await pass(clock, 1200);
    expect(all.phases()).toEqual({ a: "running", new: "running", user: "running" });
    expect(part("a")).toBe(a);
    holdsToday(all, to);
  });

  it("goes back to the graph of before, and drops the restart of a node that left", async () => {
    const all = rig([{ id: "a", deps: [] }], { refuse: (id, step) => id === "new" && step === "open" });
    const { run, clock, log, part } = all;
    await run.started;
    const [a, before] = [part("a"), run.graph];
    expect((await change(all, [{ id: "a", deps: [] }, { id: "new", deps: [], run: rule("one") }])).outcome).toBe("partial");
    expect((await run.change(before)).outcome).toBe("done");
    log.length = 0;
    await pass(clock, 5000);
    expect([log, all.phases(), part("a")]).toEqual([[], { a: "running" }, a]);
  });

  it("gives a changed node a new count of failures, and stops the process past the limit of the new rule", async () => {
    const all = rig([{ id: "a", deps: [], run: rule("one", 1) }]);
    const { run, clock } = all;
    await run.started;
    for (const size of [1, 2]) {
      crash(run, "a");
      await pass(clock, 1200);
      expect((await change(all, [{ id: "a", deps: [], run: rule("one", 1), size }])).outcome).toBe("done");
    }
    expect(run.health("a")).toMatchObject({ phase: "running", restarts: 4 });
    crash(run, "a");
    await pass(clock, 1200);
    crash(run, "a");
    await pass(clock, 100);
    expect(await run.done).toBe(1);
  });

  it("does not stop a node of the new graph for a failure of the node before it", async () => {
    const all = rig([{ id: "a", deps: [], run: rule("one") }]);
    const { run, clock, part } = all;
    await run.started;
    const old = part("a");
    const changes = change(all, [{ id: "a", deps: [], run: rule("one"), size: 1 }]);
    // the failure comes while the change waits for its turn, thus the stop of the old node is after the change
    old.fail(new Error("late"));
    expect((await changes).outcome).toBe("done");
    const now = part("a");
    await pass(clock, 2000);
    expect(part("a")).toBe(now);
    old.fail(new Error("later"));
    await pass(clock, 2000);
    expect(part("a")).toBe(now);
  });

  it("reads the graph of today after a failure that came before the change", async () => {
    const all = rig([{ id: "a", deps: [], run: rule("dependents") }]);
    const { run, clock, part } = all;
    await run.started;
    const to: Row[] = [{ id: "a", deps: [], run: rule("dependents") }, { id: "b", deps: [["a", "hard"]] }];
    const changes = change(all, to);
    crash(run, "a");
    await changes;
    await pass(clock, 1500);
    // the stop of the failed node also stops the dependent that came
    expect(part("b").life).toBe(2);
    holdsToday(all, to);
  });

  it("leaves a node down that an operator holds, also after a change of that node", async () => {
    const all = rig([{ id: "a", deps: [] }, { id: "b", deps: [["a", "hard"]] }, { id: "c", deps: [] }]);
    const { run } = all;
    await run.started;
    await run.drain("a");
    const to: Row[] = [{ id: "a", deps: [], size: 1 }, { id: "b", deps: [["a", "hard"]] }, { id: "c", deps: [], size: 1 }];
    expect(await change(all, to)).toMatchObject({ outcome: "partial", down: ["a", "b"] });
    expect(all.phases()).toEqual({ a: "held", b: "waiting", c: "running" });
    await run.restart("a");
    expect(all.phases()).toEqual({ a: "running", b: "running", c: "running" });
    holdsToday(all, to);
  });

  it("does the changes one after the other, and none after the stop", async () => {
    const all = rig([{ id: "a", deps: [] }]);
    const { run } = all;
    // a change before the end of the start waits for it
    const results = await Promise.all([change(all, [{ id: "a", deps: [] }, { id: "b", deps: [] }]), change(all, [{ id: "b", deps: [] }])]);
    expect(results.map(({ difference }) => difference)).toMatchObject([{ came: ["b"], kept: ["a"] }, { left: ["a"], kept: ["b"] }]);
    const late = change(all, [{ id: "c", deps: [] }]);
    const done = run.stop();
    await expect(late).rejects.toThrow("the graph random stops");
    await expect(change(all, [{ id: "c", deps: [] }])).rejects.toThrow("the graph random stops");
    expect(await done).toBe(0);
    expect(all.log.filter((line) => line.endsWith(" c"))).toEqual([]);
  });

  it("starts no node when the stop comes in the change", async () => {
    let stops = (): void => {};
    const all = rig([{ id: "a", deps: [] }, { id: "b", deps: [] }], { refuse: (id, step) => (id === "a" && step === "drain" && stops(), false) });
    await all.run.started;
    all.log.length = 0;
    stops = () => void all.run.stop();
    await expect(change(all, [{ id: "a", deps: [], size: 1 }, { id: "b", deps: [] }])).rejects.toThrow("the graph random stops");
    expect(await all.run.done).toBe(0);
    expect(all.log).toEqual(["close a", "drain a", "stop a", "close b", "drain b", "stop b"]);
  });

  it("brings new types and new handlers for the nodes that start, and the other nodes keep theirs", async () => {
    const all = rig([{ id: "a", deps: [] }]);
    const { run, type } = all;
    await run.started;
    const calls: string[] = [];
    const next = { ...type, type: "next", create: async ({ id, handle }: { id: string; handle: (event: unknown) => Promise<unknown> }) => void calls.push(`${id} ${String(await handle({ n: 7 }))}`) };
    const nodes = [...nodesOf([{ id: "a", deps: [] }]), { id: "n", type: "next" }] as never;
    await expect(run.change({ nodes })).rejects.toThrow("cannot change");
    const a = run.value("a");
    const { outcome } = await run.change({ nodes }, { types: [type, next as never], handlers: { n: (event: unknown) => (event as { n: number }).n } });
    expect([outcome, calls, run.value("a") === a]).toEqual(["done", ["n 7"], true]);
    // the next change still has the types and the handlers of the change before it
    expect((await run.change({ nodes: nodes })).difference.kept).toEqual(["a", "n"]);
  });

  it("gives a span to the change with its difference, and counts each outcome", async () => {
    const capture = captureTelemetry();
    try {
      const all = rig([{ id: "a", deps: [] }, { id: "b", deps: [["a", "hard"]] }, { id: "c", deps: [] }], {
        refuse: (id) => id === "bad",
        graphTelemetry: graphRunnerTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") }),
      });
      await all.run.started;
      await capture.reset();
      const good: Row[] = [{ id: "a", deps: [], size: 1 }, { id: "b", deps: [["a", "hard"]] }, { id: "d", deps: [] }];
      await change(all, good);
      await change(all, [...good, { id: "bad", deps: [], run: rule("one") }]);
      await change(all, [{ id: "a", deps: [["none", "hard"]] }]).catch(() => undefined);
      const spans = await capture.spans();
      const changes = spans.filter(({ name }) => name === "service.graph.change");
      expect(changes.map(({ attributes, status }) => [attributes, status.code])).toMatchObject([
        [{ "service.graph.name": "random", "service.graph.outcome": "done", "service.graph.left": ["c"], "service.graph.came": ["d"], "service.graph.changed": ["a"], "service.graph.dependents": ["b"], "service.graph.kept": 0, "service.graph.down": [] }, SpanStatusCode.UNSET],
        [{ "service.graph.outcome": "partial", "service.graph.came": ["bad"], "service.graph.kept": 3, "service.graph.down": ["bad"] }, SpanStatusCode.ERROR],
      ]);
      // each step of a change is a child of the change
      const steps = spans.filter(({ name }) => name.startsWith("service.node."));
      expect(new Set(steps.map((span) => span.parentSpanContext?.spanId))).toEqual(new Set(changes.map((span) => span.spanContext().spanId)));
      const { resourceMetrics } = await capture.metricReader.collect();
      const points = resourceMetrics.scopeMetrics.flatMap(({ metrics }) => metrics).find(({ descriptor }) => descriptor.name === "service.graph.changes")!.dataPoints;
      expect(points.map(({ attributes, value }) => [attributes["service.graph.outcome"], value])).toEqual([["done", 1], ["partial", 1], ["refused", 1]]);
    } finally {
      await capture.shutdown();
    }
  });
});
