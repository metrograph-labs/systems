import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import { graphRunnerTelemetry } from "../otel.ts";
import { fakeClock, fakeProcess, seeded, testLogger } from "../testing.ts";
import type { GraphRecord, GraphTelemetry } from "./records.ts";
import type { RunnableGraph } from "./runner.ts";
import { runGraph } from "./runner.ts";
import type { NodeHealth } from "./types.ts";
import { defineType, slot } from "./types.ts";

const s = (value: number) => ({ value, unit: "s" }) as const;
type Edge = "hard" | "soft" | "after";
interface Row {
  readonly id: string;
  readonly deps: ReadonlyArray<readonly [ref: string, edge: Edge]>;
}
const rows: fc.Arbitrary<Row[]> = fc
  .array(fc.array(fc.tuple(fc.nat(40), fc.constantFrom<Edge>("hard", "soft", "after")), { maxLength: 3 }), { minLength: 1, maxLength: 10 })
  .map((all) => all.map((deps, at) => ({ id: `n${at}`, deps: at === 0 ? [] : deps.map(([to, edge]) => [`n${to % at}`, edge] as const) })));

/** The nodes that a walk over the hard edges reaches from a node, with the node. */
const hardReach = (graph: readonly Row[], from: string): Set<string> => {
  const seen = new Set([from]);
  for (const id of seen) for (const [ref, edge] of graph.find((row) => row.id === id)!.deps) if (edge === "hard") seen.add(ref);
  return seen;
};
/** The rule in the words of paths. The runner computes it layer by layer, thus the two share no code. */
const ruled = (graph: readonly Row[], failed: ReadonlySet<string>, id: string): NodeHealth => {
  const down = (node: string): boolean => [...hardReach(graph, node)].some((each) => failed.has(each));
  if (down(id)) return "down";
  return [...hardReach(graph, id)].some((each) => graph.find((row) => row.id === each)!.deps.some(([ref, edge]) => edge === "soft" && down(ref))) ? "degraded" : "ready";
};

const rig = (graph: readonly Row[], failed: Set<string>, telemetry?: GraphTelemetry) => {
  const clock = fakeClock();
  const records: GraphRecord[] = [];
  const type = defineType({
    type: "part",
    role: "source",
    config: { type: "object" },
    slots: { "*": slot<unknown>()({ edge: "hard" }) },
    create: ({ admit, onAdmission, id }) => {
      const seen: boolean[] = [admit().ok];
      onAdmission(({ ok }) => seen.push(ok));
      return { id, seen, admit };
    },
    checks: ({ id }) => [
      { name: "probe", gates: "readiness", poll: { interval: s(1), jitter: 0, timeout: s(0.5) }, failAfter: 2, run: () => (failed.has(id) ? "error" : "ok") },
      { name: "note", gates: null, poll: { interval: s(1), jitter: 0, timeout: s(0.5) }, run: () => "error" },
    ],
  });
  const nodes = graph.map(({ id, deps }) => ({ id, type: "part", dependencies: Object.fromEntries(deps.map(([ref, edge], at) => [`d${at}`, { ref, edge }])) }));
  const run = runGraph({ format: GRAPH_FORMAT, name: "random", nodes } as unknown as RunnableGraph, {
    types: [type],
    clock,
    random: seeded(1),
    process: fakeProcess(),
    logger: testLogger(),
    telemetry: false,
    graphTelemetry: telemetry,
    onRecord: (record) => records.push(record),
  });
  return { run, clock, records };
};

describe("the readiness of each node (SYS-178)", () => {
  it("equals the rule for random graphs and random sets of failed nodes, and the admission follows it", async () => {
    await fc.assert(
      fc.asyncProperty(rows, fc.array(fc.array(fc.nat(9), { maxLength: 4 }), { minLength: 1, maxLength: 4 }), async (graph, sets) => {
        const failed = new Set<string>();
        const { run, clock } = rig(graph, failed);
        await clock.advance(100);
        await run.started;
        for (const set of [...sets, []]) {
          failed.clear();
          for (const at of set) if (at < graph.length) failed.add(`n${at}`);
          await clock.advance(3000);
          for (const { id } of graph) {
            const report = run.health(id)!;
            expect([id, report.health]).toEqual([id, ruled(graph, failed, id)]);
            const { seen, admit } = run.value(id) as { seen: boolean[]; admit: () => { ok: boolean } };
            expect(admit().ok).toBe(report.ready);
            // each listener call is a change, and the last one is the state
            expect(seen.at(-1)).toBe(report.ready);
            expect(seen.every((ok, at) => at === 0 || ok !== seen[at - 1])).toBe(true);
            // each cause is a true cause, and its path is a path of the graph
            for (const { node, path } of report.because) {
              expect(failed.has(node)).toBe(true);
              expect([path[0], path.at(-1)]).toEqual([id, node]);
              for (const [index, from] of path.slice(0, -1).entries()) expect(graph.find((row) => row.id === from)!.deps.some(([ref, edge]) => ref === path[index + 1] && edge !== "after")).toBe(true);
            }
            expect(report.because.length > 0).toBe(report.health !== "ready");
          }
        }
        void run.stop();
        await clock.advance(1000);
        expect(await run.done).toBe(0);
      }),
      { numRuns: 60 },
    );
  });

  it("is down until the first answer of a readiness check, and each check has its report", async () => {
    const { run, clock, records } = rig([{ id: "n0", deps: [] }], new Set(["n0"]));
    await run.started;
    expect(run.health("n0")).toMatchObject({ health: "down", because: [{ check: "probe" }], checks: [{ name: "probe", state: "pending" }, { name: "note", gates: null, state: "pending" }] });
    await clock.advance(2500);
    expect(run.health("n0")!.checks).toMatchObject([
      { name: "probe", gates: "readiness", state: "failing", cause: "the check gave error" },
      { name: "note", gates: null, state: "failing" },
    ]);
    expect(records.filter(({ kind }) => kind === "check").map((record) => record.kind === "check" && `${record.check} ${record.state}`)).toEqual(["probe failing", "note passing", "note failing"]);
  });

  it("gives the state of each check and the readiness of each node as gauges", async () => {
    const capture = captureTelemetry();
    try {
      const telemetry = graphRunnerTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
      const failed = new Set<string>();
      const { run, clock } = rig([{ id: "n0", deps: [] }, { id: "n1", deps: [["n0", "hard"]] }], failed, telemetry);
      await run.started;
      await clock.advance(1500);
      failed.add("n0");
      await clock.advance(3000);
      const { resourceMetrics } = await capture.metricReader.collect();
      const points = (name: string, check: string | undefined) =>
        resourceMetrics.scopeMetrics
          .flatMap(({ metrics }) => metrics)
          .find(({ descriptor }) => descriptor.name === name)!
          .dataPoints.filter(({ attributes }) => attributes["service.node.check.name"] === check)
          .map(({ attributes, value }) => [attributes["service.node.id"], value]);
      expect(points("service.node.check.passing", "probe")).toEqual([["n0", 0], ["n1", 1]]);
      expect(points("service.node.ready", undefined)).toEqual([["n0", 0], ["n1", 0]]);
    } finally {
      await capture.shutdown();
    }
  });

  it("polls no check after the stop starts to close the node", async () => {
    const { run, clock, records } = rig([{ id: "n0", deps: [] }], new Set());
    await clock.advance(1500);
    void run.stop();
    await clock.advance(10_000);
    await run.done;
    const stopped = records.findIndex((record) => record.kind === "phase" && record.to === "closing");
    expect(records.slice(stopped).filter(({ kind }) => kind === "check")).toEqual([]);
  });
});
