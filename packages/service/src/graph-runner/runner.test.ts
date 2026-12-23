import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import { graphRunnerTelemetry } from "../otel.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import type { FakeClock } from "../testing.ts";
import type { GraphRecord } from "./records.ts";
import type { RunGraphOptions, RunnableGraph } from "./runner.ts";
import { GraphError, runGraph } from "./runner.ts";
import type { NodeStep, NodeType, StepContext } from "./types.ts";
import { defineType, NODE_STEPS, slot } from "./types.ts";

const captures: OwnSdkTelemetryCapture[] = [];
afterEach(async () => {
  for (const made of captures.splice(0)) await made.shutdown();
});

const ms = (value: number) => ({ value, unit: "ms" }) as const;
type Took = Partial<Record<NodeStep, number>>;
/** The script of the test: the time of each step of a node, the steps that throw, and the log of the starts and ends. */
interface Script {
  readonly took?: Readonly<Record<string, Took>>;
  readonly throws?: ReadonlyMap<string, NodeStep>;
}

const scripted = (clock: FakeClock, script: Script = {}): { readonly type: NodeType; readonly log: string[] } => {
  const log: string[] = [];
  const step =
    (name: NodeStep) =>
    async ({ id }: { readonly id: string }): Promise<void> => {
      log.push(`${name} ${id}`);
      if (script.throws?.get(id) === name) throw new Error(`${id} refused`);
      const time = script.took?.[id]?.[name] ?? 0;
      if (time > 0) await new Promise<void>((resolve) => void clock.after(time, resolve));
      log.push(`${name} ${id} end`);
    };
  const type = defineType({
    type: "part",
    role: "resource",
    config: { type: "object" },
    slots: { "*": slot<unknown>()({ edge: "hard" }) },
    create: async (context) => {
      await step("create")(context);
      return `value of ${context.id}`;
    },
    start: step("start"),
    open: step("open"),
    close: step("close"),
    drain: step("drain"),
    stop: step("stop"),
  });
  return { type, log };
};

const node = (id: string, needs: Record<string, unknown> = {}, more: object = {}) => ({ id, type: "part", dependencies: needs as Record<string, string>, ...more });
const graph = (...nodes: ReturnType<typeof node>[]): RunnableGraph => ({ format: GRAPH_FORMAT, name: "shop", nodes });
const rig = (value: RunnableGraph, options: Script & Partial<RunGraphOptions> = {}) => {
  const clock = fakeClock();
  const port = fakeProcess();
  const logger = testLogger();
  const records: GraphRecord[] = [];
  const { type, log } = scripted(clock, options);
  const run = runGraph(value, { types: [type], clock, process: port, logger, telemetry: false, onRecord: (record) => records.push(record), ...options });
  return { run, clock, port, logger, records, log };
};

/** This function moves the clock in steps. One long step can end before the promises of a deep graph set their timers. */
const until = async (clock: FakeClock, met: () => boolean): Promise<void> => {
  for (let at = 0; at < 1000 && !met(); at += 1) await clock.advance(500);
};

const acyclic = fc
  .array(fc.array(fc.tuple(fc.nat(40), fc.constantFrom("hard", "soft", "after")), { maxLength: 3 }), { minLength: 1, maxLength: 12 })
  .map((rows) => rows.map((row, at) => node(`n${at}`, Object.fromEntries(at === 0 ? [] : row.map(([to, edge], index) => [`d${index}`, { ref: `n${to % at}`, edge }])))));
const times = fc.dictionary(fc.constantFrom(...Array.from({ length: 12 }, (_, at) => `n${at}`)), fc.record(Object.fromEntries(NODE_STEPS.map((step) => [step, fc.nat(900)])) as Record<NodeStep, fc.Arbitrary<number>>));

