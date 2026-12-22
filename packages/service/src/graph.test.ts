import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Check, Controller, Dependency, ServiceDescription, Transport } from "./description.ts";
import { FORMAT } from "./description.ts";
import type { ServiceGraph, ServiceNode } from "./graph.ts";
import { EDGE_KINDS, GRAPH_FORMAT, V1_NODE_TYPES, descriptionOf, edgesOf, graphOf, nodeId } from "./graph.ts";
import { service } from "./index.ts";
import type { Limiter } from "./limiter/policy.ts";

const s = (value: number) => ({ value, unit: "s" });

/** This function gives a service with one part of each kind. */
const forecast = () => {
  const svc = service("app")
    .dependency("weather", { system: null, knobs: { request_timeout: s(2) }, operations: { "GET /v1/forecast": { idempotent: true } } })
    .dependency("redis", { system: "systems.component.redis", knobs: {}, operations: {} })
    .server("http", { server_idle_close: s(65) })
    .worker("sweep", {})
    .consumer("jobs", {})
    .check({ name: "weather", dependency: "weather", step: "round-trip", ownConnection: false, gates: "readiness", poll: { interval: s(5), jitter: 0.2, timeout: s(1) } })
    .check({ name: "progress", dependency: null, step: "progress", ownConnection: true, gates: "liveness", poll: { interval: s(5), jitter: 0, timeout: s(1) }, marks: { loops: ["sweep"], stall: s(30) } })
    .limiter("per-user", {
      key: "user",
      policy: { type: "sliding-window", limit: { value: 5, unit: "count" }, window: s(60) },
      store: { kind: "shared", dependency: "redis", onStoreFailure: "open" },
      evict: { maxKeys: { value: 100, unit: "count" } },
    })
    .readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 })
    .liveness({ type: "window", failAfter: s(45) })
    .startup(s(60))
    .phase("drain", s(15))
    .cooperativeWindow(s(5))
    .onRepeatSignal("ignore");
  svc.controller("forecast").requires("weather", "redis").route("GET /api/forecast", { idempotent: true }).pattern("GET /files/*", { read: { idempotent: true } });
  return svc;
};

const nodeOf = (graph: ServiceGraph, id: string): ServiceNode => {
  const found = graph.nodes.find((node) => node.id === id);
  if (found === undefined) throw new Error(`no node ${id}`);
  return found;
};

describe("the graph of a service", () => {
  it("gives each part of the builder as a node, and the settings of the process beside the nodes", () => {
    const graph = forecast().graph();
    expect(graph.format).toBe("mark1russell7.service/2");
    expect(graph.nodes.map((node) => node.id)).toEqual([
      "dependency/weather",
      "dependency/redis",
      "limiter/per-user",
      "server/http",
      "worker/sweep",
      "consumer/jobs",
      "controller/forecast",
      "check/weather",
      "check/progress",
    ]);
    // this service has a node of each type that the converter gives
    expect([...new Set(graph.nodes.map((node) => node.type))].sort()).toEqual([...V1_NODE_TYPES].sort());
    const { policies, couplings, shutdown } = forecast().describe();
    expect({ policies: graph.policies, couplings: graph.couplings, shutdown: graph.shutdown }).toEqual({ policies, couplings, shutdown });
  });

  it("gives the edges: hard from a controller, soft from a check and from the store of a limiter", () => {
    const graph = forecast().graph();
    expect(edgesOf(nodeOf(graph, "controller/forecast"))).toEqual([
      { slot: null, ref: "dependency/weather", edge: "hard" },
      { slot: null, ref: "dependency/redis", edge: "hard" },
    ]);
    expect(edgesOf(nodeOf(graph, "check/weather"))).toEqual([{ slot: "examines", ref: "dependency/weather", edge: "soft" }]);
    expect(edgesOf(nodeOf(graph, "limiter/per-user"))).toEqual([{ slot: "store", ref: "dependency/redis", edge: "soft" }]);
    expect(edgesOf(nodeOf(graph, "check/progress"))).toEqual([]);
    expect(edgesOf(nodeOf(graph, "server/http"))).toEqual([]);
  });

  it("holds the name of a dependency in the edge only, thus the config and the edge cannot disagree", () => {
    const graph = forecast().graph();
    expect(nodeOf(graph, "check/weather")).not.toHaveProperty("dependency");
    expect(nodeOf(graph, "controller/forecast")).not.toHaveProperty("requires");
    expect(nodeOf(graph, "limiter/per-user")["store"]).toEqual({ kind: "shared", onStoreFailure: "open" });
  });

  it("refuses the declarations that describe() refuses", () => {
    expect(() => service("bare").graph()).toThrow(/bare does not declare readiness/);
  });
});

