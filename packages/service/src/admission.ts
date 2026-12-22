// @mark1russell7/service/admission: a lease for each request. A service has a size: whole amounts of its resources, for
// example memory, CPU time, event-loop time and connections. A request takes a lease of its cost before it operates, and
// gives it back at its end. A request that does not fit waits in a queue with a bound, or it gets a refusal that tells why.
// Thus a service past its knee refuses work, and the time of the admitted requests stays flat. The entry loads only the
// clock of the algebra: no `node:` module and no zod. Thus a client in a browser can use it.

import type { Resources } from "./authority.ts";
import type { Cancel, Clock } from "./clock.ts";
import { realClock } from "./clock.ts";

export type { Resources } from "./authority.ts";

/**
 * This name is the cause of a refusal.
 *
 * - `too-large`: the cost is more than the full size of the service. A second try gets the same answer until a `resize`.
 * - `queue-full`: the request does not fit, and the queue is at its bound.
 * - `timeout`: the request waited for the full wait of the queue.
 * - `aborted`: the signal of the caller stopped the wait.
 * - `closed`: the service drains, and it admits no new request.
 */
export type ShedReason = "too-large" | "queue-full" | "timeout" | "aborted" | "closed";

/** The refusal of a request. */
export interface Shed {
  readonly ok: false;
  readonly reason: ShedReason;
  /** This name is the first resource with no room for the cost. It is absent when the size is not the cause. */
  readonly resource?: string | undefined;
  /** This count is the number of requests in the queue at the refusal. */
  readonly waiting: number;
  /** This time is the wait of the request before the refusal, in milliseconds. */
  readonly waited: number;
}

/** The lease of an admitted request. */
export interface Admitted {
  readonly ok: true;
  readonly cost: Resources;
  /** This time is the wait of the request in the queue, in milliseconds. */
  readonly waited: number;
  /** This method gives the cost back and admits the next requests that fit. A second call does nothing. */
  readonly release: () => void;
}

/** This record tells one step of an admission. Its values have no request id. */
export type AdmissionRecord =
  | { readonly kind: "admitted"; readonly name: string; readonly waited: number }
  | { readonly kind: "shed"; readonly name: string; readonly reason: ShedReason; readonly resource?: string | undefined; readonly waited: number }
  | { readonly kind: "released"; readonly name: string; readonly held: number };

/** The declaration of an admission. The size and the bounds of the queue have no defaults. */
export interface AdmissionSpec {
  /** This name identifies the service in each record. */
  readonly name: string;
  /**
   * These whole amounts are the size of the service. For memory and connections, the amount is what the service has. For
   * the time of a CPU or of an event loop, the amount is the largest admitted work that is not complete. With 1 event
   * loop and a size of 50 ms, 50 ms of work or less is in front of a request at its admission.
   */
  readonly size: Resources;
  readonly queue: {
    /** This whole number is the largest count of requests that wait. With 0, no request waits. */
    readonly length: number;
    /** This time is the longest wait of a request, in milliseconds. */
    readonly wait: number;
  };
  /** The default is the real clock. */
  readonly clock?: Clock | undefined;
  /** This function gets each record. Give it `admissionMetrics().record` of the entry `/otel`. */
  readonly record?: ((record: AdmissionRecord) => void) | undefined;
}

/** The answer of `runAdmitted`: the result of the work, or the refusal. */
export type Ran<T> = { readonly ok: true; readonly value: T } | Shed;

/** The state of an admission at one time. */
export interface AdmissionReading {
  readonly size: Resources;
  /** These amounts are the sum of the leases that are not given back. */
  readonly used: Resources;
  /** This count is the number of leases that are not given back. */
  readonly leases: number;
  /** This count is the length of the queue. It is the signal to add an instance of the service. */
  readonly waiting: number;
}

/** The admission of the requests of one service. */
export interface Admission {
  readonly name: string;
  /** This method gives a lease or a refusal at once. A request does not go in front of the queue. */
  readonly tryTake: (cost: Resources) => Admitted | Shed;
  /** This method gives a lease when the cost fits, or a refusal. It rejects only when an amount of the cost is not whole. */
  readonly take: (cost: Resources, options?: { readonly signal?: AbortSignal | undefined }) => Promise<Admitted | Shed>;
  /** This method changes the size, for example after a grant of the arbiter of the service. The leases that exist stay. */
  readonly resize: (size: Resources) => void;
  readonly reading: () => AdmissionReading;
  /** This method starts the drain: each request that waits gets the refusal `closed`, and so does each new request. */
  readonly close: () => void;
}

interface Waiter {
  readonly cost: Resources;
  readonly since: number;
  readonly settle: (answer: Admitted | Shed) => void;
  stop: Cancel;
}

/** This function throws when an amount is not a whole count, 0 or more. A sum of whole counts has no rounding error. */
const checkWhole = (what: string, amounts: Resources): void => {
  for (const name in amounts)
    if (!Number.isSafeInteger(amounts[name]) || amounts[name]! < 0) throw new RangeError(`${what} must have a whole amount of ${name}, 0 or more, and it has ${amounts[name]}`);
};

/** This function rounds each amount up to a whole count. A cost from a fitted law is not whole, and a lease needs whole counts. */
export const wholeCost = (amounts: Resources): Resources => Object.fromEntries(Object.entries(amounts).map(([name, value]) => [name, Math.ceil(value)]));

/**
 * This function opens the admission of a service.
 *
 * The queue is first in, first out. A large request at its head holds back the small requests behind it. Thus a stream of small
 * requests cannot starve a large one.
 */
