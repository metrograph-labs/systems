// The spans of the entry `/otel`: a SERVER span for each request of the HTTP transport, a CLIENT span for each call
// of the HTTP and gRPC clients, and a span in a new trace for each round of a loop. Each test is a probe of one class of bug: a
// span that does not join its parent, a call that does not send the trace of its span, a failure that is not an
// error, or a round that is a child of its cause.

import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, propagation, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GRPC_CLIENT_STARTING_KNOBS, grpcClient, type GrpcClientOptions, grpcOperations } from "./grpc.ts";
import { type FakeGrpcAnswer, fakeGrpcServer } from "./grpc/fake.ts";
import { HTTP_CLIENT_STARTING_KNOBS, httpClient } from "./http-client.ts";
import { fakeServer } from "./http-client/fake.ts";
import { httpTransport } from "./http.ts";
import { FakeServer } from "./http/fake-server.ts";
import { loop, type Round } from "./loop.ts";
import { base, ms } from "./loop-rig.ts";
import { currentScope, tracedCallContext, tracedRound } from "./otel.ts";
import { rootScope } from "./scope.ts";
import { detachedLifecycle, fakeClock } from "./testing.ts";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;

const capture = captureTelemetry();
const tracer = capture.tracerProvider.getTracer("test");
const calls = tracedCallContext({ tracer });

beforeEach(async () => {
  // what a program registers, for example with startNodeTelemetry() of @mark1russell7/otel-ts/node
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  await capture.reset();
});

afterEach(() => {
  context.disable();
  propagation.disable();
});

const named = async (name: string): Promise<ReadableSpan[]> => (await capture.spans()).filter((span) => span.name === name);
const parentOf = (span: ReadableSpan | undefined): string | undefined => span?.parentSpanContext?.spanId;
const traceparentOf = (span: ReadableSpan): string => `00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`;

describe("the SERVER span of the HTTP transport", () => {
  const serve = async (status: number, headers: Record<string, string>): Promise<ReadableSpan> => {
    const server = new FakeServer();
    const clock = fakeClock();
    const transport = httpTransport(
      server.asServer,
      { server_idle_close: { value: 65, unit: "s" }, server_idle_sweep_interval: { value: 1, unit: "s" }, server_retry_after: { value: 2, unit: "s" } },
      { listen: { port: 8080 }, clock, callContext: calls },
    );
    await transport.start(new AbortController().signal, detachedLifecycle(clock));
    transport.mount((_req, res) => {
      // a span of the handler is a child of the SERVER span
      tracer.startSpan("handler work").end();
      res.statusCode = status;
      res.end("ok");
      return true;
    });
    await server.request("/items/7?q=secret", "GET", headers);
    const [span] = await named("GET");
    expect(span).toBeDefined();
    return span!;
  };

  it("joins the trace of the caller, and is the parent of each span of the handler", async () => {
    const span = await serve(200, { traceparent: TRACEPARENT });
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.spanContext().traceId).toBe(TRACE);
    expect(parentOf(span)).toBe(CALLER);
    expect(span.attributes).toMatchObject({ "http.request.method": "GET", "url.path": "/items/7", "http.response.status_code": 200 });
    expect(JSON.stringify(span.attributes)).not.toContain("secret");
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    const [work] = await named("handler work");
    expect(parentOf(work)).toBe(span.spanContext().spanId);
  });

  it("starts a new trace for a request with no trace, and sets ERROR for a status of 500 or more", async () => {
    const span = await serve(503, {});
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["error.type"]).toBe("503");
  });
});

