// The metrics that each app on the runner gets with no code: the HTTP requests with their route, the HTTP calls, the
// worker pools and the restarts. No test gives a call context or a meter to a part of the service. Each test is a probe of
// one class of bug: a part with no metric, a route that is a path, a pool whose queue nobody counts, or a metric that
// stays on after the exit.

import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context, propagation } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Channel, workerPool } from "./channel.ts";
import { fakeHost } from "./host/fakes.ts";
import { superviseGroup } from "./host/group.ts";
import { HTTP_CLIENT_STARTING_KNOBS, httpClient } from "./http-client.ts";
import { fakeServer } from "./http-client/fake.ts";
import { handle, httpTransport } from "./http.ts";
import { FakeServer } from "./http/fake-server.ts";
import { templateOf } from "./http/outcome.ts";
import { queueDrain, redeliverOnce } from "./index.ts";
import type { RunOptions } from "./lifecycle.ts";
import { exited, type Rig, rig, run } from "./rig.ts";
import { runScope } from "./otel.ts";
import { type PoolJob, runnerMetrics } from "./runner-metrics.ts";
import { rootScope } from "./scope.ts";
import { runnerCallContext, runnerPoolMetrics } from "./telemetry.ts";
import { fakeClock } from "./testing.ts";

interface Point {
  readonly metric: string;
  readonly unit: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  /** The value of a counter or a gauge, or the count of a histogram. */
  readonly value: number;
  readonly sum: number | undefined;
}

interface RawPoint {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: number | { readonly count: number; readonly sum?: number };
}

const collect = async (capture: OwnSdkTelemetryCapture): Promise<Point[]> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics
    .filter((scope) => scope.scope.name === "@mark1russell7/service")
    .flatMap((scope) =>
      scope.metrics.flatMap((metric) =>
        (metric.dataPoints as readonly RawPoint[]).map((point) => ({
          metric: metric.descriptor.name,
          unit: metric.descriptor.unit,
          attributes: point.attributes,
          value: typeof point.value === "number" ? point.value : point.value.count,
          sum: typeof point.value === "number" ? undefined : point.value.sum,
        })),
      ),
    );
};
const named = (points: readonly Point[], metric: string): Point[] => points.filter((point) => point.metric === metric && !(point.sum !== undefined && point.value === 0));

const captures: OwnSdkTelemetryCapture[] = [];
const unregisters: (() => void)[] = [];

/** This function registers what a program with its own SDK registers. */
const program = (): OwnSdkTelemetryCapture => {
  const made = captureTelemetry();
  captures.push(made);
  unregisters.push(made.register());
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  return made;
};

afterEach(async () => {
  for (const unregister of unregisters.splice(0)) unregister();
  context.disable();
  propagation.disable();
  for (const made of captures.splice(0)) await made.shutdown();
});

const KNOBS = { server_idle_close: { value: 65, unit: "s" }, server_idle_sweep_interval: { value: 1, unit: "s" }, server_retry_after: { value: 2, unit: "s" } } as const;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** This function runs the rig with an HTTP transport that has no telemetry option, and stops it after `use`. */
const edge = async (use: (server: FakeServer, r: Rig) => Promise<void>, options: RunOptions = {}, callContext?: false): Promise<void> => {
  const r = rig();
  const server = new FakeServer();
  const transport = httpTransport(server.asServer, KNOBS, { listen: { port: 8080 }, clock: r.clock, callContext });
  transport.mount(handle("api", "GET /things", () => ["a"]));
  transport.mount(handle("shop", (req) => ((req.url ?? "").startsWith("/orders/") ? `${req.method ?? "GET"} ${req.url ?? ""}` : null), () => "an order"));
  r.svc.controller("shop").requires("db").pattern("GET /orders/:id", { read: { idempotent: true } });
  r.svc.server("edge", transport.knobs, transport);
  const life = await run(r, () => {}, options);
  await use(server, r);
  await tick();
  const stopped = life.shutdown();
  let ended = false;
  void stopped.finally(() => (ended = true));
  // the events of the fake sockets come on the next tick, thus each step of the clock lets them come
  for (let step = 0; step < 400 && !ended; step += 1) {
    await r.clock.advance(50);
    await tick();
  }
  expect(await life.done).toBe(0);
};

