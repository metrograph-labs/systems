// The metrics of the calls of the entry `/otel`: `http.server.request.duration` for each request of the HTTP transport,
// `http.client.request.duration` for each call of the HTTP client, and `rpc.client.call.duration` for each call of the gRPC client. Each test is a probe of one class of bug: a
// request with no point, a duration in the wrong unit, an attribute with a large set of values (the path), a failure
// with no `error.type`, or instruments that stay on the meter provider of the import.

import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { GRPC_CLIENT_STARTING_KNOBS, grpcClient, grpcOperations } from "./grpc.ts";
import { fakeGrpcServer } from "./grpc/fake.ts";
import { HTTP_CLIENT_STARTING_KNOBS, httpClient } from "./http-client.ts";
import { fakeServer } from "./http-client/fake.ts";
import { httpTransport } from "./http.ts";
import { FakeServer } from "./http/fake-server.ts";
import { HTTP_DURATION_BOUNDS, SERVICE_METER, tracedCallContext } from "./otel.ts";
import { detachedLifecycle, fakeClock } from "./testing.ts";

/** The runs of the property. A deeper run sets OTEL_METRICS_RUNS. */
const RUNS = Number(process.env["OTEL_METRICS_RUNS"] ?? 200);

interface Point {
  readonly metric: string;
  readonly unit: string;
  readonly scope: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly count: number;
  readonly sum: number;
  readonly boundaries: readonly number[];
}

interface RawPoint {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: { readonly count: number; readonly sum?: number; readonly buckets: { readonly boundaries: readonly number[] } };
}

/** This function collects the histogram points after the last collection (the reader of the capture uses the delta temporality). */
const collect = async (capture: OwnSdkTelemetryCapture): Promise<Point[]> => {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) =>
    scope.metrics.flatMap((metric) =>
      (metric.dataPoints as readonly RawPoint[])
        .filter((point) => point.value.count > 0)
        .map(
          (point): Point => ({
            metric: metric.descriptor.name,
            unit: metric.descriptor.unit,
            scope: scope.scope.name,
            attributes: point.attributes,
            count: point.value.count,
            sum: point.value.sum ?? 0,
            boundaries: point.value.buckets.boundaries,
          }),
        ),
    ),
  );
};

const captures: OwnSdkTelemetryCapture[] = [];
const unregisters: (() => void)[] = [];
const capture = (): OwnSdkTelemetryCapture => {
  const made = captureTelemetry();
  captures.push(made);
  return made;
};

afterEach(async () => {
  for (const unregister of unregisters.splice(0)) unregister();
  for (const made of captures.splice(0)) await made.shutdown();
});

/** A clock of the metrics that gives each time of a list in turn: the first call is the start, the second the end. */
const times = (...list: number[]): (() => number) => {
  const left = [...list];
  return () => left.shift() ?? Number.NaN;
};

const KNOBS = { server_idle_close: { value: 65, unit: "s" }, server_idle_sweep_interval: { value: 1, unit: "s" }, server_retry_after: { value: 2, unit: "s" } } as const;

describe("http.server.request.duration of the HTTP transport", () => {
  const serve = async (telemetry: OwnSdkTelemetryCapture, status: number, now: () => number): Promise<Point[]> => {
    const server = new FakeServer();
    const clock = fakeClock();
    const calls = tracedCallContext({ tracer: telemetry.tracerProvider.getTracer("test"), meter: telemetry.meterProvider.getMeter("test"), now });
    const transport = httpTransport(server.asServer, KNOBS, { listen: { port: 8080 }, clock, callContext: calls });
    await transport.start(new AbortController().signal, detachedLifecycle(clock));
    transport.mount((_req, res) => {
      res.statusCode = status;
      res.end("ok");
      return true;
    });
    await server.request("/items/7?q=secret", "GET", {});
    // the response closes on the next tick, as in Node, and the span and the point end at that close
    await new Promise((resolve) => setImmediate(resolve));
    return collect(telemetry);
  };

  it("records one point in seconds for each request, with the method, the status and no path", async () => {
    const telemetry = capture();
    const points = await serve(telemetry, 200, times(1000, 1250));
    expect(points).toHaveLength(1);
    const [point] = points;
    expect(point).toMatchObject({ metric: "http.server.request.duration", unit: "s", count: 1, boundaries: HTTP_DURATION_BOUNDS });
    expect(point?.sum).toBeCloseTo(0.25, 9);
    // the fake request has no httpVersion, thus the point has no network.protocol.version
    expect(point?.attributes).toEqual({ "http.request.method": "GET", "http.response.status_code": 200, "url.scheme": "http" });
    expect(JSON.stringify(point?.attributes)).not.toContain("/items");
  });

  it("gives error.type to a status of 500 or more", async () => {
    const telemetry = capture();
    const [point] = await serve(telemetry, 503, times(0, 10));
    expect(point?.attributes).toMatchObject({ "http.response.status_code": 503, "error.type": "503" });
  });
});

