import type { FaultKind } from "@mark1russell7/rigor-chaos";
import { faultPlan, faultPlanOf } from "@mark1russell7/rigor-chaos";
import type { FaultProxy } from "@mark1russell7/rigor-proxy";
import { startFaultProxy } from "@mark1russell7/rigor-proxy";
import type { StartedTestContainer } from "testcontainers";
import { GenericContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueDrain, realClock, redeliverOnce } from "../index.ts";
import type { RabbitClient, RabbitConsumer, RabbitDelivery, RabbitKnobs } from "../rabbitmq.ts";
import { rabbitClient } from "../rabbitmq.ts";
import { detachedLifecycle } from "../testing.ts";

/**
 * These tests run the push consumer against a real RabbitMQ and the real amqplib, opt-in: `RABBIT_IT=1`. The consumer
 * connects through a proxy of `@mark1russell7/rigor-proxy`, which puts the faults of a seeded plan into its stream. The
 * publisher and the reads of the queue do not go through the proxy. They run in CI only, because their faults use real time.
 */

const RUN = process.env["RABBIT_IT"] === "1";
const RABBIT = "rabbitmq:4.3.6@sha256:3e5cc23235b0eb850f604e8ace10d9a9b6d05be3e36730e53522ee9ead707a9e";
const USER = "it";
const PASSWORD = "it";
const s = (value: number) => ({ value, unit: "s" });
const ms = (value: number) => ({ value, unit: "ms" });
const KNOBS: RabbitKnobs = {
  connect_bound: ms(3000),
  request_timeout: ms(2000),
  heartbeat_interval: s(1),
  retry_base: ms(50),
  retry_cap: ms(500),
  keepalive_idle: { value: "infinite", unit: "s" },
  max_connection_age: { value: "infinite", unit: "s" },
  close_bound: ms(1000),
  retrans_giveup_time: s(924.6),
};

const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));
const until = async (what: string, ok: () => boolean, within = 60_000): Promise<void> => {
  const end = Date.now() + within;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`not in ${within} ms: ${what}`);
    await sleep(20);
  }
};

/** The settles of a consumer, by the delivery that they are for. */
interface Settles {
  readonly acks: Map<string, number>;
  readonly settle: RabbitConsumer["settle"];
}

/** This function counts each settle that the consumer sends. A delivery is one tag of one channel, and it can get one settle. */
const counted = (consumer: RabbitConsumer): Settles => {
  const acks = new Map<string, number>();
  const ids = new WeakMap<RabbitDelivery, string>();
  let next = 0;
  const count = (job: RabbitDelivery): void => {
    const id = ids.get(job) ?? `${job.message.content.toString("utf8")}/${(next += 1)}`;
    ids.set(job, id);
    acks.set(id, (acks.get(id) ?? 0) + 1);
  };
  return {
    acks,
    settle: {
      ...consumer.settle,
      ack: (job) => {
        // a settle that the consumer refuses throws, thus it does not count
        const sent = consumer.settle.ack(job);
        count(job);
        return sent;
      },
    },
  };
};

