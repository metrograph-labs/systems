import { describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import type { RunGraphOptions, RunnableGraph } from "../graph-runner.ts";
import { defineType, runGraph } from "../graph-runner.ts";
import { FakeServer } from "../http/fake-server.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import type { HttpHost, HttpRouteReply, HttpRouteEvent } from "./http.ts";
import { httpRouteType, httpServerType } from "./http.ts";

const s = (value: number) => ({ value, unit: "s" }) as const;
const knobs = { server_idle_close: s(65), server_idle_sweep_interval: s(1), server_retry_after: s(2) };
const http = { id: "http", type: "http-server", port: 8080, knobs };
const route = (id: string, path: string, more: object = {}) => ({ id, type: "http-route", method: "GET", path, dependencies: { host: "http" }, ...more });
const graphOf = (...nodes: object[]): RunnableGraph => ({ format: GRAPH_FORMAT, name: "shop", nodes: nodes as unknown as RunnableGraph["nodes"] });

const rig = (graph: RunnableGraph, handlers: Record<string, (event: HttpRouteEvent) => HttpRouteReply | undefined | Promise<HttpRouteReply | undefined>>, more: Partial<RunGraphOptions> = {}) => {
  const server = new FakeServer();
  const clock = fakeClock();
  const port = fakeProcess();
  const slow = defineType({ type: "slow", role: "resource", config: { type: "object" }, create: () => "slow", start: () => new Promise<void>((resolve) => void clock.after(1000, resolve)) });
  const run = runGraph(graph, { types: [httpServerType({ server: () => server.asServer }), httpRouteType(), slow], handlers: handlers as never, clock, process: port, logger: testLogger(), telemetry: false, ...more });
  return { server, clock, port, run };
};
const turns = async (count = 6): Promise<void> => {
  for (let at = 0; at < count; at += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe("a server and its routes in a graph (SYS-175)", () => {
  it("listens after each route is on it: no early request gets a 404", async () => {
    const { server, clock, run } = rig(graphOf(http, { id: "db", type: "slow" }, route("order", "/orders/:id", { dependencies: { host: "http", db: "db" } })), {
      order: ({ params, url }) => ({ body: { id: params["id"], page: url.searchParams.get("page") } }),
    });
    await clock.advance(999);
    await turns();
    // the slow client still starts, thus nothing listens: a connection is refused, and no path is missing
    expect(server.listens).toEqual([]);
    await clock.advance(1);
    await turns();
    await run.started;
    const answer = await server.request("/orders/a%20b?page=2");
    expect([answer.status, JSON.parse(answer.body)]).toEqual([200, { id: "a b", page: "2" }]);
    expect((await server.request("/orders/%zz")).status).toBe(400);
    expect((await server.request("/none")).status).toBe(404);
    const refused = await server.request("/orders/1", "POST");
    expect([refused.status, refused.headers.get("allow")]).toEqual([405, "GET"]);
  });

  it("prefers an exact path to a pattern, whatever the sequence of the nodes", async () => {
    const { server, run } = rig(graphOf(http, route("any", "/orders/:id"), route("latest", "/orders/latest")), { any: () => ({ body: "any" }), latest: () => ({ body: "latest" }) });
    await turns();
    await run.started;
    expect((await server.request("/orders/latest")).body).toBe("latest");
    expect((await server.request("/orders/7")).body).toBe("any");
  });

  it("drains one route: its request ends, its path answers 503, and each other route goes on (SYS-179)", async () => {
    let finish = (): void => {};
    const { server, run } = rig(graphOf(http, route("slow", "/slow"), route("fast", "/fast")), {
      slow: () => new Promise((resolve) => (finish = () => resolve({ body: "done" }))),
      fast: () => ({ body: "fast" }),
    });
    await turns();
    await run.started;
    const answer = server.request("/slow");
    await turns();
    const drained = run.drain("slow");
    await turns();
    const refused = await server.request("/slow");
    expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "2"]);
    expect((await server.request("/fast")).status).toBe(200);
    expect(run.health("slow")!.phase).toBe("draining");
    finish();
    expect((await answer).body).toBe("done");
    await drained;
    expect(run.health("slow")!.phase).toBe("held");
    expect((await server.request("/slow")).status).toBe(503);
    await run.restart("slow");
    const again = server.request("/slow");
    await turns();
    finish();
    expect((await again).status).toBe(200);
  });

  it("ends the request in flight before the server stops, and takes no new connection in that time", async () => {
    let finish = (): void => {};
    const { server, clock, run, port } = rig(graphOf(http, route("slow", "/slow"), route("fast", "/fast")), {
      slow: () => new Promise((resolve) => (finish = () => resolve({ body: "done" }))),
      fast: () => ({ body: "fast" }),
    });
    await turns();
    await run.started;
    const kept = server.connect();
    expect((await kept.request("/fast")).status).toBe(200);
    const answer = server.request("/slow");
    await turns();
    const done = run.stop();
    await turns();
    expect(() => server.connect()).toThrow("ECONNREFUSED");
    expect(port.exits).toEqual([]);
    finish();
    expect(await answer).toMatchObject({ status: 200, body: "done" });
    await turns();
    await clock.advance(30_000);
    expect(await done).toBe(0);
    expect((run.value("http") as HttpHost | null)).toBeNull();
  });
});