export const openAdmission = (spec: AdmissionSpec): Admission => {
  const { name, queue, record } = spec;
  const clock = spec.clock ?? realClock;
  checkWhole(`the size of ${name}`, spec.size);
  if (!Number.isSafeInteger(queue.length) || queue.length < 0) throw new RangeError(`the queue of ${name} must have a whole length, 0 or more, and it has ${queue.length}`);
  if (!Number.isFinite(queue.wait) || queue.wait < 0) throw new RangeError(`the queue of ${name} must have a finite wait, 0 or more, and it has ${queue.wait}`);
  let size: Resources = { ...spec.size };
  const used: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const resource in size) used[resource] = 0;
  let leases = 0;
  let closed = false;
  // a Set keeps the sequence of its members, and it removes a member from the middle in constant time
  const waiters = new Set<Waiter>();

  // these two loops make no object, because each request goes through them
  const tooLarge = (cost: Resources): string | undefined => {
    for (const resource in cost) if (cost[resource]! > (size[resource] ?? 0)) return resource;
    return undefined;
  };
  const noRoom = (cost: Resources): string | undefined => {
    for (const resource in cost) if (cost[resource]! > 0 && (used[resource] ?? 0) + cost[resource]! > (size[resource] ?? 0)) return resource;
    return undefined;
  };

  const shed = (reason: ShedReason, waited: number, resource?: string): Shed => {
    record?.({ kind: "shed", name, reason, waited, ...(resource === undefined ? {} : { resource }) });
    return { ok: false, reason, waiting: waiters.size, waited, ...(resource === undefined ? {} : { resource }) };
  };

  const admit = (given: Resources, waited: number): Admitted => {
    // the lease keeps its own copy: a change of the object of the caller does not change what the lease gives back
    const cost = { ...given };
    for (const resource in cost) used[resource] = (used[resource] ?? 0) + cost[resource]!;
    leases += 1;
    const from = clock.now();
    let open = true;
    record?.({ kind: "admitted", name, waited });
    return {
      ok: true,
      cost,
      waited,
      release: () => {
        if (!open) return;
        open = false;
        for (const resource in cost) used[resource]! -= cost[resource]!;
        leases -= 1;
        record?.({ kind: "released", name, held: clock.now() - from });
        admitNext();
      },
    };
  };

  const leave = (waiter: Waiter, answer: () => Admitted | Shed): void => {
    if (!waiters.delete(waiter)) return;
    waiter.stop();
    waiter.settle(answer());
  };

  const admitNext = (): void => {
    for (const waiter of waiters) {
      const waited = clock.now() - waiter.since;
      const over = tooLarge(waiter.cost);
      if (over !== undefined) leave(waiter, () => shed("too-large", waited, over));
      else if (noRoom(waiter.cost) === undefined) leave(waiter, () => admit(waiter.cost, waited));
      else return;
    }
  };

  /** This function gives the answer of a request that does not wait, or the resource that has no room for it. */
  const now = (cost: Resources): Admitted | Shed | { readonly ok: "wait"; readonly resource: string | undefined } => {
    checkWhole(`a cost of ${name}`, cost);
    if (closed) return shed("closed", 0);
    const over = tooLarge(cost);
    if (over !== undefined) return shed("too-large", 0, over);
    const resource = noRoom(cost);
    if (resource === undefined && waiters.size === 0) return admit(cost, 0);
    return waiters.size >= queue.length ? shed("queue-full", 0, resource) : { ok: "wait", resource };
  };

  return {
    name,
    tryTake: (cost) => {
      const answer = now(cost);
      return answer.ok === "wait" ? shed("queue-full", 0, answer.resource) : answer;
    },
    take: async (cost, options = {}) => {
      const { signal } = options;
      if (signal?.aborted === true) return shed("aborted", 0);
      const answer = now(cost);
      if (answer.ok !== "wait") return answer;
      return new Promise((settle) => {
        const since = clock.now();
        const waiter: Waiter = { cost: { ...cost }, since, settle, stop: () => {} };
        waiters.add(waiter);
        const end = (reason: ShedReason) => (): void => {
          leave(waiter, () => shed(reason, clock.now() - since, noRoom(waiter.cost)));
          // the head can leave with no lease, and then the next request can fit
          admitNext();
        };
        const abort = end("aborted");
        const stopTimer = clock.after(queue.wait, end("timeout"));
        signal?.addEventListener("abort", abort, { once: true });
        waiter.stop = () => {
          stopTimer();
          signal?.removeEventListener("abort", abort);
        };
      });
    },
    resize: (next) => {
      checkWhole(`the size of ${name}`, next);
      size = { ...next };
      for (const resource in size) used[resource] ??= 0;
      admitNext();
    },
    reading: () => ({ size, used: { ...used }, leases, waiting: waiters.size }),
    close: () => {
      closed = true;
      for (const waiter of waiters) leave(waiter, () => shed("closed", clock.now() - waiter.since));
    },
  };
};

/**
 * This function takes a lease, starts the work and gives the lease back at the end, also when the work throws. The work
 * does not start when the admission refuses the request.
 */
export const runAdmitted = async <T>(admission: Admission, cost: Resources, work: () => Promise<T> | T, options: { readonly signal?: AbortSignal | undefined } = {}): Promise<Ran<T>> => {
  const answer = await admission.take(cost, options);
  if (!answer.ok) return answer;
  try {
    return { ok: true, value: await work() };
  } finally {
    answer.release();
  }
};
