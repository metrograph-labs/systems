// The push consumer of the RabbitMQ client (SYS-182). It has a channel of its own on the connection of the client. Thus a queue
// that is absent ends this channel, and not the channel of the publishes. The broker pushes messages up to the prefetch, and
// each message stays on its channel until its settle. A settle goes only to the channel that gave the message, one time.

import { backoffDelay, type Backoff } from "../backoff.ts";
import type { Cancel, Clock } from "../clock.ts";
import { message as textOf } from "../client/core.ts";
import { settleWithin, untilAbort } from "../units.ts";
import type { RabbitDelivery, RabbitJobs } from "./client.ts";
import type { RabbitChannel, RabbitConnection, RabbitConsumerChannel, RabbitMessage } from "./connection.ts";

/**
 * A consumer state tells what the broker does for a consumer:
 * - `paused`: the consumer asked for no messages. The broker keeps them.
 * - `waiting`: the consumer wants messages, and it has no connection, or its next try waits for its backoff.
 * - `opening`: the consumer opens its channel and starts its consume.
 * - `consuming`: the broker pushes messages.
 * - `pausing`: the consumer waits for the reply to its cancel.
 * - `closed`: the consumer ended.
 */
export type RabbitConsumerState = "paused" | "waiting" | "opening" | "consuming" | "pausing" | "closed";

/** The options of a consumer. */
export interface RabbitConsumeOptions {
  /** This count from 1 to 65535 is the most messages with no settle. The broker gives the next message after a settle. */
  readonly prefetch: number;
  /** With true, the consumer starts paused, and `resume()` starts it. The default is false. */
  readonly paused?: boolean | undefined;
  /** This function receives each change of the state, with its cause. */
  readonly onTransition?: ((from: RabbitConsumerState, to: RabbitConsumerState, cause: string) => void) | undefined;
}

/**
 * A consumer is the push form of `RabbitJobs`: `queueDrain({ source, settle, ... })` takes its source and its settle. A settle
 * of a message whose channel ended throws, because the broker gives that message again. A second settle of one message throws too.
 */
export interface RabbitConsumer extends RabbitJobs {
  readonly queue: string;
  readonly state: RabbitConsumerState;
  /** This count is the messages with no settle: the messages that a handler has, and the messages that wait for one. */
  readonly unsettled: number;
  /** This method gives a signal that aborts when the channel of a message ends. The broker then gives the message to a consumer again. */
  lost(job: RabbitDelivery): AbortSignal;
  /**
   * This method stops the messages. The messages that no handler has go back to the broker, and a message in a handler keeps
   * its channel. The promise resolves when the broker replied, or when the channel ended.
   */
  pause(): Promise<void>;
  /** This method starts the messages again. */
  resume(): void;
  /** This method ends the consumer and its channel. Each message with no settle goes back to the broker. */
  close(): Promise<void>;
}

/** What a consumer takes from its client. */
export interface ConsumerHost {
  readonly name: string;
  readonly clock: Clock;
  readonly random: () => number;
  readonly backoff: Backoff;
  /** This time bounds each call to the broker, in milliseconds. */
  readonly bound: number;
  /** This function gives the open connection and its generation, or null. */
  link(): { readonly connection: RabbitConnection; readonly generation: number } | null;
  /** This function gives the count of deliveries of a message, 1 at the first. */
  delivery(message: RabbitMessage): number;
  /** This function removes a consumer that closed from the client. */
  forget(consumer: HostedConsumer): void;
}

/** A hosted consumer is a consumer that its client tells about each change of its connection. */
export interface HostedConsumer extends RabbitConsumer {
  /** This method tells that the connection of the client opened or ended. */
  poke(): void;
}

/** One channel of a consumer, with its messages. */
interface Link {
  readonly connection: RabbitConnection;
  readonly generation: number;
  readonly channel: RabbitConsumerChannel;
  readonly ended: AbortController;
  readonly unsettled: Set<RabbitDelivery>;
  /** These messages have no handler. */
  readonly ready: RabbitDelivery[];
  tag: string | null;
}

const MOST_PREFETCH = 65_535;

const canConsume = (channel: RabbitChannel): channel is RabbitConsumerChannel =>
  (["prefetch", "consume", "cancel"] as const).every((method) => typeof (channel as Partial<RabbitConsumerChannel>)[method] === "function");