describe("the HTTP metrics of run() with no code", () => {
  it("record each request with its method, its status and the route that the controller declares", async () => {
    const telemetry = program();
    await edge(async (server) => {
      await server.request("/things?page=2", "GET", {});
      await server.request("/orders/17", "GET", {});
      await server.request("/orders/18", "GET", {});
      await server.request("/nothing/here", "GET", {});
    });
    const points = named(await collect(telemetry), "http.server.request.duration");
    const rows = points.map((point) => [point.attributes["http.request.method"], point.attributes["http.route"], point.attributes["http.response.status_code"], point.value]);
    // the two orders are one series: the pattern is the route, and the path is not
    expect(rows).toEqual([
      ["GET", "/things", 200, 1],
      ["GET", "/orders/:id", 200, 2],
      ["GET", undefined, 404, 1],
    ]);
    expect(points.every((point) => point.unit === "s")).toBe(true);
    const spans = (await telemetry.spans()).filter((span) => span.attributes["url.path"] === "/orders/17");
    expect(spans.map((span) => [span.name, span.attributes["http.route"]])).toEqual([["GET /orders/:id", "/orders/:id"]]);
  });

  it.each([
    ["no host with no allow-list", undefined, false],
    ["a host of the allow-list", (call: { readonly host: string }) => call.host === "orders.test", true],
    ["no other host", (call: { readonly host: string }) => call.host === "stock.test", false],
  ])("record each call of an HTTP client that is a dependency, and send the trace to %s", async (_, propagateTo, sends) => {
    const telemetry = program();
    const r = rig();
    const remote = fakeServer(r.clock);
    remote.answer(() => ({ status: 200, body: "ok" }));
    const client = httpClient(
      "orders",
      { host: "orders.test", port: 80, system: "systems.component.http", pool: { max: 2 }, knobs: HTTP_CLIENT_STARTING_KNOBS },
      { clock: r.clock, dial: async () => {}, create: remote.create },
    );
    r.svc.dependency(client.name, client.declaration, client.handle);
    const life = await run(r, () => {}, { telemetry: { propagateTo } });
    const caller = rootScope({ name: "caller", clock: r.clock, timeout: 1000 });
    await runScope(caller, () => client.request({ method: "GET", path: "/orders/17" }));
    const sent = remote.calls.at(-1)?.headers ?? {};
    expect(["traceparent" in sent, "timeout-ms" in sent]).toEqual([sends, sends]);
    await caller.close();
    void life.shutdown();
    expect(await exited(r, life)).toBe(0);
    const points = named(await collect(telemetry), "http.client.request.duration").filter((point) => point.attributes["http.request.method"] === "GET");
    expect(points.map((point) => [point.attributes["server.address"], point.attributes["http.response.status_code"], point.value])).toEqual([["orders.test", 200, 1]]);
  });

  it("record nothing for a transport that refuses its call context", async () => {
    const telemetry = program();
    await edge(async (server) => void (await server.request("/things", "GET", {})), {}, false);
    expect(named(await collect(telemetry), "http.server.request.duration")).toEqual([]);
  });

  it("record nothing with the telemetry off", async () => {
    const telemetry = program();
    await edge(async (server) => void (await server.request("/things", "GET", {})), { telemetry: false });
    expect(await collect(telemetry)).toEqual([]);
    expect(await telemetry.spans()).toEqual([]);
  });
});

describe("templateOf", () => {
  it("gives the path of a declared route, and nothing for a route with no path", () => {
    expect(["GET /orders/:id", "/orders", "*", "orders.get", null].map(templateOf)).toEqual(["/orders/:id", "/orders", null, null, null]);
  });
});

