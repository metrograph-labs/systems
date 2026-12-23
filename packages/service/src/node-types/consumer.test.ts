import type { OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { afterEach, describe, expect, it } from "vitest";
import { GRAPH_FORMAT } from "../graph.ts";
import type { NodeType, RunGraphOptions, RunnableGraph } from "../graph-runner.ts";
import { checkGraph, defineType, runGraph, typeRegistry } from "../graph-runner.ts";
import type { RabbitClient } from "../rabbitmq.ts";
import { RABBIT_STARTING_KNOBS } from "../rabbitmq/starting.ts";
import { fakeBroker } from "../rabbitmq/fake.ts";
import type { FakeClock } from "../testing.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import { STARTING_POLL } from "../client/core.ts";
import { rabbitClientType } from "./clients.ts";
import type { RabbitConsumerHandle, RabbitMessageEvent } from "./consumer.ts";
import { rabbitConsumerType } from "./consumer.ts";

const captures: Array<() => Promise<void>> = [];
/** This function captures the telemetry of the program, with the global providers of the API, until the end of the test. */
const capture = (): OwnSdkTelemetryCapture => {
  const made = captureTelemetry();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const remove = made.register();
  captures.push(async () => {
    remove();
    await made.shutdown();
  });
  return made;
};
afterEach(async () => {
  for (const end of captures.splice(0)) await end();
  context.disable();
  propagation.disable();
});

const s = (value: number) => ({ value, unit: "s" }) as const;
type Job = RabbitMessageEvent & { readonly node: string; readonly deps: Readonly<Record<string, unknown>> };

/** A node type whose readiness check follows a switch. */
const switchType = (state: { up: boolean }): NodeType =>
  defineType({
    type: "switch",
    role: "resource",
    config: { type: "object", additionalProperties: false },
    create: () => state,
    checks: () => [{ name: "up", gates: "readiness", poll: { interval: s(1), jitter: 0, timeout: s(1) }, failAfter: 1, run: () => (state.up ? undefined : { outcome: "failed", reason: "off" }) as never }],
  }) as unknown as NodeType;

const graphOf = (config: Readonly<Record<string, unknown>> = {}): RunnableGraph =>
  ({
    format: GRAPH_FORMAT,
    name: "mail",
    nodes: [
      { id: "store", type: "switch" },
      { id: "broker", type: "rabbitmq-client", host: "rabbit", port: 5672, system: null, knobs: { ...RABBIT_STARTING_KNOBS, heartbeat_interval: s(1), retry_base: { value: 100, unit: "ms" }, retry_cap: { value: 400, unit: "ms" } }, checks: { poll: STARTING_POLL, steps: { "round-trip": "readiness" } } },
      { id: "letters", type: "rabbitmq-consumer", queue: "letters", prefetch: 2, timeout: s(5), onFailure: "reject", ...config, dependencies: { client: "broker", store: "store" } },
    ],
  }) as unknown as RunnableGraph;

const rig = async (handler: (job: Job, clock: FakeClock) => unknown = () => undefined, options: { readonly config?: Readonly<Record<string, unknown>>; readonly telemetry?: RunGraphOptions["telemetry"] } = {}) => {
  const clock = fakeClock(1000);
  const broker = fakeBroker(clock);
  broker.put("letters");
  const state = { up: true };
  const logger = testLogger();
  const seen: string[] = [];
  const run = runGraph(graphOf(options.config), {
    types: [switchType(state), rabbitClientType({ dial: async () => {}, create: broker.create }) as unknown as NodeType, rabbitConsumerType() as unknown as NodeType],
    handlers: {
      letters: ((job: Job) => {
        seen.push(`${job.message.content.toString("utf8")}#${job.delivery}`);
        return handler(job, clock);
      }) as never,
    },
    clock,
    random: () => 0.5,
    process: fakeProcess(),
    logger,
    telemetry: options.telemetry ?? false,
  });
  const pass = async (time: number): Promise<void> => {
    for (let left = time; left > 0; left -= 250) await clock.advance(Math.min(left, 250));
  };
  await pass(3000);
  const handle = (): RabbitConsumerHandle => run.value("letters") as RabbitConsumerHandle;
  return { run, clock, broker, state, logger, seen, pass, handle };
};

const sleep = (clock: FakeClock, time: number): Promise<void> => new Promise((resolve) => void clock.after(time, resolve));
const contents = (jobs: ReadonlyArray<{ readonly content: string }>): string[] => jobs.map(({ content }) => content);

describe("the node type rabbitmq-consumer (SYS-182)", () => {
  it("starts the handler for each message with its dependencies, and sends the ack after it", async () => {
    const { broker, pass, seen, handle, state } = await rig(async (job, clock) => {
      expect(job.deps["store"]).toBe(state);
      await sleep(clock, 1000);
    });
    expect(handle().state).toBe("consuming");
    broker.put("letters", "a", "b", "c");
    await pass(500);
    expect([seen, handle().inFlight, broker.settled]).toEqual([["a#1", "b#1"], 2, []]);
    await pass(2500);
    expect(broker.settled).toEqual(["a", "b", "c"].map((content) => ({ kind: "ack", content })));
  });

  it("asks for no message while its subgraph is not ready, and the broker keeps them", async () => {
    const { broker, pass, seen, handle, state } = await rig();
    state.up = false;
    await pass(2500);
    expect(handle().state).toBe("paused");
    broker.put("letters", "a", "b");
    await pass(5000);
    expect([seen, broker.queues.get("letters")!.length]).toEqual([[], 2]);
    state.up = true;
    await pass(3000);
    expect([seen, handle().state, broker.queues.get("letters")]).toEqual([["a#1", "b#1"], "consuming", []]);
  });

  it("waits for the messages in handlers at the drain, and starts no more", async () => {
    const { broker, pass, run, seen } = await rig((_job, clock) => sleep(clock, 2000));
    broker.put("letters", "a", "b", "c");
    await pass(500);
    const stopping = run.stop("test");
    await pass(6000);
    await stopping;
    expect(seen).toEqual(["a#1", "b#1"]);
    expect(broker.settled).toEqual([{ kind: "ack", content: "a" }, { kind: "ack", content: "b" }]);
    expect(contents(broker.queues.get("letters")!)).toEqual(["c"]);
  });

  it("puts a message back when the end of the drain cuts its handler, also after its second delivery", async () => {
    const { broker, pass, run } = await rig((job) => new Promise((_resolve, reject) => job.scope.signal.addEventListener("abort", () => reject(job.scope.signal.reason))), { config: { timeout: s(600) } });
    broker.put("letters", "a");
    await pass(500);
    broker.latest().reset();
    await pass(2000);
    const stopping = run.stop("test");
    await pass(60_000);
    await stopping;
    // a reject drops the message, or sends it to the dead letters: a stop of the process is no fault of the message
    expect(broker.settled.filter(({ kind }) => kind === "reject" || kind === "ack")).toEqual([]);
    expect(contents(broker.queues.get("letters")!)).toEqual(["a"]);
  });

  it("gives a failed message a second time, and then does the action of its config", async () => {
    for (const [onFailure, end] of [["reject", "reject"], ["ack", "ack"]] as const) {
      const { broker, pass, seen } = await rig(() => Promise.reject(new Error("no address")), { config: { onFailure } });
      broker.put("letters", "a");
      await pass(5000);
      expect(seen).toEqual(["a#1", "a#2"]);
      expect(broker.settled.map(({ kind }) => kind)).toEqual(["requeue", end]);
      expect(broker.queues.get("letters")).toEqual([]);
    }
  });

  it("aborts the handler of a message whose connection ended, and handles its second delivery", async () => {
    const aborted: string[] = [];
    const { broker, pass, seen, logger } = await rig(async (job, clock) => {
      await sleep(clock, 1000);
      if (!job.scope.signal.aborted) return;
      aborted.push(`${job.message.content.toString("utf8")}#${job.delivery}`);
      throw job.scope.signal.reason;
    });
    broker.put("letters", "a");
    await pass(500);
    broker.latest().reset();
    await pass(5000);
    expect([seen, aborted]).toEqual([["a#1", "a#2"], ["a#1"]]);
    expect(broker.settled).toEqual([{ kind: "ack", content: "a" }]);
    expect(logger.messages("info")).toContain("the channel of a message ended before its settle, and the broker gives the message again");
  });

  it("refuses a config with no prefetch, a prefetch of zero and another failure action", () => {
    const types = typeRegistry([switchType({ up: true }), rabbitClientType() as unknown as NodeType, rabbitConsumerType() as unknown as NodeType]);
    const handlers = ["letters"];
    expect(checkGraph(graphOf(), { types, handlers })).toEqual([]);
    for (const config of [{ prefetch: undefined }, { prefetch: 0 }, { onFailure: "drop" }]) {
      const graph = JSON.parse(JSON.stringify(graphOf(config))) as RunnableGraph;
      expect(checkGraph(graph, { types, handlers })).toHaveLength(1);
    }
  });

  it("gives one span and one duration for each message, with a link to the trace of its publish", async () => {
    const telemetry = capture();
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    const { broker, pass, run } = await rig((job) => (job.message.content.toString("utf8") === "bad" ? Promise.reject(new TypeError("bad")) : undefined), {
      telemetry: { env: {}, propagateTo: ({ host }) => host === "rabbit" },
    });
    const client = run.value("broker") as RabbitClient;
    const tracer = trace.getTracer("test");
    const traceId = await tracer.startActiveSpan("order", async (span) => {
      const sent = client.publish("publish letters", { exchange: "", routingKey: "letters", content: "good", properties: { headers: { shop: "1" } } });
      span.end();
      await pass(500);
      expect((await sent).outcome).toBe("ok");
      return span.spanContext().traceId;
    });
    broker.put("letters", "bad");
    await pass(4000);
    const jobs = (await telemetry.spans()).filter(({ name }) => name === "letters job");
    expect(jobs.map(({ attributes }) => [attributes["pool.job.delivery"], attributes["pool.job.outcome"], attributes["error.type"]])).toEqual([
      [1, "done", undefined],
      [1, "failed", "TypeError"],
      [2, "failed", "TypeError"],
    ]);
    // the propagation gate: the span of the message has a link to the trace of its publish, and a header of the caller stays
    expect(jobs[0]!.links.map(({ context: { traceId: linked } }) => linked)).toEqual([traceId]);
    expect(jobs[1]!.links.map(({ context: { traceId: linked } }) => linked)).not.toContain(traceId);
    expect(broker.published[0]!.options["headers"]).toMatchObject({ shop: "1", traceparent: expect.stringContaining(traceId) as string });
    const durations = (await telemetry.metricPoints()).filter(({ name }) => name === "pool.job.duration");
    expect(durations.map(({ attributes }) => attributes)).toEqual([
      { "pool.name": "letters", "pool.job.outcome": "done" },
      { "pool.name": "letters", "pool.job.outcome": "failed", "error.type": "TypeError" },
    ]);
  });
});