describe("the edges of a node", () => {
  it("have one form for a list and for a map, and an id alone is a hard edge", () => {
    expect(edgesOf({ id: "a", type: "t" })).toEqual([]);
    expect(edgesOf({ id: "a", type: "t", dependencies: ["b", { ref: "c", edge: "after" }, { ref: "d" }] })).toEqual([
      { slot: null, ref: "b", edge: "hard" },
      { slot: null, ref: "c", edge: "after" },
      { slot: null, ref: "d", edge: "hard" },
    ]);
    expect(edgesOf({ id: "a", type: "t", dependencies: { db: "b", cache: { ref: "c", edge: "soft" } } })).toEqual([
      { slot: "db", ref: "b", edge: "hard" },
      { slot: "cache", ref: "c", edge: "soft" },
    ]);
    expect(EDGE_KINDS).toEqual(["hard", "soft", "after"]);
  });
});

// the random descriptions: each part of the format v1, with each optional field present or absent
const name = fc.oneof(fc.constantFrom("a", "b", "db", "check/a", "__proto__", "a b"), fc.string({ minLength: 1, maxLength: 6 }));
const time = fc.record({ value: fc.integer({ min: 1, max: 90 }), unit: fc.constantFrom("s", "ms") });
const extent = fc.oneof(time, fc.constant({ value: "infinite" as const, unit: "s" }));
const record = <Value>(value: fc.Arbitrary<Value>): fc.Arbitrary<Record<string, Value>> =>
  fc.dictionary(fc.constantFrom("request_timeout", "GET /a", "INCR"), value, { maxKeys: 3 });
const operation = fc.record({ idempotent: fc.oneof(fc.boolean(), fc.record({ key: fc.constant("k"), window: extent })) });
const timing = fc.oneof(
  fc.record({ type: fc.constant("debounce" as const), interval: time, failAfter: fc.integer({ min: 1, max: 5 }), recoverAfter: fc.integer({ min: 1, max: 5 }) }),
  fc.record({ type: fc.constant("window" as const), failAfter: time, recoverAfter: time }, { requiredKeys: ["type", "failAfter"] }),
);
const named = <Part extends { readonly name: string }>(part: fc.Arbitrary<Part>, minLength = 0): fc.Arbitrary<Part[]> =>
  fc.uniqueArray(part, { minLength, maxLength: 5, selector: (each) => each.name });

const dependency: fc.Arbitrary<Dependency> = fc.record({
  name,
  system: fc.constantFrom(null, "systems.component.redis"),
  knobs: record(extent),
  operations: record(operation),
});
const transport: fc.Arbitrary<Transport> = fc.record({
  name,
  kind: fc.constantFrom("server" as const, "consumer" as const, "worker" as const),
  knobs: record(extent),
});
/** This function gives the parts that name a dependency, for the names of the dependencies. */
const partsOn = (names: readonly string[]) => {
  const one = fc.constantFrom(null, ...names);
  const controller: fc.Arbitrary<Controller> = fc.record(
    {
      name,
      // a controller can require one dependency two times, and the converter keeps the two
      requires: names.length === 0 ? fc.constant([]) : fc.array(fc.constantFrom(...names), { maxLength: 4 }),
      routes: record(operation),
      patterns: fc.array(fc.record({ pattern: fc.constantFrom("*", "GET /:id"), operations: record(operation) }), { maxLength: 2 }),
    },
    { requiredKeys: ["name", "requires", "routes"] },
  );
  const check: fc.Arbitrary<Check> = fc.record(
    {
      name,
      dependency: one,
      step: fc.constantFrom("dial" as const, "round-trip" as const, "progress" as const),
      ownConnection: fc.boolean(),
      gates: fc.constantFrom("readiness" as const, "liveness" as const, null),
      poll: fc.record({ interval: time, jitter: fc.constantFrom(0, 0.2), timeout: time }),
      marks: fc.record({ loops: fc.array(name, { maxLength: 2 }), stall: time }),
    },
    { requiredKeys: ["name", "dependency", "step", "ownConnection", "gates", "poll"] },
  );
  const limiter: fc.Arbitrary<Limiter> = fc.record({
    name,
    key: fc.constant("user"),
    policy: fc.record({ type: fc.constant("sliding-window" as const), limit: fc.constant({ value: 5, unit: "count" }), window: time }),
    store: one.map((held): Limiter["store"] => (held === null ? { kind: "local" } : { kind: "shared", dependency: held, onStoreFailure: "open" })),
    evict: fc.constant({ maxKeys: { value: 10, unit: "count" } }),
  });
  return { controllers: named(controller), checks: named(check), limiters: named(limiter, 1) };
};

