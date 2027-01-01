// The spans of the work that no request starts (the start of the service, the rounds of a worker, the jobs of a consumer),
// on the test clock and with the capture of rigor-testkit. No test gives a call context to a part, unless it says so. Each
// test is a probe of one class of bug: a tick inside the trace of its cause, a job that is no child of its span, a call
// that loses the trace of its job, and a failure that no span shows.

import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HTTP_CLIENT_STARTING_KNOBS, httpClient } from "./http-client.ts";
import { fakeServer } from "./http-client/fake.ts";
import { type QueueDrainOptions, queueDrain, redeliverOnce, workerLoop, type WorkerLoopOptions } from "./index.ts";
import type { RunOptions } from "./lifecycle.ts";
import { callContext, currentScope, traceOf } from "./otel.ts";
import { exited, type Rig, rig, run } from "./rig.ts";

const TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
const s = (value: number) => ({ value, unit: "s" });
const WORKER = { worker_sleep: s(10), unit_processing_time: s(5), retry_base: s(1), retry_cap: s(1), close_bound: s(1), concurrency: { value: 1, unit: "count" } };
const QUEUE = { queue_poll_interval: s(1), unit_processing_time: s(5), retry_base: s(1), retry_cap: s(1), close_bound: s(1), concurrency: { value: 1, unit: "count" } };

let capture: OwnSdkTelemetryCapture;
let unregister: () => void;
beforeEach(() => {
  capture = captureTelemetry();
  unregister = capture.register();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
});
afterEach(async () => {
  unregister();
  context.disable();
  propagation.disable();
  await capture.shutdown();
});

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const named = async (name: string) => (await capture.spans()).filter((span) => span.name === name);

/** This function runs the rig with more parts, moves the clock by `seconds`, and stops it. */
const service = async (prepare: (r: Rig) => void, seconds: number, options: RunOptions = {}): Promise<void> => {
  const r = rig();
  prepare(r);
  const life = await run(r, () => {}, options);
  for (let at = 0; at < seconds; at += 1) {
    await r.clock.advance(1000);
    await tick();
  }
  void life.shutdown();
  await exited(r, life);
};
const worker = (r: Rig, iteration: WorkerLoopOptions<undefined>["iteration"], options: Partial<WorkerLoopOptions<undefined>> = {}): void => {
  const loop = workerLoop(WORKER, { clock: r.clock, random: () => 0, iteration, ...options });
  r.svc.worker("sweep", loop.knobs, loop);
};
const consumer = (r: Rig, jobs: string[], handle: QueueDrainOptions<string>["handle"], options: Partial<QueueDrainOptions<string>> = {}): void => {
  const drain = queueDrain<string>(QUEUE, {
    clock: r.clock,
    source: () => jobs.shift() ?? null,
    settle: { ack: () => {}, requeue: () => {}, reject: () => {}, delivery: () => 1 },
    redelivery: redeliverOnce("reject"),
    handle,
    ...options,
  });
  r.svc.consumer("mail", drain.knobs, drain);
};

describe("the span of the start of a service", () => {
  it("is a root span that ends with the startup, and is not active in the startup", async () => {
    const active: unknown[] = [];
    await service((r) => worker(r, () => {}, { setup: () => void active.push(trace.getActiveSpan()) }), 0);
    const spans = await named("svc start");
    expect(spans.map((span) => [span.parentSpanContext, span.kind, span.status.code])).toEqual([[undefined, SpanKind.INTERNAL, SpanStatusCode.UNSET]]);
    expect(active).toEqual([undefined]);
  });

  it("has the status ERROR when the startup fails", async () => {
    const r = rig({ failConnect: "db" });
    await exited(r, await run(r));
    await tick();
    const [span] = await named("svc start");
    expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: "the startup failed: db refused the connection" });
  });
});