describe("the CLIENT span of the HTTP client", () => {
  const clientOf = async (status: number, propagateTo?: () => boolean) => {
    const clock = fakeClock(1000);
    const server = fakeServer(clock);
    server.answer(() => ({ status, body: "ok" }));
    const client = httpClient(
      "api",
      { host: "api", port: 8080, system: "systems.component.http", knobs: HTTP_CLIENT_STARTING_KNOBS, pool: { max: 1 }, operations: {} },
      { clock, dial: async () => {}, create: server.create, callContext: propagateTo === undefined ? calls : tracedCallContext({ tracer, propagateTo }) },
    );
    await client.handle.connect(new AbortController().signal);
    await capture.reset();
    return { client, server };
  };

  it("is a child of the active span, and sends a traceparent that names it", async () => {
    const { client, server } = await clientOf(200);
    await tracer.startActiveSpan("caller", async (caller) => {
      await client.request({ method: "GET", path: "/b?token=t1" });
      caller.end();
    });
    const [span] = await named("GET");
    const [caller] = await named("caller");
    expect(span?.kind).toBe(SpanKind.CLIENT);
    expect(parentOf(span)).toBe(caller?.spanContext().spanId);
    expect(server.calls.at(-1)?.headers["traceparent"]).toBe(traceparentOf(span!));
    expect(span?.attributes).toMatchObject({ "http.request.method": "GET", "server.address": "api", "server.port": 8080, "http.response.status_code": 200, "url.full": "http://api:8080/b?token=REDACTED" });
    expect(span?.status.code).toBe(SpanStatusCode.UNSET);
    await client.handle.close();
  });

  it("sends no trace to a host that propagateTo refuses, and still has its span, with ERROR for a status of 400 or more", async () => {
    const { client, server } = await clientOf(404, () => false);
    await client.request({ method: "GET", path: "/c" });
    expect(server.calls.at(-1)?.headers["traceparent"]).toBeUndefined();
    const [span] = await named("GET");
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes["error.type"]).toBe("404");
    await client.handle.close();
  });

  it("ends one time, with the outcome of a call with no response", async () => {
    const span = calls.call!(undefined, { method: "POST", path: "/d", host: "api", port: 8080 });
    span.end({ errorType: "indeterminate", error: "the socket closed", attempts: 2 });
    span.end({ status: 200, attempts: 1 });
    const spans = await named("POST");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.status).toEqual({ code: SpanStatusCode.ERROR, message: "the socket closed" });
    expect(spans[0]?.attributes).toMatchObject({ "error.type": "indeterminate", "http.request.resend_count": 1 });
  });
});