const description: fc.Arbitrary<ServiceDescription> = named(dependency).chain((dependencies) =>
  fc.record(
    {
      format: fc.constant(FORMAT),
      name,
      partial: fc.boolean(),
      transports: named(transport),
      dependencies: fc.constant(dependencies),
      ...partsOn(dependencies.map((entry) => entry.name)),
      policies: fc.record({ readiness: timing, liveness: timing, startup: time }),
      couplings: fc.array(fc.constant({ from: "liveness" as const, to: "readiness" as const, effect: "fails" as const }), { maxLength: 1 }),
      shutdown: fc.record(
        {
          phases: fc.array(fc.record({ name, cap: time }), { maxLength: 3 }),
          cooperativeWindow: extent,
          cooperativeFloor: fc.constantFrom("half" as const, "none" as const),
          onRepeatSignal: fc.constantFrom("ignore" as const, "exit" as const),
        },
        { requiredKeys: ["phases", "cooperativeWindow", "onRepeatSignal"] },
      ),
    },
    { requiredKeys: ["format", "name", "partial", "transports", "dependencies", "controllers", "checks", "policies", "couplings", "shutdown"] },
  ),
);

const throughJson = <Value>(value: Value): Value => JSON.parse(JSON.stringify(value)) as Value;

describe("the format v1 and the format v2", () => {
  it("convert a random description to a graph and back through JSON with no change", () => {
    fc.assert(
      fc.property(description, (given) => {
        expect(descriptionOf(throughJson(graphOf(given)))).toStrictEqual(throughJson(given));
      }),
      { seed: 172, numRuns: 500 },
    );
  });

  it("give each node of a random graph one id, and each edge an id of the graph", () => {
    fc.assert(
      fc.property(description, (given) => {
        const { nodes } = graphOf(given);
        const ids = new Set(nodes.map((node) => node.id));
        expect(ids.size).toBe(nodes.length);
        for (const node of nodes) for (const { ref } of edgesOf(node)) expect(ids).toContain(ref);
      }),
      { seed: 173, numRuns: 200 },
    );
  });

  it("give the same graph for a graph that goes to v1 and back", () => {
    const graph = forecast().graph();
    expect(graphOf(descriptionOf(graph))).toEqual(graph);
  });
});

describe("a graph that the format v1 cannot hold", () => {
  const base = forecast().graph();
  const change = (id: string, fields: Record<string, unknown>): ServiceGraph => ({
    ...base,
    nodes: base.nodes.map((node) => (node.id === id ? ({ ...node, ...fields } as ServiceNode) : node)),
  });

  it.each<[string, ServiceGraph, RegExp]>([
    ["another format", { ...base, format: "mark1russell7.service/3" as typeof GRAPH_FORMAT }, /the format is mark1russell7\.service\/3, not mark1russell7\.service\/2/],
    ["two nodes with one id", { ...base, nodes: [...base.nodes, base.nodes[0]!] }, /two nodes have the id dependency\/weather/],
    ["a type of its own", { ...base, nodes: [{ id: "m", type: "mongo-client" }] }, /node m has the type mongo-client, which the format v1 does not have/],
    ["the name of an object method as its type", { ...base, nodes: [{ id: "m", type: "toString" }] }, /node m has the type toString/],
    ["a field that v1 does not have", change("server/http", { port: 8080 }), /node server\/http has the field port/],
    ["a node with no name", change("server/http", { name: undefined }), /node server\/http has no field name/],
    ["an edge to no node", change("controller/forecast", { dependencies: ["dependency/mongo"] }), /depends on dependency\/mongo, which is not a node/],
    ["an edge to a server", change("controller/forecast", { dependencies: ["server/http"] }), /depends on server\/http, which is a server, not a dependency/],
    ["a soft edge of a controller", change("controller/forecast", { dependencies: [{ ref: "dependency/redis", edge: "soft" }] }), /has the soft edge to dependency\/redis, but the format v1 has only a hard edge there/],
    ["a named slot of a controller", change("controller/forecast", { dependencies: { db: "dependency/redis" } }), /in the slot db, not in a list/],
    ["a list on a check", change("check/weather", { dependencies: ["dependency/weather"] }), /in a list, not in the slot examines/],
    ["a dependency of a server", change("server/http", { dependencies: ["dependency/redis"] }), /a server of the format v1 has no dependencies/],
    ["a shared store with no edge", change("limiter/per-user", { dependencies: undefined }), /has a shared store, but no dependency in the slot store/],
    ["a local store with an edge", change("limiter/per-user", { store: { kind: "local" } }), /has a local store and a dependency in the slot store/],
  ])("is refused with its node: %s", (_what, graph, message) => {
    expect(() => descriptionOf(graph)).toThrow(message);
  });

  it("names each problem in one error, after the name of the service", () => {
    const graph = { ...base, nodes: [{ id: "m", type: "mongo-client" }, { id: "s", type: "schedule" }] };
    expect(() => descriptionOf(graph)).toThrow(/^app: node m .*; node s /);
  });

  it("makes the id of a part from its type and its name", () => {
    expect(nodeId("check", "weather")).toBe("check/weather");
  });
});
