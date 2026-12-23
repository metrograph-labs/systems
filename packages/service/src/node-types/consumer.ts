// The node type of a push consumer of RabbitMQ (SYS-182): one source on a queue. The messages come through the consumer of the
// entry `/rabbitmq`, and the work of each message is a job of `queueDrain`, thus its spans and its metrics are the same as in `run()`.

import type { JsonSchema } from "@mark1russell7/optional/schema";
import type { Extent } from "@mark1russell7/quantity";
import type { NodeContext, NodeType, Slot, SlotSpec } from "../graph-runner/types.ts";
import { defineType, EXTENT_SCHEMA, slot } from "../graph-runner/types.ts";
import type { JobAction, JobContext, QueueDrain } from "../queue.ts";
import { queueDrain, redeliverOnce } from "../queue.ts";
import type { RabbitClient, RabbitDelivery } from "../rabbitmq/client.ts";
import type { RabbitConsumer, RabbitConsumerState } from "../rabbitmq/consumer.ts";
import type { RabbitMessage } from "../rabbitmq/connection.ts";
import type { Scope } from "../scope.ts";
import { nodeLifecycle } from "./http.ts";

/** The config of a `rabbitmq-consumer` node. Each field is necessary, because no default is correct for each queue. */
export interface RabbitConsumerConfig {
  readonly queue: string;
  /** This count is the most messages in handlers at one time. The broker keeps the others. */
  readonly prefetch: number;
  /** This time bounds the handler of one message. At it, the signal of the message aborts, and the message is a failure. */
  readonly timeout: Extent;
  /**
   * This action applies to a message that failed again after its second delivery. The first failure puts the message back one time.
   * `reject` sends it to the dead-letter route of the queue, or drops it when the queue has none. `ack` drops it. `requeue` puts it back each time.
   */
  readonly onFailure: JobAction;
}

/** The facts of one message that the handler of a consumer gets, beside the dependencies of the node. */
export interface RabbitMessageEvent {
  readonly message: RabbitMessage;
  /** This count is the delivery of the message, 1 at the first. A count above 1 tells that a handler can have done the work already. */
  readonly delivery: number;
  /** This scope is the scope of the message. Its signal aborts at the time-out, at the drain and at the end of the channel. */
  readonly scope: Scope;
}

/** The value of a `rabbitmq-consumer` node. */
export interface RabbitConsumerHandle {
  readonly state: RabbitConsumerState;
  /** The count of the messages in handlers. */
  readonly inFlight: number;
}

/** The slots of a consumer: its client, and each other dependency by the name that the node gives it. */
export interface RabbitConsumerSlots extends Readonly<Record<string, SlotSpec>> {
  readonly client: Slot<RabbitClient, { readonly kind: "rabbitmq" }>;
  readonly "*": Slot<unknown, SlotSpec>;
}

const CONFIG_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    queue: { type: "string", minLength: 1, maxLength: 255 },
    prefetch: { type: "integer", minimum: 1, maximum: 65_535 },
    timeout: EXTENT_SCHEMA,
    onFailure: { enum: ["requeue", "reject", "ack"] },
  },
  required: ["queue", "prefetch", "timeout", "onFailure"],
  additionalProperties: false,
};

type Context = NodeContext<RabbitConsumerConfig, RabbitConsumerSlots, RabbitMessageEvent>;

/** The headers of a message that can hold a trace. A header with another type than a text is not one of them. */
const headersOf = (job: RabbitDelivery): Record<string, string> =>
  Object.fromEntries(Object.entries(job.message.properties.headers ?? {}).flatMap(([name, value]) => (typeof value === "string" ? [[name.toLowerCase(), value]] : [])));

/** The work of one consumer: the consumer of its client, and the drain that starts the handler for each message. */
class ConsumerWork implements RabbitConsumerHandle {
  private readonly context: Context;
  private consumer: RabbitConsumer | null = null;
  private drainer: QueueDrain | null = null;
  private off: () => void = () => {};
  private closed = false;
  constructor(context: Context) {
    this.context = context;
  }

  get state(): RabbitConsumerState {
    return this.consumer?.state ?? (this.closed ? "closed" : "paused");
  }

  get inFlight(): number {
    return this.drainer?.inFlight() ?? 0;
  }

  /** The consumer starts paused. The first admission starts its messages, and each later loss of the admission stops them. */
  open(signal: AbortSignal): Promise<void> | void {
    const { id, config, deps, scope, admit, onAdmission, callContext, logger } = this.context;
    const consumer = deps.client.consume(config.queue, {
      prefetch: config.prefetch,
      paused: true,
      onTransition: (from, to, cause) => logger.log(to === "waiting" && from !== "paused" ? "warn" : "info", "a consumer changed its state", { node: id, queue: config.queue, from, to, cause }),
    });
    this.consumer = consumer;
    this.drainer = this.drainOf(consumer);
    this.off = onAdmission(({ ok }) => this.follow(ok));
    this.follow(admit().ok);
    return this.drainer.start(signal, nodeLifecycle(scope, () => admit().ok), { name: id, kind: "consumer", callContext }) as Promise<void> | void;
  }