describe("the span of each round of a worker", () => {
  it("is a root span with one link, to the start of the service, and each span of its work is a child", async () => {
    await service((r) => worker(r, async () => {
      await tick();
      trace.getTracer("app").startSpan("step").end();
    }), 25);
    const [start] = await named("svc start");
    const rounds = await named("sweep round");
    expect(rounds.length).toBeGreaterThanOrEqual(2);
    expect(new Set([start, ...rounds].map((span) => span?.spanContext().traceId)).size).toBe(rounds.length + 1);
    for (const round of rounds) {
      expect(round.parentSpanContext).toBeUndefined();
      expect(round.links.map((link) => link.context.spanId)).toEqual([start?.spanContext().spanId]);
      expect(round.attributes).toMatchObject({ "loop.name": "sweep", "loop.lane": 0 });
    }
    const steps = await named("step");
    expect(steps.map((step) => step.parentSpanContext?.spanId)).toEqual(rounds.map((round) => round.spanContext().spanId));
  });

  it("has the class of the error for a call that passed its own timeout in a round that did not", async () => {
    await service((r) => worker(r, () => {
      throw new DOMException("The call is late.", "TimeoutError");
    }), 1);
    const [round] = await named("sweep round");
    expect([round?.status.code, round?.attributes["error.type"]]).toEqual([SpanStatusCode.ERROR, "DOMException"]);
  });

  it("has the status ERROR with the class of the error, or `timeout` after its bound", async () => {
    let round = 0;
    await service((r) => worker(r, (scope) => {
      round += 1;
      if (round === 1) throw new RangeError("a bad round");
      return new Promise<void>((_, reject) => scope.signal.addEventListener("abort", () => reject(scope.signal.reason)));
    }), 12);
    const rounds = await named("sweep round");
    expect(rounds.slice(0, 2).map((span) => [span.status.code, span.attributes["error.type"]])).toEqual([
      [SpanStatusCode.ERROR, "RangeError"],
      [SpanStatusCode.ERROR, "timeout"],
    ]);
  });
});

describe("the span of each job of a consumer", () => {
  it("is a root span with a link to the span that sent the message, and a call of the job sends its trace", async () => {
    let headers: Record<string, unknown> = {};
    let scoped = false;
    await service((r) => {
      const remote = fakeServer(r.clock);
      const client = httpClient(
        "orders",
        { host: "orders.test", port: 80, system: "systems.component.http", pool: { max: 1 }, knobs: HTTP_CLIENT_STARTING_KNOBS },
        { clock: r.clock, dial: async () => {}, create: remote.create },
      );
      r.svc.dependency(client.name, client.declaration, client.handle);
      consumer(r, ["a"], async (_, scope) => {
        scoped = currentScope() === scope;
        await client.request({ method: "GET", path: "/orders/1" });
        headers = remote.calls.at(-1)?.headers ?? {};
      }, { entry: () => ({ trace: traceOf({ traceparent: TRACEPARENT }, false), identity: undefined }) });
    }, 3, { telemetry: { propagateTo: () => true } });
    const [job] = await named("mail job");
    expect(job).toMatchObject({ kind: SpanKind.CONSUMER, parentSpanContext: undefined, attributes: { "pool.name": "mail", "pool.job.delivery": 1, "pool.job.outcome": "done" } });
    expect(job?.links.map((link) => link.context.spanId)).toEqual(["b7ad6b7169203331"]);
    const call = (await named("GET")).find((span) => span.parentSpanContext?.spanId === job?.spanContext().spanId);
    expect(headers["traceparent"]).toBe(`00-${job?.spanContext().traceId}-${call?.spanContext().spanId}-01`);
    expect(scoped).toBe(true);
  });

  it("has a link to the start of the service for a message with no trace, and the status ERROR for a failed job", async () => {
    await service((r) => consumer(r, ["a"], () => {
      throw new TypeError("a bad job");
    }), 3);
    const [start] = await named("svc start");
    const [job] = await named("mail job");
    expect(job?.links.map((link) => link.context.spanId)).toEqual([start?.spanContext().spanId]);
    expect(job?.status).toEqual({ code: SpanStatusCode.ERROR, message: "a bad job" });
    expect(job?.attributes).toMatchObject({ "error.type": "TypeError", "pool.job.outcome": "failed" });
  });

  it("does not come with `callContext: false`, and the job then has the trace of its message", async () => {
    const given = traceOf({ traceparent: TRACEPARENT }, false);
    let seen: unknown;
    await service((r) => consumer(r, ["a"], (_, scope) => void (seen = scope.trace), { callContext: false, entry: () => ({ trace: given, identity: undefined }) }), 3);
    expect(await named("mail job")).toEqual([]);
    expect(seen).toBe(given);
  });
});

describe("the work of a call context with no trace of a cause", () => {
  it("gives a root span with no link, and ends it one time", async () => {
    await callContext.work!(undefined, { kind: "job", name: "alone", delivery: Number.POSITIVE_INFINITY }, async (_, end) => {
      end({ kind: "refused" });
      end({ kind: "done" });
    });
    const [span] = await named("alone job");
    expect(span?.links).toEqual([]);
    expect(span?.attributes).toEqual({ "pool.name": "alone", "pool.job.outcome": "refused", "error.type": "refused" });
  });
});
