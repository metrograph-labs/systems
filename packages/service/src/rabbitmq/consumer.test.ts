import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { RabbitConsumer, RabbitDelivery } from "../rabbitmq.ts";
import { RABBIT_STARTING_KNOBS, rabbitClient } from "../rabbitmq.ts";
import { queueDrain, redeliverOnce } from "../index.ts";
import { detachedLifecycle, fakeClock } from "../testing.ts";
import { fakeBroker } from "./fake.ts";

const ms = (value: number) => ({ value, unit: "ms" });
const s = (value: number) => ({ value, unit: "s" });

const KNOBS = { ...RABBIT_STARTING_KNOBS, connect_bound: ms(500), request_timeout: ms(800), heartbeat_interval: s(1), retry_base: ms(100), retry_cap: ms(400), close_bound: ms(300) };

const connected = async () => {
  const clock = fakeClock(1000);
  const broker = fakeBroker(clock);
  const client = rabbitClient("mq", { host: "rabbit", port: 5672, system: null, knobs: KNOBS }, { clock, random: () => 0, dial: async () => {}, create: broker.create });
  await client.handle.connect(new AbortController().signal);
  const pass = async (time: number): Promise<void> => {
    for (let left = time; left > 0; left -= 50) await clock.advance(Math.min(left, 50));
  };
  return { clock, broker, client, pass };
};

const text = (job: RabbitDelivery): string => job.message.content.toString("utf8");
/** This function takes each message that the consumer has at this time. */
const taken = async (consumer: RabbitConsumer, pass: (time: number) => Promise<void>): Promise<RabbitDelivery[]> => {
  const jobs: RabbitDelivery[] = [];
  const stop = new AbortController();
  const reading = (async () => {
    for (;;) {
      const job = await consumer.source(stop.signal);
      if (job === null) return;
      jobs.push(job);
    }
  })();
  await pass(50);
  stop.abort();
  await reading;
  return jobs;
};

describe("the push consumer of the RabbitMQ client (SYS-182)", () => {
  it("gets up to the prefetch with no take, and the next message only after a settle", async () => {
    const { broker, client, pass } = await connected();
    broker.put("jobs", "a", "b", "c");
    const consumer = client.consume("jobs", { prefetch: 2 });
    await pass(50);
    expect(consumer.state).toBe("consuming");
    const first = await taken(consumer, pass);
    expect(first.map(text)).toEqual(["a", "b"]);
    expect([consumer.unsettled, broker.queues.get("jobs")!.length]).toEqual([2, 1]);
    void consumer.settle.ack(first[0]!);
    expect((await taken(consumer, pass)).map(text)).toEqual(["c"]);
    expect(broker.settled).toEqual([{ kind: "ack", content: "a" }]);
  });

  it("pauses with a cancel: the messages with no handler go back, and a message in a handler keeps its channel", async () => {
    const { broker, client, pass } = await connected();
    broker.put("jobs", "a");
    const consumer = client.consume("jobs", { prefetch: 3 });
    const [held] = await taken(consumer, pass);
    broker.put("jobs", "b", "c");
    await consumer.pause();
    expect(consumer.state).toBe("paused");
    expect(broker.consumers).toEqual([]);
    expect(broker.queues.get("jobs")!.map(({ content }) => content).sort()).toEqual(["b", "c"]);
    broker.put("jobs", "d");
    expect(await taken(consumer, pass)).toEqual([]);
    void consumer.settle.ack(held!);
    expect(broker.settled.at(-1)).toEqual({ kind: "ack", content: "a" });
    consumer.resume();
    expect((await taken(consumer, pass)).map(text).sort()).toEqual(["b", "c", "d"]);
    // the channel is the same one: a pause does not cost a channel
    expect(broker.latest().channels).toHaveLength(2);
  });

  it("starts again on the new connection after a reset, and refuses the settle of a message of the old channel", async () => {
    const { broker, client, pass } = await connected();
    broker.put("jobs", "a");
    const consumer = client.consume("jobs", { prefetch: 1 });
    const [old] = await taken(consumer, pass);
    const lost = consumer.lost(old!);
    expect(lost.aborted).toBe(false);
    broker.latest().reset();
    expect(lost.aborted).toBe(true);
    expect(() => consumer.settle.ack(old!)).toThrow("the broker gives the message again");
    await pass(300);
    const [again] = await taken(consumer, pass);
    expect([text(again!), again!.delivery, again!.generation]).toEqual(["a", 2, 2]);
    void consumer.settle.ack(again!);
    expect(() => consumer.settle.ack(again!)).toThrow("has its settle already");
    expect(broker.settled).toEqual([{ kind: "ack", content: "a" }]);
    expect(broker.latest().closed).toBe(false);
  });

  it("tries again after a backoff for a queue that is absent, and the client stays ready", async () => {
    const { broker, client, pass } = await connected();
    const seen: string[] = [];
    const consumer = client.consume("later", { prefetch: 1, onTransition: (_from, to, cause) => seen.push(`${to}: ${cause}`) });
    await pass(400);
    expect(consumer.state).not.toBe("consuming");
    expect(seen.some((line) => line.startsWith("waiting") && line.includes("404"))).toBe(true);
    expect([client.status, client.joins.length]).toEqual(["ready", 1]);
    broker.put("later", "a");
    await pass(500);
    expect(consumer.state).toBe("consuming");
    // the broker cancels the consumer at the delete of its queue
    broker.remove("later");
    expect(consumer.state).toBe("waiting");
    broker.put("later", "b");
    await pass(500);
    expect((await taken(consumer, pass)).map(text)).toContain("b");
  });

  it("ends the channel of a pause that gets no reply, thus the broker gets each message back", async () => {
    const { broker, client, pass } = await connected();
    broker.put("jobs", "a", "b");
    const consumer = client.consume("jobs", { prefetch: 2 });
    await pass(50);
    broker.mode = "silent";
    const pausing = consumer.pause();
    await pass(900);
    await pausing;
    expect([consumer.state, consumer.unsettled]).toEqual(["paused", 0]);
    expect(broker.queues.get("jobs")).toHaveLength(2);
  });

  it("puts each message back at its close, and starts nothing later", async () => {
    const { broker, client, pass } = await connected();
    broker.put("jobs", "a");
    const consumer = client.consume("jobs", { prefetch: 1 });
    const [job] = await taken(consumer, pass);
    await consumer.close();
    expect(consumer.state).toBe("closed");
    expect(consumer.lost(job!).aborted).toBe(true);
    expect(broker.queues.get("jobs")).toHaveLength(1);
    broker.latest().reset();
    await pass(1000);
    expect([broker.consumers, consumer.state]).toEqual([[], "closed"]);
  });

  it("refuses a prefetch that is not a whole number from 1", async () => {
    const { client } = await connected();
    for (const prefetch of [0, 1.5, -1, 65_536]) expect(() => client.consume("jobs", { prefetch })).toThrow("prefetch");
  });
});