  close(): void {
    this.closed = true;
    this.off();
    this.drainer?.stopIntake();
    // the reply of the broker is not necessary here: the drain starts no more handlers, and the step stop closes the channel
    void this.consumer?.pause();
  }

  async drain(deadline: number, signal: AbortSignal): Promise<void> {
    await this.drainer?.drain(deadline, signal);
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.off();
    await this.drainer?.close();
  }

  private follow(ok: boolean): void {
    if (this.closed) return;
    if (ok) this.consumer?.resume();
    else void this.consumer?.pause();
  }

  private drainOf(consumer: RabbitConsumer): QueueDrain {
    const { id, config, clock, random, callContext, logger } = this.context;
    // the policy gives the action of a failure. A message that the drain rejects with no action of the policy is a cut: it goes back
    const refused = new WeakSet<RabbitDelivery>();
    const policy = redeliverOnce<RabbitDelivery>(config.onFailure);
    /** This function tells the broker the end of a message. A message whose channel ended has no settle: the broker gives it again. */
    const tell = (job: RabbitDelivery, settle: () => void): void => {
      if (consumer.lost(job).aborted) logger.log("info", "the channel of a message ended before its settle, and the broker gives the message again", { node: id, delivery: job.delivery });
      else settle();
    };
    return queueDrain<RabbitDelivery>(
      {
        queue_poll_interval: { value: "infinite", unit: "s" },
        unit_processing_time: config.timeout,
        retry_base: { value: 100, unit: "ms" },
        retry_cap: { value: 1, unit: "s" },
        // the cap of the step stop is 5 s, and the client closes after it
        close_bound: { value: 4, unit: "s" },
        concurrency: { value: config.prefetch, unit: "count" },
      },
      {
        source: consumer.source,
        handle: (job, scope) => this.start(consumer, job, scope),
        settle: {
          delivery: (job) => job.delivery,
          ack: (job) => tell(job, () => void consumer.settle.ack(job)),
          requeue: (job, cause) => tell(job, () => void consumer.settle.requeue(job, cause)),
          reject: (job, error) => tell(job, () => void (refused.has(job) ? consumer.settle.reject(job, error) : consumer.settle.requeue(job, "cut"))),
        },
        redelivery: (failure) => {
          const action = policy(failure);
          if (action === "reject") refused.add(failure.job);
          return action;
        },
        close: () => consumer.close(),
        clock,
        random,
        entry: (job) => ({ trace: callContext?.trace(headersOf(job), false), identity: undefined }),
        onError: (error, job) => logger.log("warn", job === undefined ? "a consumer failed" : "a message of a consumer failed", { node: id, queue: config.queue, delivery: job?.delivery, error }),
      },
    );
  }

  /** This function starts the handler of one message. The end of the channel aborts its scope, because its settle has no effect then. */
  private async start(consumer: RabbitConsumer, job: RabbitDelivery, scope: JobContext): Promise<unknown> {
    const lost = consumer.lost(job);
    const cut = (): void => scope.abort(lost.reason);
    if (lost.aborted) throw lost.reason;
    lost.addEventListener("abort", cut, { once: true });
    try {
      return await this.context.handle({ message: job.message, delivery: job.delivery, scope });
    } finally {
      lost.removeEventListener("abort", cut);
    }
  }
}

/**
 * This function makes the type `rabbitmq-consumer`. A node of the type starts its handler for each message of a queue, and it sends
 * the ack after the handler. While the node is not ready, the consumer asks for no messages, and the broker keeps them. A
 * message comes at least one time: the end of a connection puts each message with no ack back on its queue.
 */
export const rabbitConsumerType = (): NodeType<RabbitConsumerConfig, RabbitConsumerHandle, RabbitConsumerSlots, RabbitMessageEvent> =>
  defineType<RabbitConsumerConfig, RabbitConsumerHandle, RabbitConsumerSlots, RabbitMessageEvent>({
    type: "rabbitmq-consumer",
    role: "source",
    description: "A push consumer of a RabbitMQ queue. The ack comes after the handler.",
    slots: {
      client: slot<RabbitClient>()({ kind: "rabbitmq", description: "The client of the broker." }),
      "*": slot<unknown>()({ description: "Each dependency of the handler." }),
    },
    handler: true,
    config: CONFIG_SCHEMA,
    create: (context) => new ConsumerWork(context),
    open: ({ value, signal }) => (value as ConsumerWork).open(signal),
    close: ({ value }) => (value as ConsumerWork).close(),
    drain: ({ value, deadline, signal }) => (value as ConsumerWork).drain(deadline, signal),
    stop: ({ value }) => (value as ConsumerWork).stop(),
  });
