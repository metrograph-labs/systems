import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import { graphRunnerTelemetry } from "../otel.ts";
import type { FakeClock } from "../testing.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import type { RestartRule } from "./check.ts";
import type { GraphRecord } from "./records.ts";
import type { GraphRun, RunGraphOptions, RunnableGraph } from "./runner.ts";
import { runGraph } from "./runner.ts";
import type { NodeStep } from "./types.ts";
import { defineType, slot } from "./types.ts";

type Edge = "hard" | "soft" | "after";
interface Row {
  readonly id: string;
  readonly deps: ReadonlyArray<readonly [ref: string, edge: Edge]>;
  readonly run?: object;
}
const rows: fc.Arbitrary<Row[]> = fc
  .array(fc.array(fc.tuple(fc.nat(40), fc.constantFrom<Edge>("hard", "hard", "soft", "after")), { maxLength: 3 }), { minLength: 1, maxLength: 10 })
  .map((all) => all.map((deps, at) => ({ id: `n${at}`, deps: at === 0 ? [] : deps.map(([to, edge]) => [`n${to % at}`, edge] as const) })));

const s = (value: number) => ({ value, unit: "s" }) as const;
/** A rule with a fixed delay of 1 s. */
const rule = (name: RestartRule, restarts = 5) => ({ restart: { rule: name, backoff: { base: 1000, factor: 1, jitter: { kind: "none" } }, limit: { restarts, within: s(60) } } });

interface Part {
  readonly id: string;
  /** The number of the life of the node: a handle of an old life has an old number. */
  readonly life: number;
  readonly deps: Readonly<Record<string, unknown>>;
  fail(error: unknown): void;
}

const rig = (graph: readonly Row[], options: Partial<RunGraphOptions> & { refuse?: (id: string, step: NodeStep, life: number) => boolean } = {}) => {
  const clock = fakeClock();
  const port = fakeProcess();
  const log: string[] = [];
  const records: GraphRecord[] = [];
  const lives = new Map<string, number>();
  const { refuse, ...more } = options;
  const step = (name: NodeStep) => ({ id }: { readonly id: string }): void => {
    log.push(`${name} ${id}`);
    if (refuse?.(id, name, lives.get(id) ?? 1) === true) throw new Error(`${id} refused`);
  };
  const type = defineType({
    type: "part",
    role: "resource",
    config: { type: "object" },
    slots: { "*": slot<unknown>()({ edge: "hard" }) },
    create: (context): Part => {
      lives.set(context.id, (lives.get(context.id) ?? 0) + 1);
      step("create")(context);
      return { id: context.id, life: lives.get(context.id)!, deps: context.deps as Part["deps"], fail: context.fail };
    },
    start: step("start"),
    open: step("open"),
    close: step("close"),
    drain: step("drain"),
    stop: step("stop"),
  });
  const nodes = graph.map(({ id, deps, run }) => ({ id, type: "part", dependencies: Object.fromEntries(deps.map(([ref, edge], at) => [`d${at}`, { ref, edge }])), ...(run === undefined ? {} : { run }) }));
  const run = runGraph({ format: GRAPH_FORMAT, name: "random", nodes } as unknown as RunnableGraph, {
    types: [type],
    clock,
    random: () => 0,
    process: port,
    logger: testLogger(),
    telemetry: false,
    onRecord: (record) => records.push(record),
    ...more,
  });
  return { run, clock, port, log, records, part: (id: string) => run.value(id) as Part, phases: () => Object.fromEntries(graph.map(({ id }) => [id, run.health(id)!.phase])) };
};
const pass = async (clock: FakeClock, time: number): Promise<void> => {
  for (let at = 0; at < time; at += 100) await clock.advance(100);
};
const crash = (run: GraphRun, id: string): void => (run.value(id) as Part).fail(new Error(`${id} broke`));

/** The nodes that need a node, by a walk over the hard edges in the words of the graph. */
const dependentsOf = (graph: readonly Row[], id: string): Set<string> => {
  const found = new Set([id]);
  for (const each of found) for (const row of graph) if (row.deps.some(([ref, edge]) => ref === each && edge === "hard")) found.add(row.id);
  return found;
};