describe("rpc.client.call.duration of the gRPC client", () => {
  const call = async (telemetry: OwnSdkTelemetryCapture, method: string, status: number, now: () => number): Promise<Point[]> => {
    const clock = fakeClock(1000);
    const server = fakeGrpcServer(clock);
    if (status !== 0) server.answer = () => ({ code: status, details: "no" });
    const client = grpcClient(
      "rpc",
      {
        host: "rpc",
        port: 50051,
        system: "systems.component.grpc",
        knobs: GRPC_CLIENT_STARTING_KNOBS,
        keepaliveWithoutCalls: false,
        operations: grpcOperations({ "/kv.KV/Get": "IDEMPOTENCY_UNKNOWN" }),
      },
      { clock, dial: async () => {}, create: server.create, callContext: tracedCallContext({ tracer: telemetry.tracerProvider.getTracer("test"), meter: telemetry.meterProvider.getMeter("test"), now }) },
    );
    await client.handle.connect(new AbortController().signal);
    await client.call(method, Buffer.from("k"));
    await client.handle.close();
    return collect(telemetry);
  };

  it("records one point in seconds for each call, with the system, the method, the server and the status code", async () => {
    const points = await call(capture(), "/kv.KV/Get", 0, times(5000, 5040));
    expect(points).toHaveLength(1);
    const [point] = points;
    expect(point).toMatchObject({ metric: "rpc.client.call.duration", unit: "s", count: 1, boundaries: HTTP_DURATION_BOUNDS });
    expect(point?.sum).toBeCloseTo(0.04, 9);
    expect(point?.attributes).toEqual({ "rpc.system.name": "grpc", "rpc.method": "kv.KV/Get", "server.address": "rpc", "server.port": 50051, "rpc.status_code": "OK" });
  });

  it("gives error.type to a status other than OK, and the text of a method that is not declared to no point", async () => {
    const [point] = await call(capture(), "/kv.KV/user-7", 14, times(0, 1));
    expect(point?.attributes).toEqual({ "rpc.system.name": "grpc", "rpc.method": "_OTHER", "server.address": "rpc", "server.port": 50051, "rpc.status_code": "UNAVAILABLE", "error.type": "UNAVAILABLE" });
  });
});

describe("http.client.request.duration of the HTTP client", () => {
  const call = async (telemetry: OwnSdkTelemetryCapture, status: number, now: () => number): Promise<Point[]> => {
    const clock = fakeClock(1000);
    const server = fakeServer(clock);
    server.answer(() => ({ status, body: "ok" }));
    // the check of the connect is a call too: it gets the time 0, and its point goes before the call of the test
    let clockOf = (): number => 0;
    const calls = tracedCallContext({ tracer: telemetry.tracerProvider.getTracer("test"), meter: telemetry.meterProvider.getMeter("test"), now: () => clockOf() });
    const client = httpClient(
      "api",
      { host: "api", port: 8080, system: "systems.component.http", knobs: HTTP_CLIENT_STARTING_KNOBS, pool: { max: 1 }, operations: {} },
      { clock, dial: async () => {}, create: server.create, callContext: calls },
    );
    await client.handle.connect(new AbortController().signal);
    await collect(telemetry);
    clockOf = now;
    await client.request({ method: "GET", path: "/b?token=t1" });
    await client.handle.close();
    return collect(telemetry);
  };

  it("records one point in seconds for each call, with the method, the server and the status", async () => {
    const telemetry = capture();
    const points = await call(telemetry, 200, times(5000, 5040));
    expect(points).toHaveLength(1);
    const [point] = points;
    expect(point).toMatchObject({ metric: "http.client.request.duration", unit: "s", count: 1, boundaries: HTTP_DURATION_BOUNDS });
    expect(point?.sum).toBeCloseTo(0.04, 9);
    expect(point?.attributes).toEqual({ "http.request.method": "GET", "server.address": "api", "server.port": 8080, "http.response.status_code": 200, "url.scheme": "http" });
  });

  it("gives error.type to a status of 400 or more", async () => {
    const telemetry = capture();
    const [point] = await call(telemetry, 404, times(0, 1));
    expect(point?.attributes).toMatchObject({ "http.response.status_code": 404, "error.type": "404" });
  });
});

