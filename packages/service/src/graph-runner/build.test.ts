import { describe, expect, expectTypeOf, it } from "vitest";
import { FakeServer } from "../http/fake-server.ts";
import { httpRouteType, httpServerType } from "../node-types.ts";
import type { HttpHost } from "../node-types.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import { serviceGraph } from "./build.ts";
import { planGraph } from "./plan.ts";
import type { SoftDependency } from "./types.ts";
import { defineType, slot, typeRegistry } from "./types.ts";

interface Store {
  readonly life: number;
  read(key: string): string;
  fail(error: unknown): void;
}
interface Cache {
  readonly hits: number;
}
const s = (value: number) => ({ value, unit: "s" }) as const;
let lives = 0;
const store = defineType<{ readonly name: string }, Store>({
  type: "store",
  role: "resource",
  provides: ["store"],
  config: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
  create: ({ config, fail }) => ((lives += 1), { life: lives, read: (key) => `${config.name} ${key}`, fail }),
});
const cache = defineType<Readonly<Record<never, never>>, Cache>({ type: "cache", role: "resource", provides: ["cache"], config: { type: "object" }, create: () => ({ hits: 3 }) });
const report = defineType({
  type: "report",
  role: "view",
  config: { type: "object" },
  slots: { store: slot<Store>()({ kind: "store" }), cache: slot<Cache>()({ kind: "cache", edge: "soft" }), extra: slot<Cache>()({ kind: "cache", optional: true }) },
  create: ({ deps }) => {
    // the steps of a type read the types of its slots
    expectTypeOf(deps.store).toEqualTypeOf<Store>();
    expectTypeOf(deps.cache).toEqualTypeOf<SoftDependency<Cache>>();
    expectTypeOf(deps.extra).toEqualTypeOf<Cache | undefined>();
    // @ts-expect-error the type has no slot of this name
    void deps.queue;
    return { text: () => `${deps.store.read("a")} ${String(deps.cache.value?.hits)}` };
  },
});
const server = new FakeServer();
const http = httpServerType({ server: () => server.asServer });
const route = httpRouteType();
const knobs = { server_idle_close: s(65), server_idle_sweep_interval: s(1), server_retry_after: s(2) };

const base = serviceGraph("shop").node("db", store, { name: "orders" }).node("cache", cache, {}).node("http", http, { port: 8080, knobs });

describe("the typed builder of a graph (SYS-176)", () => {
  it("types the dependencies of a handler from the nodes that it names, and refuses each other name", () => {
    const { graph, handlers } = base
      .node(
        "order",
        route,
        { method: "GET", path: "/orders/:id" },
        {
          deps: { host: "http", db: "db", cache: { ref: "cache", edge: "soft" } },
          handler: ({ deps, params, node }) => {
            expectTypeOf(deps.db).toEqualTypeOf<Store>();
            expectTypeOf(deps.cache).toEqualTypeOf<SoftDependency<Cache>>();
            expectTypeOf(deps.host).toEqualTypeOf<HttpHost>();
            // @ts-expect-error the node has no dependency of this name
            void deps.queue;
            // @ts-expect-error a soft dependency can be down, thus its value is not the client
            void deps.cache.hits;
            return { body: `${node} ${deps.db.read(params["id"] ?? "")}` };
          },
        },
      )
      .build();
    expect(Object.keys(handlers)).toEqual(["order"]);
    expect(graph.nodes.at(-1)).toEqual({ id: "order", type: "http-route", method: "GET", path: "/orders/:id", dependencies: { host: "http", db: "db", cache: { ref: "cache", edge: "soft" } } });
  });

  it("refuses at compile time a wrong slot, an empty slot, a wrong value, an unknown node and a second node of one id", () => {
    const wrong = (): void => {
      // @ts-expect-error the hard slot store is empty
      base.node("a", report, {}, { deps: {} });
      // @ts-expect-error the hard slot store is empty, and the node gives no parts
      base.node("a", report, {});
      // @ts-expect-error a cache is not a store
      base.node("a", report, {}, { deps: { store: "cache" } });
      // @ts-expect-error the graph has no node of this id
      base.node("a", report, {}, { deps: { store: "none" } });
      // @ts-expect-error the type has no slot of this name
      base.node("a", report, {}, { deps: { store: "db", queue: "db" } });
      // @ts-expect-error the type has no handler
      base.node("a", report, {}, { deps: { store: "db" }, handler: () => 1 });
      // @ts-expect-error a route needs its handler
      base.node("a", route, { method: "GET", path: "/" }, { deps: { host: "http" } });
      // @ts-expect-error a route needs its server
      base.node("a", route, { method: "GET", path: "/" }, { deps: { host: "db" }, handler: () => ({}) });
      // @ts-expect-error the config has no path
      base.node("a", route, { method: "GET" }, { deps: { host: "http" }, handler: () => ({}) });
      // @ts-expect-error the builder has a node of this id
      base.node("db", store, { name: "again" });
      // @ts-expect-error the graph has no node of this id
      base.node("a", store, { name: "a" }, { after: ["none"] });
    };
    expect(wrong).toBeTypeOf("function");
  });

  it("gives a graph that the check accepts, with the soft slot, the optional slot and the edge after", () => {
    const { graph, types } = base.node("report", report, {}, { deps: { store: "db", cache: "cache" }, after: ["http"], run: { caps: { stop: s(2) } } }).build();
    // the records are data: they stay the same through JSON
    const result = planGraph(JSON.parse(JSON.stringify(graph)), { types: typeRegistry(types) });
    expect(result.ok && result.plan.nodes.at(-1)).toMatchObject({
      id: "report",
      layer: 1,
      caps: { stop: s(2) },
      edges: [
        { slot: "store", name: "store", ref: "db", edge: "hard" },
        { slot: "cache", name: "cache", ref: "cache", edge: "soft" },
        { slot: null, name: null, ref: "http", edge: "after" },
      ],
    });
  });

  it("refuses two types of one name, and does not change the builder before it", () => {
    expect(() => base.node("other", httpServerType(), { port: 1, knobs })).toThrow('the graph shop has two node types with the name "http-server"');
    base.node("more", cache, {});
    expect(base.build().graph.nodes.map(({ id }) => id)).toEqual(["db", "cache", "http"]);
  });

  it("gives a handler the new client after a restart: the handler keeps no old handle", async () => {
    const clock = fakeClock();
    const run = base
      .node("order", route, { method: "GET", path: "/order" }, { deps: { host: "http", db: { ref: "db", edge: "soft" } }, handler: ({ deps }) => ({ body: String(deps.db.value?.life ?? deps.db.state) }) })
      .run({ clock, random: () => 0, process: fakeProcess(), logger: testLogger(), telemetry: false });
    const turns = async (): Promise<void> => {
      for (let at = 0; at < 6; at += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    await turns();
    await run.started;
    const first = Number((await server.request("/order")).body);
    (run.value("db") as Store).fail(new Error("the connection is lost"));
    await turns();
    expect((await server.request("/order")).body).toBe("down");
    await clock.advance(1000);
    await turns();
    expect(Number((await server.request("/order")).body)).toBe(first + 1);
  });
});