describe("the CLIENT span of the gRPC client", () => {
  const METHOD = "/kv.KV/Get";
  const clientOf = async (callContext: GrpcClientOptions["callContext"] = calls) => {
    const clock = fakeClock(1000);
    const server = fakeGrpcServer(clock);
    const client = grpcClient(
      "rpc",
      {
        host: "rpc",
        port: 50051,
        system: "systems.component.grpc",
        knobs: GRPC_CLIENT_STARTING_KNOBS,
        keepaliveWithoutCalls: false,
        operations: grpcOperations({ [METHOD]: "NO_SIDE_EFFECTS" }),
      },
      { clock, dial: async () => {}, create: server.create, callContext },
    );
    await client.handle.connect(new AbortController().signal);
    await capture.reset();
    return { client, server, clock };
  };
  const clientSpans = async (): Promise<ReadableSpan[]> => (await capture.spans()).filter((span) => span.kind === SpanKind.CLIENT);

  it("is a child of the active span, has the names of the conventions, and sends a traceparent that names it", async () => {
    const { client, server } = await clientOf();
    await tracer.startActiveSpan("caller", async (caller) => {
      expect(await client.call(METHOD, Buffer.from("k"))).toMatchObject({ outcome: "ok" });
      caller.end();
    });
    const [span, ...more] = await clientSpans();
    const [caller] = await named("caller");
    expect(more).toEqual([]);
    expect(span?.name).toBe("kv.KV/Get");
    expect(parentOf(span)).toBe(caller?.spanContext().spanId);
    expect(server.latest().calls.at(-1)?.metadata["traceparent"]).toBe(traceparentOf(span!));
    expect(span?.attributes).toEqual({ "rpc.system.name": "grpc", "rpc.method": "kv.KV/Get", "server.address": "rpc", "server.port": 50051, "rpc.status_code": "OK" });
    expect(span?.status.code).toBe(SpanStatusCode.UNSET);
    await client.handle.close();
  });

  it("is a child of the span of the active scope, and the metadata of a call wins over its headers", async () => {
    const { client, server } = await clientOf();
    const scope = rootScope({ name: "svc", kind: "service", clock: fakeClock() }).entry("request", "GET /a", {
      trace: calls.trace({ traceparent: TRACEPARENT }, false),
      identity: undefined,
      timeout: undefined,
    });
    await calls.run(scope, () => client.call(METHOD, Buffer.from("k"), { metadata: { traceparent: "mine", tenant: "acme" } }));
    const [span] = await clientSpans();
    expect(span?.spanContext().traceId).toBe(TRACE);
    expect(parentOf(span)).toBe(CALLER);
    expect(server.latest().calls.at(-1)?.metadata).toEqual({ traceparent: "mine", tenant: "acme" });
    await client.handle.close();
  });

  it("sends no trace to a host that propagateTo refuses, and still has its span", async () => {
    const asked: unknown[] = [];
    const { client, server } = await clientOf(tracedCallContext({ tracer, propagateTo: (call) => asked.push([call.method, call.path, call.host, call.port]) < 0 }));
    await client.call(METHOD, Buffer.from("k"));
    expect(server.latest().calls.at(-1)?.metadata).toEqual({});
    expect(new Set(asked.map(String))).toEqual(new Set([`POST,${METHOD},rpc,50051`]));
    expect(await clientSpans()).toHaveLength(1);
    await client.handle.close();
  });

  it("sets ERROR with the name of the status code for each status other than OK", async () => {
    const { client, server } = await clientOf();
    server.answer = (): FakeGrpcAnswer => ({ code: 5, details: "no such key" });
    expect(await client.call(METHOD, Buffer.from("k"))).toMatchObject({ outcome: "error" });
    const [span] = await clientSpans();
    expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: "NOT_FOUND: no such key" });
    expect(span?.attributes).toMatchObject({ "rpc.status_code": "NOT_FOUND", "error.type": "NOT_FOUND" });
    await client.handle.close();
  });

  it("has one span over the two tries of a call, with the status of the last one", async () => {
    const { client, server } = await clientOf();
    const answers: FakeGrpcAnswer[] = [{ code: 13, details: "the stream broke" }, Buffer.from("v")];
    server.answer = () => answers.shift() ?? null;
    expect(await client.call(METHOD, Buffer.from("k"))).toMatchObject({ outcome: "ok", attempts: 2 });
    const spans = await clientSpans();
    expect(spans.map((span) => [span.attributes["rpc.status_code"], span.attributes["error.type"], span.status.code])).toEqual([["OK", undefined, SpanStatusCode.UNSET]]);
    expect(server.latest().calls.map((call) => call.metadata["traceparent"])).toEqual([traceparentOf(spans[0]!), traceparentOf(spans[0]!)]);
    await client.handle.close();
  });

  it("has no status code for a call that did not leave the client, and its outcome is the type of the error", async () => {
    const { client } = await clientOf();
    await client.handle.close();
    expect(await client.call(METHOD, Buffer.from("k"), { reissue: false })).toMatchObject({ outcome: "error" });
    const [span] = await clientSpans();
    expect(span?.attributes).not.toHaveProperty(["rpc.status_code"]);
    expect(span?.attributes["error.type"]).toBe("error");
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
  });

  it("gives _OTHER for a method that the operations do not name, with the name of the call in rpc.method_original", async () => {
    const { client } = await clientOf();
    await client.call("/kv.KV/Unknown", Buffer.from("k"));
    // a name of Object.prototype is not a declared method
    await client.call("toString", Buffer.from("k"));
    const spans = await clientSpans();
    expect(spans.map((span) => [span.name, span.attributes["rpc.method"], span.attributes["rpc.method_original"]])).toEqual([
      ["grpc", "_OTHER", "kv.KV/Unknown"],
      ["grpc", "_OTHER", "toString"],
    ]);
    await client.handle.close();
  });

  it("ends one time", async () => {
    const span = calls.rpc!(undefined, { method: "POST", path: METHOD, host: "rpc", port: 50051, declared: true });
    span.end({ errorType: "indeterminate", error: "the caller abandoned the call" });
    span.end({ code: "OK" });
    const spans = await clientSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.status).toEqual({ code: SpanStatusCode.ERROR, message: "the caller abandoned the call" });
    expect(spans[0]?.attributes["error.type"]).toBe("indeterminate");
  });

  it("makes no span with a call context that has no rpc, and sends the headers of that context", async () => {
    const { rpc: _rpc, ...older } = calls;
    const { client, server } = await clientOf(older);
    await tracer.startActiveSpan("caller", async (caller) => {
      await client.call(METHOD, Buffer.from("k"));
      expect(server.latest().calls.at(-1)?.metadata["traceparent"]).toBe(`00-${caller.spanContext().traceId}-${caller.spanContext().spanId}-01`);
      caller.end();
    });
    expect(await clientSpans()).toEqual([]);
    await client.handle.close();
  });
});