const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"] as const;

describe("the attributes of the two histograms", () => {
  it("keep a small set of values for each method, path and status, and error.type marks each failure", async () => {
    const telemetry = capture();
    const meter = telemetry.meterProvider.getMeter("property");
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constantFrom(...METHODS), fc.string({ minLength: 1, maxLength: 8 })),
        fc.webPath(),
        fc.option(fc.integer({ min: 100, max: 599 }), { nil: undefined }),
        fc.constantFrom("indeterminate", "failed"),
        async (method, path, status, errorType) => {
          const calls = tracedCallContext({ tracer: telemetry.tracerProvider.getTracer("property"), meter });
          calls.serve!(undefined, { method, path, protocol: "1.1" }).end(status);
          calls.call!(undefined, { method, path, host: "api", port: 80 }).end(status === undefined ? { errorType, attempts: 1 } : { status, attempts: 1 });
          const points = await collect(telemetry);
          const server = points.find((point) => point.metric === "http.server.request.duration");
          const client = points.find((point) => point.metric === "http.client.request.duration");
          const known = (METHODS as readonly string[]).includes(method) ? method : "_OTHER";
          const statusOf = status === undefined ? {} : { "http.response.status_code": status };
          expect(server?.attributes).toEqual({
            "http.request.method": known,
            "url.scheme": "http",
            "network.protocol.version": "1.1",
            ...statusOf,
            ...(status !== undefined && status >= 500 ? { "error.type": String(status) } : {}),
          });
          expect(client?.attributes).toEqual({
            "http.request.method": known,
            "server.address": "api",
            "server.port": 80,
            "url.scheme": "http",
            ...statusOf,
            ...(status === undefined ? { "error.type": errorType } : status >= 400 ? { "error.type": String(status) } : {}),
          });
          expect(server?.sum).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: RUNS, seed: seedOf("otel-metrics: attributes") },
    );
  });
});

describe("the meter of the two histograms", () => {
  it("is the meter SERVICE_METER of the global provider at the time of each call, also a provider of after the start", async () => {
    // the call context exists before each provider, as the constant callContext of the entry does
    const calls = tracedCallContext({ tracer: capture().tracerProvider.getTracer("test") });
    const first = capture();
    unregisters.push(first.register());
    calls.serve!(undefined, { method: "GET", path: "/" }).end(200);
    const points = await collect(first);
    expect(points.map((point) => [point.metric, point.scope])).toEqual([["http.server.request.duration", SERVICE_METER]]);
    unregisters.splice(0).forEach((unregister) => unregister());
    const second = capture();
    unregisters.push(second.register());
    calls.call!(undefined, { method: "GET", path: "/", host: "api", port: 80 }).end({ status: 200, attempts: 1 });
    expect((await collect(second)).map((point) => point.metric)).toEqual(["http.client.request.duration"]);
    expect(await collect(first)).toEqual([]);
  });

  it("records nothing with the option meter false, and the spans stay", async () => {
    const telemetry = capture();
    unregisters.push(telemetry.register());
    const calls = tracedCallContext({ tracer: telemetry.tracerProvider.getTracer("test"), meter: false });
    calls.serve!(undefined, { method: "GET", path: "/" }).end(200);
    expect(await collect(telemetry)).toEqual([]);
    expect((await telemetry.spans()).map((span) => span.name)).toEqual(["GET"]);
  });
});
