import type { GraphRun, NodeType, RunnableGraph } from "@mark1russell7/service/graph-runner";
import { defineType, runGraph, typeRegistry } from "@mark1russell7/service/graph-runner";
import { builtInTypes } from "@mark1russell7/service/node-types";
import { contextValue, defineContextKeys, withContext, withInternalCall } from "@mark1russell7/otel-ts/context";
import { startNodeTelemetry } from "@mark1russell7/otel-ts/node";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { localTransport, propagationGate } from "@mark1russell7/rigor-testkit/propagation";
import type { Principal } from "@procedures/client";
import { Client, HttpTransport, ProcedureRegistry, hostPolicy, invokePath, outputValue } from "@procedures/client";
import { WebSocketTransport } from "@procedures/client/node";
import { createPeer } from "@procedures/peer";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CALL_DURATION, callTelemetry } from "./call-telemetry.ts";
import type { GraphProcedureOptions, RunningGraph } from "./graph-procedures.ts";
import { graphProcedures } from "./graph-procedures.ts";
import { portOf } from "./peer-port.ts";

const KEY = "request.id";
const capture = captureTelemetry({ sdk: "external" });
let telemetry: ReturnType<typeof startNodeTelemetry> | undefined;
beforeAll(() => {
  defineContextKeys({ [KEY]: { cardinality: "high", propagate: "internal" } });
  telemetry = startNodeTelemetry({ enabled: true, stopOnSignals: false, env: {}, traceExporter: capture.spanExporter, logExporter: capture.logExporter, metricReaders: [capture.metricReader] });
});
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});
afterAll(async () => telemetry?.shutdown());

/** A type of a store: it needs no server, and its config has a secret. */
const store = defineType({
  type: "store",
  role: "resource",
  description: "A store in memory.",
  config: { type: "object", properties: { key: { type: "string", writeOnly: true }, size: { type: "integer" } }, additionalProperties: false },
  slots: { "*": {} },
  create: () => ({}),
}) as unknown as NodeType;

const GRAPH: RunnableGraph = {
  format: "mark1russell7.service/2",
  name: "shop",
  nodes: [
    { id: "db", type: "store", key: "s3cret", size: 3 },
    { id: "orders", type: "store", dependencies: ["db"] },
    { id: "host", type: "store", dependencies: [{ ref: "orders", edge: "after" }] },
    { id: "admin", type: "store", dependencies: ["host"] },
  ],
} as unknown as RunnableGraph;

const started = async (graph = GRAPH): Promise<RunningGraph & { readonly run: GraphRun }> => {
  const run = runGraph(graph, { types: typeRegistry([store]) });
  ends.push(() => run.stop());
  await run.started;
  return { run };
};

const registryOf = (options: Partial<GraphProcedureOptions> = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(graphProcedures({ types: [store, ...builtInTypes()], ...options }));
  return registry;
};

/** This function calls a procedure in this process, as the principal of the test. */
const caller =
  (registry: ProcedureRegistry, principal?: Principal) =>
  async (name: string, input: unknown = {}): Promise<any> =>
    outputValue(await invokePath(["service", ...name.split(".")], input, { registry, ...(principal === undefined ? {} : { principal }) }));

const OPERATOR: Principal = { id: "operator", via: "test" };
const mayOperate = (principal: Principal | undefined): boolean => principal?.id === "operator";

/** This function hosts a registry over HTTP and WebSocket, and gives a client for each. */
const hosted = async (registry: ProcedureRegistry) => {
  // the caller is the test itself, so each call can set the baggage
  const policy = hostPolicy({ principalOf: () => ({ principal: OPERATOR }), trustBaggage: () => true, interceptors: [callTelemetry()] });
  const peer = await createPeer({ id: "graph-test", registry, policy, transports: [{ type: "http", port: 0 }, { type: "websocket", port: 0 }] });
  await peer.start();
  ends.push(() => peer.stop());
  const clientOf = (transport: HttpTransport | WebSocketTransport) => {
    const client = new Client({ transport });
    ends.push(() => client.close());
    return (name: string, input: unknown = {}): Promise<any> => {
      const [group, operation] = name.split(".") as [string, string];
      return client.call({ service: `service.${group}`, operation }, input);
    };
  };
  return {
    http: clientOf(new HttpTransport({ baseUrl: `http://127.0.0.1:${portOf(peer, "http")}/api` })),
    websocket: clientOf(new WebSocketTransport({ url: `ws://127.0.0.1:${portOf(peer, "websocket")}/ws` })),
  };
};