describe.skipIf(!RUN)("the push consumer against a real RabbitMQ (RABBIT_IT=1)", () => {
  let broker: StartedTestContainer;
  let host: string;
  let port: number;
  let direct: RabbitClient;
  const admin = async <T>(work: (channel: import("amqplib").Channel) => Promise<T>): Promise<T> => {
    const { connect } = await import("amqplib");
    const connection = await connect(`amqp://${USER}:${PASSWORD}@${host}:${port}`);
    try {
      return await work(await connection.createChannel());
    } finally {
      await connection.close();
    }
  };

  const client = (name: string, at: { readonly host: string; readonly port: number }): RabbitClient =>
    rabbitClient(name, { ...at, system: null, username: USER, password: PASSWORD, knobs: KNOBS });

  beforeAll(async () => {
    broker = await new GenericContainer(RABBIT)
      .withEnvironment({ RABBITMQ_DEFAULT_USER: USER, RABBITMQ_DEFAULT_PASS: PASSWORD })
      .withExposedPorts(5672)
      .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
      .start();
    host = broker.getHost();
    port = broker.getMappedPort(5672);
    direct = client("direct", { host, port });
    await direct.handle.connect(new AbortController().signal);
    await until("the direct client is ready", () => direct.status === "ready");
  }, 180_000);
  afterAll(async () => {
    await direct?.handle.close();
    await broker?.stop({ timeout: 0 });
  });

  const publish = async (queue: string, names: readonly string[]): Promise<void> => {
    for (const content of names) expect((await direct.publish(`publish ${queue}`, { exchange: "", routingKey: queue, content })).outcome).toBe("ok");
  };
  const ready = async (queue: string): Promise<number> => (await admin((channel) => channel.checkQueue(queue))).messageCount;

  it("keeps the messages in the broker while it is paused, and gets them after the resume", async () => {
    await admin((channel) => channel.assertQueue("paused"));
    const consumer = direct.consume("paused", { prefetch: 2 });
    await until("the consumer consumes", () => consumer.state === "consuming");
    await consumer.pause();
    await publish("paused", ["a", "b", "c"]);
    expect([consumer.state, await ready("paused")]).toEqual(["paused", 3]);
    consumer.resume();
    const signal = new AbortController().signal;
    for (const expected of ["a", "b", "c"]) {
      const job = await consumer.source(signal);
      expect(job?.message.content.toString("utf8")).toBe(expected);
      await consumer.settle.ack(job!);
    }
    await consumer.close();
    expect(await ready("paused")).toBe(0);
  }, 60_000);

  const faults: ReadonlyArray<readonly [string, Partial<Record<FaultKind, number>>, number]> = [
    ["cut", { cut: 1 }, 1],
    ["reset", { reset: 1 }, 2],
    // the client asks for a heartbeat of 1 s: some stalls are shorter than its end of the connection, and some are longer
    ["stall", { stall: 1 }, 3],
    ["mixed", { cut: 1, reset: 1, stall: 1 }, 4],
    ["mixed", { cut: 1, reset: 1, stall: 1 }, 5],
  ];

  it.each(faults)("loses no message and sends no second ack through the fault %s, %o, seed %i", async (name, kinds, seed) => {
    const queue = `faults-${name}-${seed}`;
    const names = Array.from({ length: 300 }, (_none, index) => `m${index}`);
    await admin((channel) => channel.assertQueue(queue));
    const plan = faultPlan({ connections: 5, perConnection: 2, kinds, within: { frame: 40 }, ranges: { stallMs: [500, 6000] } }, seed);
    const proxy: FaultProxy = await startFaultProxy({ target: { host, port }, plan, protocol: "tcp" });
    const consuming = client(`consumer-${name}`, { host: proxy.host, port: proxy.port });
    const causes: string[] = [];
    try {
      await consuming.handle.connect(new AbortController().signal);
      const consumer = consuming.consume(queue, { prefetch: 10, onTransition: (_from, _to, cause) => causes.push(cause) });
      const { acks, settle } = counted(consumer);
      const handled = new Map<string, number>();
      const drain = queueDrain<RabbitDelivery>(
        { queue_poll_interval: { value: "infinite", unit: "s" }, unit_processing_time: { value: "infinite", unit: "s" }, retry_base: ms(50), retry_cap: ms(500), close_bound: s(5), concurrency: { value: 10, unit: "count" } },
        {
          source: consumer.source,
          settle,
          redelivery: redeliverOnce("requeue"),
          handle: async (job) => {
            const content = job.message.content.toString("utf8");
            await sleep(5);
            handled.set(content, (handled.get(content) ?? 0) + 1);
          },
          onError: () => {},
        },
      );
      void drain.start(new AbortController().signal, detachedLifecycle(realClock));
      await publish(queue, names);
      await until(`each of the ${names.length} messages has a handler end`, () => handled.size === names.length, 90_000);
      await until("no message waits for its settle", () => consumer.unsettled === 0 && drain.inFlight() === 0);
      await drain.close();

      // the plan did its work: a run with no fault proves nothing
      expect(proxy.records.length).toBeGreaterThan(0);
      expect([...handled.keys()].sort()).toEqual([...names].sort());
      // no delivery got two acks. The broker agrees: it ends the channel with 406 at the second one
      expect([...acks.values()].filter((count) => count !== 1)).toEqual([]);
      expect(causes.filter((cause) => cause.includes("406") || cause.includes("PRECONDITION_FAILED"))).toEqual([]);
      // each message got an ack that the broker took: the queue is empty after the consumer closed
      expect(await ready(queue)).toBe(0);
    } finally {
      await consuming.handle.close();
      await proxy.close();
    }
  }, 180_000);

  it("gets no message two times when no fault occurs", async () => {
    await admin((channel) => channel.assertQueue("calm"));
    const proxy = await startFaultProxy({ target: { host, port }, plan: faultPlanOf([]), protocol: "tcp" });
    const consuming = client("calm", { host: proxy.host, port: proxy.port });
    try {
      await consuming.handle.connect(new AbortController().signal);
      const consumer = consuming.consume("calm", { prefetch: 5 });
      await publish("calm", ["a", "b", "c", "d"]);
      const seen: Array<readonly [string, number]> = [];
      const signal = new AbortController().signal;
      while (seen.length < 4) {
        const job = (await consumer.source(signal))!;
        seen.push([job.message.content.toString("utf8"), job.delivery]);
        await consumer.settle.ack(job);
      }
      expect(seen).toEqual([["a", 1], ["b", 1], ["c", 1], ["d", 1]]);
      await consumer.close();
      expect(await ready("calm")).toBe(0);
    } finally {
      await consuming.handle.close();
      await proxy.close();
    }
  }, 60_000);
});