/** This function makes the consumer of one queue for a client. */
export const consumerOf = (host: ConsumerHost, queue: string, options: RabbitConsumeOptions): HostedConsumer => {
  const { clock, name } = host;
  const { prefetch } = options;
  if (!Number.isInteger(prefetch) || prefetch < 1 || prefetch > MOST_PREFETCH)
    throw new Error(`${name}: the prefetch of a consumer is a whole number from 1 to ${MOST_PREFETCH}, and not ${String(prefetch)}`);

  const links = new WeakMap<RabbitDelivery, Link>();
  const takers = new Set<() => void>();
  let state: RabbitConsumerState = options.paused === true ? "paused" : "waiting";
  let wanted = options.paused !== true;
  let closed = false;
  let link: Link | null = null;
  let failures = 0;
  let retry: Cancel | null = null;
  let working: Promise<void> | null = null;
  let again = false;

  const move = (to: RabbitConsumerState, cause: string): void => {
    const from = state;
    if (from === to) return;
    state = to;
    options.onTransition?.(from, to, cause);
  };
  const wakeTakers = (): void => {
    for (const wake of [...takers]) wake();
  };

  /** This function forgets a channel that ended. The broker puts each of its messages back. */
  const drop = (gone: Link, cause: string): void => {
    if (gone.ended.signal.aborted) return;
    if (link === gone) link = null;
    gone.tag = null;
    gone.ready.length = 0;
    gone.unsettled.clear();
    gone.ended.abort(new Error(`${name}: ${cause}, thus the broker gives the message again`));
  };
  /** This function closes a channel that the consumer does not use, and does not wait for the reply. */
  const shut = (channel: RabbitChannel): void => {
    void settleWithin(clock, host.bound, Promise.resolve().then(() => channel.close()));
  };

  /** This function gives the value of a call to the broker in the bound, or throws. */
  const reply = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
    const work = Promise.resolve().then(call);
    const end = await settleWithin(clock, host.bound, work);
    if (end.kind === "bound") throw new Error(`no reply to ${what} in request_timeout`);
    return work;
  };

  /** This function takes one push of the broker. It does not throw: an error in this callback ends the connection of amqplib. */
  const receive = (from: Link, pushed: RabbitMessage | null): void => {
    if (from.ended.signal.aborted) return;
    if (pushed === null) {
      // the broker cancelled the consumer: its queue went away, or the node of the queue did. The messages in handlers keep their channel
      from.tag = null;
      failed("the broker cancelled the consumer");
      return;
    }
    const job: RabbitDelivery = { message: pushed, generation: from.generation, delivery: host.delivery(pushed) };
    links.set(job, from);
    from.unsettled.add(job);
    from.ready.push(job);
    wakeTakers();
  };

  /** This function plans the next try after a failure. */
  const failed = (cause: string): void => {
    if (closed) return;
    failures += 1;
    move(wanted ? "waiting" : "paused", cause);
    retry?.();
    retry = clock.after(backoffDelay(host.backoff, failures, host.random), () => {
      retry = null;
      void poke();
    });
  };

  /** This function opens the channel of the consumer on the connection of the client. */
  const openLink = async (connection: RabbitConnection, generation: number): Promise<Link> => {
    let late = false;
    const opening = connection.createConfirmChannel();
    // a channel that opens after its bound has no user
    void opening.then((channel) => {
      if (late) shut(channel);
    }, () => {});
    let channel: RabbitChannel;
    try {
      channel = await reply("channel.open", () => opening);
    } catch (error) {
      late = true;
      throw error;
    }
    if (!canConsume(channel)) {
      shut(channel);
      throw new Error("the channel of the factory has no basic.consume");
    }
    const made: Link = { connection, generation, channel, ended: new AbortController(), unsettled: new Set(), ready: [], tag: null };
    link = made;
    let detail = "the channel ended";
    // in Node, an error with no listener throws. The close follows it
    channel.on("error", (error) => {
      detail = `the channel ended: ${textOf(error)}`;
    });
    channel.on("close", () => {
      if (made.ended.signal.aborted) return;
      drop(made, detail);
      // amqplib closes the channels of a connection that ends first: only a channel that ends by itself is a failure of the consumer
      queueMicrotask(() => {
        if (host.link()?.connection === connection) failed(detail);
        else void poke();
      });
    });
    await reply("basic.qos", () => channel.prefetch(prefetch));
    return made;
  };

  /** This function starts the messages on the channel of the consumer. */
  const start = async (at: { readonly connection: RabbitConnection; readonly generation: number }): Promise<void> => {
    move("opening", "the client has a connection");
    try {
      const on = link ?? (await openLink(at.connection, at.generation));
      const { consumerTag } = await reply("basic.consume", () => on.channel.consume(queue, (pushed) => receive(on, pushed), { noAck: false }));
      if (on.ended.signal.aborted) return;
      on.tag = consumerTag;
      failures = 0;
      move("consuming", "the broker took the consumer");
    } catch (error) {
      const broken = link;
      if (broken !== null) {
        drop(broken, textOf(error));
        shut(broken.channel);
      }
      failed(textOf(error));
    }
  };

  /** This function gives the messages with no handler back to the broker. */
  const giveBack = (on: Link): void => {
    for (const job of on.ready.splice(0)) {
      if (!on.unsettled.delete(job)) continue;
      try {
        on.channel.nack(job.message, false, true);
      } catch {
        // the channel ended, and the broker puts the message back by itself
      }
    }
  };

  /** This function stops the messages on the channel. The messages that come before the reply go back after it, thus they do not come again. */
  const cancel = async (on: Link, tag: string): Promise<void> => {
    move("pausing", "the consumer asked for no messages");
    try {
      await reply("basic.cancel", () => on.channel.cancel(tag));
      on.tag = null;
    } catch (error) {
      // the broker can push still: the end of the channel is the only certain stop
      drop(on, textOf(error));
      shut(on.channel);
    }
  };

  /** This function moves the consumer one step to what it wants. It gives false when there is no step. */
  const step = async (): Promise<boolean> => {
    const at = closed ? null : host.link();
    if (link !== null && link.connection !== at?.connection) drop(link, "the connection ended");
    if (closed) return false;
    if (wanted) {
      if (link !== null && link.tag !== null) return false;
      if (at === null || retry !== null) {
        move("waiting", at === null ? "the client has no connection" : "the backoff of the next try");
        return false;
      }
      await start(at);
      return true;
    }
    if (link !== null && link.tag !== null) {
      await cancel(link, link.tag);
      return true;
    }
    if (link !== null) giveBack(link);
    move("paused", "the consumer asked for no messages");
    return false;
  };

  /** This function starts the steps. One run at a time does them, thus a pause and a resume do not pass each other. */
  const poke = (): Promise<void> => {
    again = true;
    working ??= (async () => {
      while (again) {
        again = false;
        while (await step());
      }
    })().finally(() => {
      working = null;
      if (again) void poke();
    });
    return working;
  };

  const settled = (job: RabbitDelivery): RabbitChannel => {
    const on = links.get(job);
    if (on === undefined) throw new Error(`${name}: the message is not from the consumer of ${queue}`);
    if (on.ended.signal.aborted) throw on.ended.signal.reason;
    // one settle for each message: the broker ends a channel that settles a message two times
    if (!on.unsettled.delete(job)) throw new Error(`${name}: the message has its settle already`);
    return on.channel;
  };

  /** This function gives the next message, or null when the consumer has none that a handler can take. */
  const next = (): RabbitDelivery | null => (wanted && !closed ? (link?.ready.shift() ?? null) : null);

  const consumer: HostedConsumer = {
    queue,
    get state() {
      return state;
    },
    get unsettled() {
      return link?.unsettled.size ?? 0;
    },
    async source(signal) {
      for (;;) {
        if (signal.aborted) return null;
        const job = next();
        if (job !== null) return job;
        let wake: () => void = () => {};
        const woken = new Promise<void>((resolve) => (wake = resolve));
        takers.add(wake);
        await untilAbort(woken, signal, undefined);
        takers.delete(wake);
      }
    },
    settle: {
      ack: (job) => settled(job).ack(job.message),
      requeue: (job) => settled(job).nack(job.message, false, true),
      reject: (job) => settled(job).nack(job.message, false, false),
      delivery: (job) => job.delivery,
    },
    lost(job) {
      const on = links.get(job);
      if (on === undefined) throw new Error(`${name}: the message is not from the consumer of ${queue}`);
      return on.ended.signal;
    },
    async pause() {
      wanted = false;
      while (!closed && !wanted && state !== "paused") await poke();
    },
    resume() {
      if (closed || wanted) return;
      wanted = true;
      void poke();
      wakeTakers();
    },
    async close() {
      if (closed) return;
      closed = true;
      retry?.();
      retry = null;
      const on = link;
      if (on !== null) {
        drop(on, "the consumer closed");
        // the end of the channel stops the pushes, and puts each message with no settle back
        await settleWithin(clock, host.bound, Promise.resolve().then(() => on.channel.close()));
      }
      move("closed", "the consumer closed");
      host.forget(consumer);
    },
    poke: () => void poke(),
  };
  if (wanted) void poke();
  return consumer;
};