const FAULTS = ["cut", "stall", "channel", "pause"] as const;

describe("faults lose no message, and no message gets two acks (SYS-182)", () => {
  it("holds for random cuts, stalls, channel ends and pauses", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.record({ fault: fc.constantFrom(...FAULTS), after: fc.integer({ min: 0, max: 700 }), hold: fc.integer({ min: 50, max: 4000 }) }), { maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 400 }), { minLength: 1, maxLength: 12 }),
        async (prefetch, faults, times) => {
          const { broker, client, clock, pass } = await connected();
          const names = times.map((_time, index) => `m${index}`);
          broker.put("jobs", ...names);
          const consumer = client.consume("jobs", { prefetch });
          const done: string[] = [];
          const drain = queueDrain<RabbitDelivery>(
            { queue_poll_interval: { value: "infinite", unit: "s" }, unit_processing_time: { value: "infinite", unit: "s" }, retry_base: ms(100), retry_cap: ms(400), close_bound: s(1), concurrency: { value: prefetch, unit: "count" } },
            {
              source: consumer.source,
              settle: consumer.settle,
              redelivery: redeliverOnce("reject"),
              clock,
              random: () => 0,
              handle: async (job) => {
                await new Promise<void>((resolve) => void clock.after(times[Number(text(job).slice(1))]!, resolve));
                done.push(text(job));
              },
              onError: () => {},
            },
          );
          void drain.start(new AbortController().signal, detachedLifecycle(clock));
          for (const { fault, after, hold } of faults) {
            await pass(after);
            const connection = broker.latest();
            if (fault === "cut") connection.reset();
            else if (fault === "channel") connection.channels.at(-1)!.closeByBroker(541, "INTERNAL_ERROR");
            else if (fault === "stall") {
              broker.mode = "silent";
              await pass(hold);
              broker.answerWaiting();
              broker.mode = "up";
            } else {
              void consumer.pause();
              await pass(hold);
              consumer.resume();
            }
          }
          await pass(names.length * 400 + 6000);
          const acked = broker.settled.filter(({ kind }) => kind === "ack").map(({ content }) => content);
          // no message is lost, and each one gets one ack: a second ack of a tag ends the channel in the fake, as in the broker
          expect([...acked].sort()).toEqual([...names].sort());
          expect(broker.queues.get("jobs")).toEqual([]);
          for (const name of names) expect(done).toContain(name);
        },
      ),
      { numRuns: 60, seed: 182 },
    );
  });
});