describe("the restart of a subgraph (SYS-179)", () => {
  it("touches only the failed node and its dependents, in the sequence of the layers, for random graphs", async () => {
    await fc.assert(
      fc.asyncProperty(rows, fc.nat(9), fc.constantFrom<RestartRule>("one", "dependents", "all"), async (plain, at, name) => {
        const graph = plain.map((row) => ({ ...row, run: rule(name) }));
        const failed = graph[at % graph.length]!.id;
        const { run, clock, log, records } = rig(graph);
        await run.started;
        const up = log.splice(0);
        crash(run, failed);
        await pass(clock, 900);
        const touched = name === "one" ? new Set([failed]) : name === "all" ? new Set(graph.map(({ id }) => id)) : dependentsOf(graph, failed);
        // each other node still operates in the backoff
        for (const { id } of graph) expect([id, run.health(id)!.phase]).toEqual([id, !touched.has(id) ? "running" : id === failed ? "backoff" : "waiting"]);
        await pass(clock, 300);
        const of = (lines: readonly string[], steps: readonly string[]): string[] => lines.filter((line) => steps.includes(line.split(" ")[0]!) && touched.has(line.split(" ")[1]!));
        // the restart does the start of the graph again for the nodes that it touches, and for no other node
        expect(of(log, ["create", "start", "open"])).toEqual(of(up, ["create", "start", "open"]));
        expect(log.filter((line) => !touched.has(line.split(" ")[1]!))).toEqual([]);
        for (const { id, deps } of graph)
          for (const [ref] of deps) {
            if (!touched.has(id) || !touched.has(ref)) continue;
            for (const step of ["create", "start", "open"]) expect(log.indexOf(`${step} ${ref}`)).toBeLessThan(log.indexOf(`${step} ${id}`));
            for (const step of ["close", "drain", "stop"]) expect(log.indexOf(`${step} ${id}`)).toBeLessThan(log.indexOf(`${step} ${ref}`));
          }
        expect(Math.max(...["close", "drain", "stop"].flatMap((step) => [...touched].map((id) => log.indexOf(`${step} ${id}`))))).toBeLessThan(log.indexOf(`create ${failed}`));
        expect(records.filter(({ kind }) => kind === "restart")).toMatchObject([{ node: failed, rule: name, attempt: 1, delay: 1000 }]);
        for (const { id } of graph) expect([id, run.health(id)]).toMatchObject([id, { phase: "running", health: "ready", restarts: touched.has(id) ? 1 : 0 }]);
        void run.stop();
        await pass(clock, 100);
        expect(await run.done).toBe(0);
      }),
      { numRuns: 60 },
    );
  });

  it("gives each dependent the new value: also a node that the restart did not touch", async () => {
    const { run, clock, part } = rig([{ id: "db", deps: [] }, { id: "hard", deps: [["db", "hard"]] }, { id: "soft", deps: [["db", "soft"]] }]);
    await run.started;
    const [db, hard, soft] = ["db", "hard", "soft"].map(part) as [Part, Part, Part];
    expect(hard.deps["d0"]).toBe(db);
    expect(soft.deps["d0"]).toEqual({ state: "ready", value: db });
    crash(run, "db");
    await pass(clock, 500);
    expect(soft.deps["d0"]).toEqual({ state: "down", value: null });
    expect(run.health("soft")).toMatchObject({ health: "degraded", because: [{ node: "db", check: "backoff" }] });
    await pass(clock, 1000);
    expect(part("db").life).toBe(2);
    expect(part("hard").life).toBe(2);
    expect(part("hard").deps["d0"]).toBe(part("db"));
    // the same handle reads the new value
    expect(part("soft")).toBe(soft);
    expect(soft.deps["d0"]).toEqual({ state: "ready", value: part("db") });
  });

  it("waits longer after each failure, and stops the process with a record past the limit", async () => {
    const run2 = { restart: { limit: { restarts: 3, within: s(60) } } };
    const { run, clock, port, records } = rig([{ id: "a", deps: [], run: run2 }, { id: "b", deps: [["a", "hard"]] }]);
    await run.started;
    for (let at = 0; at < 3; at += 1) {
      crash(run, "a");
      await pass(clock, 5000);
      expect(run.health("a")!.phase).toBe("running");
    }
    expect(records.flatMap((record) => (record.kind === "restart" ? [record.delay] : []))).toEqual([1000, 2000, 4000]);
    crash(run, "a");
    await pass(clock, 100);
    expect(await run.done).toBe(1);
    expect(port.exits).toEqual([1]);
    expect(records.filter(({ kind }) => kind === "escalation")).toMatchObject([{ node: "a", to: "process", restarts: 3, within: 60_000, error: new Error("a broke") }]);
    expect(records.at(-1)).toMatchObject({ kind: "state", to: "stopped" });
  });

  it("forgets a failure that is older than the window", async () => {
    const { run, clock, records } = rig([{ id: "a", deps: [], run: rule("one", 1) }]);
    await run.started;
    for (let at = 0; at < 3; at += 1) {
      crash(run, "a");
      await pass(clock, 61_000);
    }
    expect(records.filter(({ kind }) => kind === "escalation")).toEqual([]);
    expect(run.health("a")).toMatchObject({ phase: "running", restarts: 3 });
  });

  it("counts a start that fails in a restart, and starts the dependents only after the node", async () => {
    const { run, clock, log } = rig([{ id: "a", deps: [], run: rule("dependents") }, { id: "b", deps: [["a", "hard"]] }], { refuse: (id, step, life) => id === "a" && step === "start" && (life === 2 || life === 3) });
    await run.started;
    log.length = 0;
    crash(run, "a");
    await pass(clock, 2500);
    expect(log.filter((line) => line.startsWith("start"))).toEqual(["start a", "start a"]);
    expect(run.health("b")).toMatchObject({ phase: "waiting", because: [{ node: "b", check: "waiting" }, { node: "a", check: "backoff", path: ["b", "a"] }] });
    await pass(clock, 1000);
    expect(log.filter((line) => line.startsWith("start"))).toEqual(["start a", "start a", "start a", "start b"]);
    expect(run.health("b")!.phase).toBe("running");
  });

  it("starts the graph without a node that is only a soft dependency, and starts that node later", async () => {
    const { run, clock } = rig([{ id: "cache", deps: [], run: rule("dependents") }, { id: "api", deps: [["cache", "soft"]] }], { refuse: (id, step, life) => id === "cache" && step === "start" && life === 1 });
    await run.started;
    expect(run.health("api")).toMatchObject({ phase: "running", health: "degraded" });
    expect(run.health("cache")!.phase).toBe("backoff");
    await pass(clock, 1100);
    expect(run.health("api")!.health).toBe("ready");
  });

  it("drains only the subgraph of a node, holds it down, and starts it again on request", async () => {
    const graph: Row[] = [{ id: "db", deps: [] }, { id: "orders", deps: [["db", "hard"]] }, { id: "home", deps: [["db", "soft"]] }, { id: "other", deps: [] }];
    const { run, clock, log, phases } = rig(graph);
    await run.started;
    log.length = 0;
    await run.drain("db");
    expect(log).toEqual(["close orders", "close db", "drain orders", "drain db", "stop orders", "stop db"]);
    await pass(clock, 120_000);
    expect(phases()).toEqual({ db: "held", orders: "waiting", home: "running", other: "running" });
    log.length = 0;
    await run.restart("db");
    expect(log).toEqual(["create db", "create orders", "start db", "start orders", "open db", "open orders"]);
    expect(phases()).toEqual({ db: "running", orders: "running", home: "running", other: "running" });
    // the restart of an operator does not count for the limit
    expect(run.health("db")!.restarts).toBe(1);
    await expect(run.drain("none")).rejects.toThrow('the node "none" is not in the graph random');
    await expect(run.restart("none")).rejects.toThrow('the node "none" is not in the graph random');
  });

  it("tells that a restart of an operator failed, and why", async () => {
    const { run } = rig([{ id: "a", deps: [] }, { id: "b", deps: [["a", "hard"]] }], { refuse: (id, step, life) => id === "a" && step === "start" && life === 2 });
    await run.started;
    await run.drain("a");
    await expect(run.restart("b")).rejects.toThrow("the node b did not start: b is waiting, a is held");
    await expect(run.restart("a")).rejects.toThrow("the node a did not start: a is backoff");
  });

  it("stops in a backoff and in a restart, and no node starts after the stop", async () => {
    for (const wait of [500, 1000]) {
      const { run, clock, log } = rig([{ id: "a", deps: [], run: rule("dependents") }, { id: "b", deps: [["a", "hard"]] }]);
      await run.started;
      crash(run, "a");
      await pass(clock, wait);
      log.length = 0;
      const done = run.stop();
      await pass(clock, 5000);
      expect(await done).toBe(0);
      expect(log.filter((line) => /^(create|start|open)/.test(line))).toEqual([]);
      await expect(run.restart("a")).rejects.toThrow("the graph random stops");
    }
  });

  it("gives a span to the drain and to the restart, and counts each failure", async () => {
    const capture = captureTelemetry();
    try {
      const { run, clock } = rig([{ id: "a", deps: [], run: rule("one", 1) }], { graphTelemetry: graphRunnerTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") }) });
      await run.started;
      crash(run, "a");
      await pass(clock, 2000);
      crash(run, "a");
      await pass(clock, 100);
      await run.done;
      const names = (await capture.spans()).map(({ name }) => name).filter((name) => name.startsWith("service.graph"));
      expect(names).toEqual(["service.graph.start", "service.graph.drain", "service.graph.restart", "service.graph.stop"]);
      const { resourceMetrics } = await capture.metricReader.collect();
      const points = resourceMetrics.scopeMetrics.flatMap(({ metrics }) => metrics).find(({ descriptor }) => descriptor.name === "service.node.failures")!.dataPoints;
      expect(points.map(({ attributes, value }) => [attributes["service.node.escalated"], value])).toEqual([[false, 1], [true, 1]]);
    } finally {
      await capture.shutdown();
    }
  });
});