describe("the span of each round of a loop (tracedRound)", () => {
  /** This function starts a loop on the test clock for three rounds. The span `service start` is active when the loop is made. */
  const run = async (round: Round, timeout?: number): Promise<{ readonly start: ReadableSpan; readonly rounds: ReadableSpan[] }> => {
    const clock = fakeClock();
    const handle = tracer.startActiveSpan("service start", (start) => {
      const made = loop(base(timeout === undefined ? {} : { timeout: ms(timeout) }), tracedRound("feed", round, { tracer }), { name: "feed", clock });
      start.end();
      return made;
    });
    handle.start();
    await clock.advance(250);
    await handle.stop();
    const [start] = await named("service start");
    return { start: start!, rounds: await named("feed round") };
  };

  it("starts a new trace for each round, with one link to its cause, and holds the work of the round as children", async () => {
    const outbound: Record<string, string>[] = [];
    const { start, rounds } = await run(async (rc) => {
      expect(currentScope()).toBe(rc.scope);
      await Promise.resolve();
      tracer.startSpan("job").end();
      const span = calls.call!(currentScope(), { method: "GET", path: "/feed", host: "api", port: 8080 });
      outbound.push(span.headers);
      span.end({ status: 200, attempts: 1 });
    });
    expect(rounds).toHaveLength(3);
    for (const round of rounds) {
      expect(round.parentSpanContext).toBeUndefined();
      expect(round.spanContext().traceId).not.toBe(start.spanContext().traceId);
      expect(round.links.map((link) => link.context.spanId)).toEqual([start.spanContext().spanId]);
      expect(round.attributes).toMatchObject({ "loop.name": "feed", "loop.lane": 0 });
      expect(round.status.code).toBe(SpanStatusCode.UNSET);
    }
    expect(rounds.map((round) => round.attributes["loop.round"])).toEqual([1, 2, 3]);
    const jobs = await named("job");
    expect(jobs.map(parentOf)).toEqual(rounds.map((round) => round.spanContext().spanId));
    const clients = await named("GET");
    expect(clients.map(parentOf)).toEqual(rounds.map((round) => round.spanContext().spanId));
    expect(outbound.map((headers) => headers["traceparent"])).toEqual(clients.map(traceparentOf));
  });

  it("sets ERROR with error.type for a round that throws, rejects or ends after its timeout", async () => {
    class FeedDown extends Error {}
    const thrown = await run((rc) => {
      if (rc.round === 1) throw new FeedDown("down");
      if (rc.round === 2) return Promise.reject(new Error("no"));
      return undefined;
    });
    expect(thrown.rounds.map((round) => [round.status.code, round.attributes["error.type"]])).toEqual([
      [SpanStatusCode.ERROR, "FeedDown"],
      [SpanStatusCode.ERROR, "Error"],
      [SpanStatusCode.UNSET, undefined],
    ]);
    await capture.reset();
    // the round ignores the abort of its scope, and ends after its timeout
    const late = await run((rc) => new Promise<void>((resolve) => rc.scope.clock.after(80, () => resolve())), 50);
    expect(late.rounds.length).toBeGreaterThan(0);
    expect(late.rounds[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(late.rounds[0]?.attributes["error.type"]).toBe("timeout");
  });

  it("makes no span and only runs the round with no SDK", async () => {
    const plain = tracedRound("plain", () => "more");
    const scope = rootScope({ name: "svc", kind: "service", clock: fakeClock() }).entry("round", "plain.1", { timeout: undefined, trace: undefined, identity: undefined });
    // a round with a value and no promise keeps its value, and gives no promise to the loop
    expect(plain({ scope, signal: scope.signal, lane: 0, round: 1, planned: 0, failures: 0, reset: () => {} })).toBe("more");
  });
});