describe("the procedures of a service graph (SYS-180)", () => {
  it("lists the types and checks and plans a graph with no graph that runs", async () => {
    const call = caller(registryOf());
    const { types } = await call("types.list");
    expect(types.map((type: { type: string }) => type.type)).toEqual(["store", ...builtInTypes().map((type) => type.type)].sort());
    // the list is data: it goes over a wire with no loss
    expect(JSON.parse(JSON.stringify(types))).toEqual(types);
    expect((await call("types.list", { role: "view" })).types.map((type: { type: string }) => type.type)).toEqual(["graph-health"]);

    expect(await call("graph.check", { graph: GRAPH })).toEqual({ ok: true, problems: [] });
    const bad = { ...GRAPH, nodes: [{ id: "db", type: "store", size: "big" }, { id: "orders", type: "stores" }] };
    const { ok, problems } = await call("graph.check", { graph: bad });
    expect(ok).toBe(false);
    expect(problems).toMatchObject([
      { code: "config", node: "db", path: "/nodes/0/size" },
      { code: "unknown-type", node: "orders", path: "/nodes/1/type" },
    ]);
    expect(await call("graph.plan", { graph: bad })).toEqual({ plan: null, problems });
    const cycle = { ...GRAPH, nodes: [{ id: "a", type: "store", dependencies: ["b"] }, { id: "b", type: "store", dependencies: ["a"] }] };
    expect((await call("graph.check", { graph: cycle })).problems[0]).toMatchObject({ code: "cycle", cycle: expect.arrayContaining(["a", "b"]) });
    expect((await call("graph.plan", { graph: GRAPH })).plan.layers).toEqual([["db"], ["orders"], ["host"], ["admin"]]);
    expect((await call("graph.check", { graph: 7 })).ok).toBe(false);
  });

  it("asks for the handlers of the program in a check", async () => {
    const graph = { ...GRAPH, nodes: [{ id: "tick", type: "schedule", every: { value: 1, unit: "s" } }] };
    const { problems } = await caller(registryOf({ handlers: [] }))("graph.check", { graph });
    expect(problems.map((problem: { code: string }) => problem.code)).toContain("no-handler");
  });

  it("describes the graph that runs, and hides each secret", async () => {
    const running = await started();
    const described = await caller(registryOf({ running: () => running }))("graph.describe");
    expect(described).toMatchObject({ name: "shop", state: "running", nodes: [{ id: "db", description: "A store in memory.", config: { key: { hidden: true }, size: 3 } }, { id: "orders" }, { id: "host" }, { id: "admin" }] });
    expect(JSON.stringify(described)).not.toContain("s3cret");
    // a registry with no such type has no mark of a secret, thus it shows no config
    const other = new ProcedureRegistry();
    other.registerAll(graphProcedures({ types: [], running: () => running }));
    expect((await caller(other)("graph.describe")).nodes[0]).toMatchObject({ id: "db", description: null, config: null });
  });

  it("gives the health of each node, and a clear error for no graph and for an unknown node", async () => {
    const running = await started();
    const call = caller(registryOf({ running: () => running }));
    expect((await call("nodes.list")).nodes).toEqual(
      ["db", "orders", "host", "admin"].map((node) => ({ node, type: "store", role: "resource", phase: "running", health: "ready", restarts: 0 })),
    );
    expect(await call("nodes.health", { node: "orders" })).toMatchObject({ node: "orders", ready: true, alive: true, because: [], checks: [] });
    await expect(call("nodes.health", { node: "none" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller(registryOf())("nodes.list")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("drains and restarts a node for an operator, and for no other caller", async () => {
    const running = await started();
    const registry = registryOf({ running: () => running, mayOperate, carriers: ["host"] });
    const call = caller(registry, OPERATOR);
    const value = running.run.value("orders");

    for (const refused of [caller(registry), caller(registry, { id: "guest", via: "test" }), caller(registryOf({ running: () => running }), OPERATOR)])
      for (const node of ["orders", "none"]) {
        await expect(refused("node.drain", { node })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(refused("node.restart", { node })).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
    expect(running.run.value("orders")).toBe(value);

    expect(await call("node.drain", { node: "db" })).toMatchObject({ touched: ["db", "orders"], report: { node: "db", phase: "held", health: "down" } });
    expect(await call("nodes.health", { node: "orders" })).toMatchObject({ health: "down", because: [{ path: ["orders"] }, { node: "db", path: ["orders", "db"] }] });
    expect(running.run.health("admin")!.health).toBe("ready");
    expect(await call("node.restart", { node: "db" })).toMatchObject({ touched: ["db", "orders"], report: { phase: "running", health: "ready" } });
    expect(running.run.value("orders")).not.toBe(value);

    // a stop of the host of this call would wait for this call
    for (const act of ["node.drain", "node.restart"]) await expect(call(act, { node: "host" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await call("node.restart", { node: "admin" })).toMatchObject({ touched: ["admin"] });
    await expect(call("node.drain", { node: "none" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("changes the graph while its nodes operate, and tells the difference first", async () => {
    const running = await started();
    const { run } = running;
    const call = caller(registryOf({ running: () => running, mayChange: mayOperate, carriers: ["host"] }), OPERATOR);
    const node = (id: string, more: object = {}) => ({ id, type: "store", ...more });
    const [db, , host, admin] = GRAPH.nodes;
    const next = { ...GRAPH, nodes: [{ ...db, size: 4 }, node("orders", { dependencies: ["db"] }), host, node("cart", { dependencies: ["db"] })] };
    const difference = { left: ["admin"], came: ["cart"], changed: ["db"], dependents: ["orders"], kept: ["host"] };
    const before = ["db", "orders", "host"].map((id) => run.value(id));

    expect(await call("graph.difference", { graph: next })).toEqual({ difference, problems: [] });
    expect(["db", "orders", "host"].map((id) => run.value(id))).toEqual(before);
    expect(await call("graph.change", { graph: next })).toEqual({ outcome: "done", difference, down: [], problems: [] });
    expect(["db", "orders", "host"].map((id, at) => run.value(id) === before[at])).toEqual([false, false, true]);
    // the other procedures read the graph of today
    expect((await call("graph.describe")).nodes).toMatchObject([{ id: "db", config: { key: { hidden: true }, size: 4 } }, { id: "orders" }, { id: "cart" }, { id: "host" }]);
    expect((await call("nodes.list")).nodes.map((each: { node: string }) => each.node)).toEqual(["db", "orders", "cart", "host"]);
    // a second call with the same graph has no effect
    expect(await call("graph.change", { graph: next })).toMatchObject({ outcome: "done", difference: { changed: [], kept: ["db", "orders", "cart", "host"] } });

    // a change that stops the host of this call would wait for this call
    for (const nodes of [[db], [db, node("host")], [db, node("orders", { size: 1, dependencies: ["db"] }), node("host", { dependencies: ["orders"] }), admin]])
      await expect(call("graph.change", { graph: { ...GRAPH, nodes } })).rejects.toMatchObject({ code: "CONFLICT" });
    const through = caller(registryOf({ running: () => running, mayChange: mayOperate, carriers: ["orders"] }), OPERATOR);
    // the carrier did not change, but it needs a node that did
    await expect(through("graph.change", { graph: { ...next, nodes: next.nodes.map((each) => (each === next.nodes[0] ? { ...db, size: 5 } : each)) } })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(call("graph.change", { graph: { ...next, name: "store" } })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining('"store"') });
    expect(run.graph.nodes).toEqual(next.nodes);
  });

  it("gives the problems of a graph that it refuses, and touches no node", async () => {
    const running = await started();
    const cache = { ...store, type: "cache" };
    const call = caller(registryOf({ types: [store, cache], running: () => running, mayChange: mayOperate }), OPERATOR);
    const plan = running.run.plan;
    const bad = { ...GRAPH, nodes: [{ id: "db", type: "store", size: "big" }] };
    const problems = [expect.objectContaining({ code: "config", node: "db", path: "/nodes/0/size" })];
    expect(await call("graph.difference", { graph: bad })).toEqual({ difference: null, problems });
    expect(await call("graph.change", { graph: bad })).toEqual({ outcome: "refused", difference: null, down: [], problems });
    // the run of this test does not have a type that the registry has
    const other = { ...GRAPH, nodes: [...GRAPH.nodes, { id: "fast", type: "cache" }] };
    expect(await call("graph.change", { graph: other })).toMatchObject({ outcome: "refused", problems: [{ code: "unknown-type", node: "fast" }] });
    expect(running.run.plan).toBe(plan);
    // a graph that stops is not a bad graph: the caller gets the error, and no list of problems
    await running.run.stop();
    await expect(call("graph.change", { graph: { ...GRAPH, nodes: GRAPH.nodes.slice(0, 1) } })).rejects.toThrow("the graph shop stops");
  });

  it("refuses a change and its difference for a caller with no right, before it reads the graph", async () => {
    const running = await started();
    const options = { running: () => running, mayOperate };
    // the difference tells if a config is equal, thus a guest could confirm a guess of a secret with it
    for (const refused of [caller(registryOf(options), OPERATOR), caller(registryOf({ ...options, mayChange: mayOperate }))])
      for (const name of ["graph.change", "graph.difference"])
        for (const graph of [GRAPH, 7]) await expect(refused(name, { graph })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(registryOf({ mayChange: mayOperate }), OPERATOR)("graph.change", { graph: GRAPH })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("carries the context of the caller to the handler on each transport", async () => {
    const running = await started();
    let handler = async (): Promise<void> => undefined;
    // the restart of this run is the handler of the gate, thus the gate reads the context at the work of the procedure
    const run = { ...pick(running.run), restart: async () => handler() };
    const registry = registryOf({ running: () => ({ run }), mayOperate });
    const { http, websocket } = await hosted(registry);
    // a call in the process has no wire, thus it needs no mark: the mark would reach the calls of the handler
    const over = (name: string, call: (name: string, input: unknown) => Promise<unknown>, internal: <T>(fn: () => T) => T = withInternalCall) => ({
      name,
      call: async (gate: () => Promise<void>) => {
        handler = gate;
        await internal(() => call("node.restart", { node: "db" }));
      },
    });
    const report = await propagationGate({
      key: KEY,
      capture,
      transports: [
        localTransport(withInternalCall),
        over("process", caller(registry, OPERATOR), (fn) => fn()),
        over("http", http),
        over("websocket", websocket),
        { name: "mcp", noRead: "@procedures/mcp-server is not a dependency of this package" },
      ],
      withValue: (key, value, fn) => withContext({ [key]: value }, fn),
      readValue: (key) => contextValue(key),
    });
    expect(report.lines.map(({ transport, verdict, faults }) => [transport, verdict, verdict === "no read" ? [] : faults])).toEqual([
      ["local", "pass", []],
      ["process", "pass", []],
      ["http", "pass", []],
      ["websocket", "pass", []],
      ["mcp", "no read", []],
    ]);
  });

  it("gives one server span and one duration for each call", async () => {
    const running = await started();
    const { http } = await hosted(registryOf({ running: () => running, mayOperate, mayChange: mayOperate }));
    const calls: ReadonlyArray<readonly [string, unknown]> = [
      ["types.list", {}],
      ["graph.check", { graph: GRAPH }],
      ["graph.plan", { graph: GRAPH }],
      ["graph.difference", { graph: GRAPH }],
      ["graph.change", { graph: GRAPH }],
      ["graph.describe", {}],
      ["nodes.list", {}],
      ["nodes.health", { node: "db" }],
      ["node.restart", { node: "db" }],
      ["node.drain", { node: "db" }],
    ];
    expect(calls.map(([name]) => `service.${name}`).sort()).toEqual(graphProcedures({ types: [] }).map(({ path }) => path.join(".")).sort());
    capture.reset();
    for (const [name, input] of calls) await http(name, input);
    await http("nodes.health", { node: "none" }).catch(() => undefined);
    const SERVER = 1;
    const served = (await capture.spans()).filter((span) => span.kind === SERVER && span.name.startsWith("service."));
    expect(served.map((span) => span.name)).toEqual([...calls.map(([name]) => `service.${name}`), "service.nodes.health"]);
    expect(served.map((span) => span.status.code === 2)).toEqual([...calls.map(() => false), true]);
    const points = (await capture.metricPoints()).filter((point) => point.name === CALL_DURATION);
    expect(points.map((point) => [point.attributes["rpc.method"], point.attributes["error.type"]])).toEqual(
      expect.arrayContaining([...calls.map(([name]) => [`service.${name}`, undefined]), ["service.nodes.health", "NOT_FOUND"]]),
    );
    expect(points).toHaveLength(calls.length + 1);
  });
});

/** A run is an object of a class, thus a copy of it names its members. */
function pick(run: GraphRun): RunningGraph["run"] {
  return { graph: run.graph, plan: run.plan, state: run.state, health: (id) => run.health(id), drain: (id) => run.drain(id), restart: (id) => run.restart(id), change: (graph, options) => run.change(graph, options) };
}
