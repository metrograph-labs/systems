import { describe, expect, it } from "vitest";
import { STARTING_POLL } from "../client/core.ts";
import { GRAPH_FORMAT } from "../graph.ts";
import type { RunnableGraph } from "../graph-runner.ts";
import { runGraph } from "../graph-runner.ts";
import { FakeServer } from "../http/fake-server.ts";
import type { MongoClient } from "../mongodb.ts";
import type { FakeMongo } from "../mongodb/fake.ts";
import { fakeMongo } from "../mongodb/fake.ts";
import { MONGO_STARTING_KNOBS } from "../mongodb/starting.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import { mongoClientType } from "./clients.ts";
import { graphHealthType } from "./health.ts";
import type { HttpRouteReply } from "./http.ts";
import { httpRouteType, httpServerType } from "./http.ts";

const s = (value: number) => ({ value, unit: "s" }) as const;
/** A shop: one route needs the database, one route uses it when it is up, and one route does not know it. */
const SHOP = {
  format: GRAPH_FORMAT,
  name: "shop",
  shutdown: { phases: [{ name: "fail readiness", cap: s(3) }] },
  nodes: [
    { id: "http", type: "http-server", port: 8080, knobs: { server_idle_close: s(65), server_idle_sweep_interval: s(1), server_retry_after: s(2) } },
    { id: "db", type: "mongodb-client", host: "db", port: 27017, database: "shop", knobs: MONGO_STARTING_KNOBS, pool: { max: 4, min: 0 }, checks: { poll: STARTING_POLL, steps: { "round-trip": "readiness" } } },
    { id: "orders", type: "http-route", method: "GET", path: "/orders", dependencies: { host: "http", db: "db" } },
    { id: "home", type: "http-route", method: "GET", path: "/home", dependencies: { host: "http", db: { ref: "db", edge: "soft" } } },
    { id: "about", type: "http-route", method: "GET", path: "/about", dependencies: { host: "http" } },
    { id: "health", type: "graph-health", dependencies: { host: "http" } },
  ],
} as unknown as RunnableGraph;

const turns = async (count = 8): Promise<void> => {
  for (let at = 0; at < count; at += 1) await new Promise((resolve) => setImmediate(resolve));
};

const rig = async (graph: RunnableGraph = SHOP) => {
  const server = new FakeServer();
  const clock = fakeClock();
  const calls: string[] = [];
  let driver: FakeMongo | undefined;
  const run = runGraph(graph, {
    types: [httpServerType({ server: () => server.asServer }), httpRouteType(), graphHealthType(), mongoClientType({ create: (options) => (driver = fakeMongo(options, clock)) })],
    handlers: {
      orders: (async ({ deps }: { deps: { db: MongoClient } }): Promise<HttpRouteReply> => {
        calls.push("orders");
        return { body: await deps.db.command("read", { ping: 1 }, {}).then(() => "orders") };
      }) as never,
      home: (({ deps }: { deps: { db: { state: string } } }): HttpRouteReply => ({ body: deps.db.state })) as never,
      about: (() => ({ body: "about" })) as never,
    },
    clock,
    random: () => 0.5,
    process: fakeProcess(),
    logger: testLogger(),
    telemetry: false,
  });
  const pass = async (time: number): Promise<void> => {
    for (let at = 0; at < time; at += 250) {
      await clock.advance(250);
      await turns(2);
    }
  };
  await pass(1000);
  await run.started;
  const ask = async (path: string) => {
    const { status, body, headers } = await server.request(path);
    return { status, body: headers.get("content-type") === "application/json" ? (JSON.parse(body) as unknown) : body, retry: headers.get("retry-after") };
  };
  return { run, clock, pass, calls, ask, server, driver: () => driver! };
};

describe("the health of a graph over HTTP (SYS-178)", () => {
  it("stops only the dependents of a database that fails, and starts them again when it comes back", async () => {
    const { pass, calls, ask, driver } = await rig();
    expect(await Promise.all(["/orders", "/home", "/about"].map(ask))).toMatchObject([{ status: 200 }, { status: 200, body: "ready" }, { status: 200 }]);
    calls.length = 0;
    driver().mode = "silent";
    await pass(40_000);
    expect(await ask("/orders")).toMatchObject({ status: 503, retry: "2" });
    // the handler of the route did not start
    expect(calls).toEqual([]);
    expect(await ask("/home")).toMatchObject({ status: 200, body: "down" });
    expect(await ask("/about")).toMatchObject({ status: 200, body: "about" });
    expect(await ask("/readiness/orders")).toMatchObject({ status: 503, body: { node: "orders", health: "down", because: [{ node: "db", check: "round-trip", path: ["orders", "db"] }] } });
    expect(await ask("/readiness/home")).toMatchObject({ status: 200, body: { health: "degraded", because: [{ path: ["home", "db"] }] } });
    expect(await ask("/readiness/about")).toMatchObject({ status: 200, body: { health: "ready", because: [] } });
    // the other routes operate, thus the balancer keeps the service
    expect((await ask("/readiness")).status).toBe(200);
    // the database is not a cause to restart the service
    expect((await ask("/liveness/orders")).status).toBe(200);
    driver().mode = "up";
    await pass(20_000);
    expect(await Promise.all(["/orders", "/home"].map(ask))).toMatchObject([{ status: 200, body: "orders" }, { status: 200, body: "ready" }]);
  });

  it("answers the probes to the close of the server: a probe sees the stop before the intake ends", async () => {
    const { run, pass, ask, server } = await rig();
    void run.stop();
    await pass(2000);
    // in the hold, the probe fails and each route still answers
    expect((await ask("/readiness")).status).toBe(503);
    expect(await ask("/readiness/about")).toMatchObject({ status: 503, body: { because: [{ node: "about", check: "the graph stops" }] } });
    expect((await ask("/about")).status).toBe(200);
    await pass(30_000);
    expect(await run.done).toBe(0);
    expect(() => server.connect()).toThrow("ECONNREFUSED");
  });

  it("gives 404 for a node that is not in the graph, no body for HEAD, and takes no other method", async () => {
    const { ask, server } = await rig();
    expect((await ask("/readiness/none")).status).toBe(404);
    expect((await ask("/readiness/%zz")).status).toBe(404);
    expect(await server.request("/readiness/db", "HEAD")).toMatchObject({ status: 200, body: "" });
    expect((await server.request("/readiness/db", "POST")).status).toBe(404);
  });

  it("needs each source with the setting all", async () => {
    const all = { ...SHOP, nodes: SHOP.nodes.map((node) => (node.id === "health" ? { ...node, sources: "all", readiness: "/ready" } : node)) } as RunnableGraph;
    const { pass, ask, driver } = await rig(all);
    expect((await ask("/ready")).status).toBe(200);
    driver().mode = "silent";
    await pass(40_000);
    expect((await ask("/ready")).status).toBe(503);
  });
});