describe("the lifecycle from the edges (SYS-175)", () => {
  it("keeps each edge in the start of a random graph, and the stop is the exact reverse", async () => {
    await fc.assert(
      fc.asyncProperty(acyclic, times, async (nodes, took) => {
        const { run, clock, log, port } = rig(graph(...nodes), { took });
        await until(clock, () => run.state === "running");
        await run.started;
        const up = log.splice(0);
        void run.stop();
        await until(clock, () => run.state === "stopped");
        expect(await run.done).toBe(0);
        const place = (list: string[], line: string): number => {
          expect(list.filter((each) => each === line)).toHaveLength(1);
          return list.indexOf(line);
        };
        // the last end of a step comes before the first start of the next step
        for (const [list, steps] of [[up, ["create", "start", "open"]], [log, ["close", "drain", "stop"]]] as const) {
          for (const { id } of nodes) for (const step of steps) expect(place(list, `${step} ${id}`)).toBeLessThan(place(list, `${step} ${id} end`));
          for (const [index, step] of steps.slice(1).entries()) {
            const before = Math.max(...nodes.map(({ id }) => list.indexOf(`${steps[index]} ${id} end`)));
            expect(before).toBeLessThan(Math.min(...nodes.map(({ id }) => list.indexOf(`${step} ${id}`))));
          }
        }
        for (const { id, dependencies } of nodes)
          for (const { ref } of Object.values(dependencies) as unknown as Array<{ ref: string }>) {
            for (const step of ["create", "start", "open"]) expect(place(up, `${step} ${ref} end`)).toBeLessThan(place(up, `${step} ${id}`));
            for (const step of ["close", "drain", "stop"]) expect(place(log, `${step} ${id} end`)).toBeLessThan(place(log, `${step} ${ref}`));
          }
        // the layers of the stop are the layers of the start in the reverse sequence
        const layersOf = (list: string[], step: NodeStep): number[] => [...new Set(list.filter((line) => line.startsWith(`${step} `) && !line.endsWith("end")).map((line) => run.plan.nodes.find(({ id }) => `${step} ${id}` === line)!.layer))];
        expect(layersOf(log, "stop")).toEqual(layersOf(up, "create").reverse());
        expect(layersOf(log, "drain")).toEqual(layersOf(up, "start").reverse());
        expect(layersOf(log, "close")).toEqual(layersOf(up, "open").reverse());
        expect(port.exits).toEqual([0]);
      }),
      { numRuns: 40 },
    );
  });

  it("starts the nodes of a layer at one time: the time of a layer is the time of its slowest node", async () => {
    const { run, clock } = rig(graph(node("a"), node("b"), node("c", { a: "a", b: "b" })), { took: { a: { start: 300 }, b: { start: 200 }, c: { start: 100 } } });
    await clock.advance(399);
    expect(run.state).toBe("starting");
    await clock.advance(1);
    expect(run.state).toBe("running");
  });

  it("holds a slow node to its own cap, and each other node keeps its own", async () => {
    const slow = node("slow", {}, { run: { caps: { stop: ms(500) } } });
    const { run, clock, records, port } = rig(graph(slow, node("steady")), { took: { slow: { stop: 60_000 }, steady: { stop: 2000 } } });
    await run.started;
    const at = clock.now();
    void run.stop();
    await clock.advance(5000);
    // the exit code tells that a node did not stop in its cap
    expect(await run.done).toBe(1);
    const ends = records.filter((record) => record.kind === "step" && record.step === "stop").map((record) => record.kind === "step" && `${record.node} ${record.outcome} ${record.took}`);
    expect(ends).toEqual(["slow late 500", "steady done 2000"]);
    expect(records.at(-1)).toMatchObject({ kind: "state", to: "stopped", at: at + 2000 });
    expect(port.exits).toEqual([1]);
  });

  it("gives the signal of the drain a short time before the cap, and the signal of each other step at the cap", async () => {
    const clock = fakeClock();
    const aborted: string[] = [];
    const watch = (step: string) => ({ signal, deadline }: StepContext): Promise<void> => {
      const from = clock.now();
      return new Promise((resolve) => signal.addEventListener("abort", () => (aborted.push(`${step} ${clock.now() - from} of ${deadline - from}`), resolve()), { once: true }));
    };
    const type = defineType({ type: "part", role: "source", config: { type: "object" }, create: () => null, drain: watch("drain") as never, close: watch("close") as never });
    const run = runGraph(graph(node("a", {}, { run: { caps: { drain: ms(10_000), close: ms(100) } } })), { types: [type], clock, process: fakeProcess(), logger: testLogger(), telemetry: false });
    await run.started;
    void run.stop();
    await clock.advance(20_000);
    expect(aborted).toEqual(["close 100 of 100", "drain 9000 of 10000"]);
  });

  it("stops each node that started when one node does not start, and rejects with the node and the step", async () => {
    const { run, clock, log, port, logger } = rig(graph(node("a"), node("b", { a: "a" }), node("c", { b: "b" })), { throws: new Map([["b", "start"]]) });
    await expect(run.started).rejects.toThrow("the step start of the node b failed: b refused");
    await clock.advance(0);
    expect(await run.done).toBe(1);
    expect(port.exits).toEqual([1]);
    // a start that failed can hold a socket, thus its node gets its stop. The node c was only created
    expect(log.filter((line) => /^(open|stop|start) \w$/.test(line))).toEqual(["start a", "start b", "stop b", "stop a"]);
    expect(logger.entries.filter(({ level }) => level === "error").map(({ message }) => message)).toEqual(["the step start of the node b failed"]);
    expect(run.state).toBe("stopped");
  });

  it("stops a graph that still starts: the signal of the step aborts, and no later step starts", async () => {
    const { run, clock, log, port } = rig(graph(node("a"), node("b", { a: "a" })), { took: { a: { start: 1000 } } });
    await clock.advance(10);
    port.signal("SIGTERM");
    await clock.advance(5000);
    await expect(run.started).rejects.toThrow("the graph stops: SIGTERM");
    expect(await run.done).toBe(0);
    expect(log.filter((line) => line.startsWith("start b") || line.startsWith("open"))).toEqual([]);
  });

  it("refuses a graph with a problem before it makes a node", () => {
    expect(() => rig(graph(node("a", { b: "b" }), node("b", { a: "a" })))).toThrow(GraphError);
    expect(() => rig({ ...graph(node("a")), format: "x" } as never)).toThrow('/format: the format is "x"');
  });

  it("holds the process and the readiness: the nodes go down first, and the first close comes after the hold", async () => {
    const shutdown = { phases: [{ name: "fail readiness", cap: ms(3000) }] };
    const { run, clock, log, port } = rig({ ...graph(node("a")), shutdown });
    await run.started;
    expect(port.holds).toBe(1);
    log.length = 0;
    void run.stop();
    await clock.advance(2999);
    expect(log).toEqual([]);
    expect(run.state).toBe("stopping");
    expect(run.health("a")).toMatchObject({ health: "down", because: [{ node: "a", check: "the graph stops", path: ["a"] }] });
    await clock.advance(1);
    expect(log[0]).toBe("close a");
    await run.done;
    expect(port.holds).toBe(0);
    expect(port.heldAtExit).toEqual([0]);
  });

  it("gives a span to each sweep and to each step under it, and the time and the readiness of each node", async () => {
    const capture = captureTelemetry();
    captures.push(capture);
    const telemetry = graphRunnerTelemetry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
    const { run, clock } = rig(graph(node("a"), node("b", { a: "a" })), { graphTelemetry: telemetry, throws: new Map([["b", "drain"]]) });
    await run.started;
    void run.stop();
    await clock.advance(0);
    await run.done;
    const spans = await capture.spans();
    const start = spans.find(({ name }) => name === "service.graph.start")!;
    const stop = spans.find(({ name }) => name === "service.graph.stop")!;
    const under = (parent: typeof start): string[] => spans.filter((span) => span.parentSpanContext?.spanId === parent.spanContext().spanId).map((span) => `${span.name} ${String(span.attributes["service.node.id"])} ${String(span.attributes["service.node.step.outcome"])}`);
    expect(under(start)).toEqual(["create a", "create b", "start a", "start b", "open a", "open b"].map((line) => `service.node.${line} done`));
    expect(under(stop)).toEqual(["close b done", "close a done", "drain b failed", "drain a done", "stop b done", "stop a done"].map((line) => `service.node.${line}`));
    const { resourceMetrics } = await capture.metricReader.collect();
    const found = resourceMetrics.scopeMetrics.flatMap(({ metrics }) => metrics);
    const points = (name: string) => found.find(({ descriptor }) => descriptor.name === name)!.dataPoints;
    expect(points("service.node.step.duration")).toHaveLength(12);
    expect(points("service.node.step.duration").filter(({ attributes }) => attributes["error.type"] !== undefined)).toHaveLength(1);
    expect(points("service.node.ready").map(({ attributes, value }) => [attributes["service.node.id"], value])).toEqual([["a", 0], ["b", 0]]);
  });
});