describe("the pool metrics of run() with no code", () => {
  it("give the queue, the wait, the active jobs and the time of a worker pool", async () => {
    const telemetry = program();
    const r = rig();
    const life = await run(r, () => {});
    const clock = fakeClock();
    const jobs = new Channel<number>(10);
    const seen: number[] = [];
    // three jobs of 100 ms on one worker: the waits are 0, 100 and 200 ms
    const results = workerPool(
      jobs,
      async (job) => {
        await new Promise<void>((resolve) => void clock.after(100, resolve));
        if (job === 2) throw new RangeError("a bad job");
        return job;
      },
      { name: "pages", clock, onError: () => {} },
    );
    void (async () => {
      for await (const result of results) seen.push(result);
    })();
    for (const job of [1, 2, 3]) await jobs.send(job);
    await tick();
    const during = await collect(telemetry);
    expect(named(during, "pool.queue.length")).toMatchObject([{ attributes: { "pool.name": "pages" }, value: 2, unit: "{job}" }]);
    expect(named(during, "pool.jobs.active")).toMatchObject([{ attributes: { "pool.name": "pages" }, value: 1 }]);
    expect(named(during, "pool.size")).toMatchObject([{ attributes: { "pool.name": "pages" }, value: 1 }]);
    for (let at = 0; at < 3; at += 1) {
      await clock.advance(100);
      await tick();
    }
    jobs.close();
    await tick();
    const after = await collect(telemetry);
    expect(seen).toEqual([1, 3]);
    const [wait] = named(after, "pool.wait.duration");
    expect(wait).toMatchObject({ attributes: { "pool.name": "pages" }, value: 3, unit: "s" });
    expect(wait?.sum).toBeCloseTo(0.3, 9);
    expect(named(after, "pool.job.duration").map((point) => [point.attributes["pool.job.outcome"], point.attributes["error.type"], point.value])).toEqual([
      ["done", undefined, 2],
      ["failed", "RangeError", 1],
    ]);
    // the pool ended, thus no gauge has its name
    expect(named(after, "pool.size")).toEqual([]);
    void life.shutdown();
    expect(await exited(r, life)).toBe(0);
    expect(runnerMetrics()).toBeUndefined();
  });

  it("give each job of a consumer, with the name of the consumer and the count that its queue tells", async () => {
    const telemetry = program();
    const r = rig();
    const left = ["a", "b", "c"];
    let during: Point[] = [];
    const drain = queueDrain<string>(
      {
        queue_poll_interval: { value: 1, unit: "s" },
        unit_processing_time: { value: 1, unit: "s" },
        retry_base: { value: 1, unit: "s" },
        retry_cap: { value: 1, unit: "s" },
        close_bound: { value: 1, unit: "s" },
        concurrency: { value: 1, unit: "count" },
      },
      {
        clock: r.clock,
        source: () => left.shift() ?? null,
        waiting: () => left.length,
        waited: (job) => (job === "c" ? undefined : 250),
        settle: { ack: () => {}, requeue: () => {}, reject: () => {}, delivery: () => 2 },
        redelivery: redeliverOnce("reject"),
        handle: async (job) => {
          if (job === "a") during = await collect(telemetry);
          if (job === "b") throw new TypeError("a bad job");
        },
      },
    );
    r.svc.consumer("mail", drain.knobs, drain);
    const life = await run(r, () => {});
    await r.clock.advance(1);
    for (let at = 0; at < 20 && left.length > 0; at += 1) await tick();
    await tick();
    void life.shutdown();
    expect(await exited(r, life)).toBe(0);
    expect(named(during, "pool.queue.length")).toMatchObject([{ attributes: { "pool.name": "mail" }, value: 2 }]);
    expect(named(during, "pool.jobs.active")).toMatchObject([{ attributes: { "pool.name": "mail" }, value: 1 }]);
    const after = await collect(telemetry);
    expect(named(after, "pool.wait.duration")).toMatchObject([{ attributes: { "pool.name": "mail" }, value: 2, sum: 0.5 }]);
    expect(named(after, "pool.job.duration").map((point) => [point.attributes["pool.job.outcome"], point.attributes["error.type"], point.value])).toEqual([
      ["done", undefined, 2],
      ["failed", "TypeError", 1],
    ]);
  });

  it("count each start again of a program of a group, with its cause", async () => {
    const telemetry = program();
    const r = rig();
    const life = await run(r, () => {});
    const host = fakeHost();
    const group = superviseGroup(
      { name: "demo", stateDir: "/state", programs: [{ name: "db", program: "/bin/db", restart: { backoff: { base: 1000, factor: 2, cap: 8000, jitter: { kind: "none" } }, resetAfter: { value: 5, unit: "s" } } }] },
      host.ports,
    );
    group.start();
    await host.settle();
    host.children.at(-1)?.exit(1);
    await host.settle();
    await host.clock.advance(1000);
    await host.settle();
    expect(group.states()[0]?.restarts).toBe(1);
    expect(named(await collect(telemetry), "service.part.restarts")).toMatchObject([
      { attributes: { "service.part.group": "demo", "service.part.name": "db", "service.part.restart.cause": "exit" }, value: 1, unit: "{restart}" },
    ]);
    const stop = group.stop();
    await host.clock.advance(60_000);
    await stop;
    void life.shutdown();
    expect(await exited(r, life)).toBe(0);
  });
});

describe("a worker pool with its own metrics", () => {
  it("gives the wait and the time of each job on its clock, for each count of workers", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 12 }), async (workers, times) => {
        const clock = fakeClock();
        const ends: PoolJob[] = [];
        const jobs = new Channel<number>(times.length);
        const results = workerPool(jobs, (time) => new Promise<number>((resolve) => void clock.after(time, () => resolve(time))), {
          workers,
          clock,
          bufferSize: times.length,
          metrics: { job: (_pool, job) => void ends.push(job) },
        });
        for (const time of times) await jobs.send(time);
        jobs.close();
        for (let at = 0; at < times.reduce((a, b) => a + b, 0) && !results.isClosed; at += 1) {
          await clock.advance(1);
          await tick();
        }
        // the model: each job goes to the worker that is free first
        const free = Array.from({ length: workers }, () => 0);
        const waits = times.map((time) => {
          const worker = free.indexOf(Math.min(...free));
          const start = free[worker]!;
          free[worker] = start + time;
          return start;
        });
        expect(ends).toHaveLength(times.length);
        expect(ends.map((end) => end.took).sort((a, b) => a - b)).toEqual([...times].sort((a, b) => a - b));
        expect(ends.map((end) => end.waited!).sort((a, b) => a - b)).toEqual([...waits].sort((a, b) => a - b));
      }),
      { numRuns: 25, seed: seedOf("runner-calls/pool") },
    );
  });
});

describe("the loaders of the runner", () => {
  const broken = (): never => {
    throw new TypeError("a broken package");
  };
  it("give nothing and do not throw when the telemetry is off or a package does not load", () => {
    for (const make of [runnerCallContext, runnerPoolMetrics]) {
      expect(make("off", broken)).toBeUndefined();
      expect(make("no otel-ts", broken)).toBeUndefined();
      expect(make("owned", null)).toBeUndefined();
      expect(make("owned", broken)).toBeUndefined();
    }
  });
});
