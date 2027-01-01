// @mark1russell7/service/read-keep: the reads that some callers share. Two calls with one key share the read that goes on,
// and a good answer serves the later calls for a short time. Thus a caller with a short time limit loses no work: the read
// goes on after the limit, and the next try takes its answer. The entry imports only ./clock.ts: no `node:` module and no
// zod. `readKeepTelemetry` of the entry `/otel` gives the spans and the metrics.

import { realClock, type Clock } from "./clock.ts";

/**
 * Where the answer of a call comes from.
 *
 * - `new`: this call started the read.
 * - `joined`: the read went on at the time of the call.
 * - `kept`: the read ended before the call, and its answer is not too old.
 */
export type KeptFrom = "new" | "joined" | "kept";

/** The answer of one call of a keep. */
export interface KeptRead<T> {
  readonly value: Promise<T>;
  readonly from: KeptFrom;
  /** The age of a `kept` answer at the time of the call, in milliseconds. Each other answer has the age 0. */
  readonly ageMs: number;
}

/** The end of a new read: its answer, and `good`, which tells if the answer can serve a later call. */
export interface ReadEnd<T> {
  readonly value: T;
  readonly good: boolean;
}

/** These functions observe a keep. `readKeepTelemetry()` of `@mark1russell7/service/otel` gives them. */
export interface ReadKeepTelemetry {
  /** This function gets each call of `read`, with the name of the keep. */
  readonly called: (name: string, read: Pick<KeptRead<unknown>, "from" | "ageMs">) => void;
  /** This function does one new read, for example in a span. It gives the end of the read, or it rejects with its error. */
  readonly load: <T>(name: string, read: () => Promise<ReadEnd<T>>) => Promise<ReadEnd<T>>;
}

/** These options are for `readKeep`. */
export interface ReadKeepOptions<T> {
  /** The name of the keep, for example `checks`. It is an attribute of the metrics, thus the names are a small set. */
  readonly name: string;
  /** An answer serves the calls that come less than this time after its end, in milliseconds. With 0, the calls only share a read that goes on. */
  readonly keepMs: number;
  /** This function tells if an answer can serve a later call. The default is true for each answer. A throw of it counts as false. */
  readonly good?: ((value: T) => boolean) | undefined;
  /** This clock gives the age of an answer. The default is the real clock. */
  readonly clock?: Pick<Clock, "now"> | undefined;
  readonly telemetry?: ReadKeepTelemetry | undefined;
}

/** A keep of the reads of one kind, by their key. */
export interface ReadKeep<T> {
  /** This method gives the read of a key: the one that goes on, the kept one, or a new one of `start`. A throw of `start` rejects `value`. */
  read(key: string, start: () => PromiseLike<T> | T): KeptRead<T>;
  /** This method forgets one key. A read that goes on ends for its callers, and it serves no later call. */
  drop(key: string): void;
  /** This method forgets each key. */
  clear(): void;
  /** The count of the keys with a read that goes on or with an answer that is not too old. */
  readonly size: number;
}

/**
 * This function makes a keep.
 *
 * - A read that fails, or an answer that is not `good`, serves only the callers that share it. The next call starts a read.
 * - The keep sets no time limit. A read with no end holds its key, so give each read a time limit of its own.
 * - The keep has no timer. An old answer goes away at the next use of the keep.
 *
 * @example
 * const checks = readKeep<Checks>({ name: "checks", keepMs: 60_000, good: (found) => found.complete });
 * const { value } = checks.read(commit, () => readChecks(commit));
 * const soon = await within(value, 4000); // a late read goes on, and the next try joins it
 *
 * @throws RangeError - The time is not a finite number of 0 or more.
 */
export const readKeep = <T>(options: ReadKeepOptions<T>): ReadKeep<T> => {
  const { name, keepMs, good, telemetry, clock = realClock } = options;
  if (!(Number.isFinite(keepMs) && keepMs >= 0)) throw new RangeError(`The time of a keep is a finite number of 0 or more, not ${keepMs}`);
  const going = new Map<string, Promise<T>>();
  /** The ended reads, the oldest end first. Thus a purge stops at the first answer that is not too old. */
  const ended = new Map<string, { readonly value: Promise<T>; readonly at: number }>();

  const purge = (now: number): void => {
    for (const [key, { at }] of ended) {
      if (now - at < keepMs) return;
      ended.delete(key);
    }
  };

  const serves = (value: T): boolean => {
    try {
      return good?.(value) ?? true;
    } catch {
      return false;
    }
  };

  const find = (key: string, start: () => PromiseLike<T> | T): KeptRead<T> => {
    const now = clock.now();
    purge(now);
    const shared = going.get(key);
    if (shared !== undefined) return { value: shared, from: "joined", ageMs: 0 };
    const kept = ended.get(key);
    if (kept !== undefined) return { value: kept.value, from: "kept", ageMs: now - kept.at };

    const load = async (): Promise<ReadEnd<T>> => {
      const value = await start();
      return { value, good: serves(value) };
    };
    const end = telemetry === undefined ? load() : telemetry.load(name, load);
    // The key is free before a caller gets the answer, thus the next call of the caller sees the end of the read.
    const value: Promise<T> = end.then(
      (result) => {
        // after `drop`, a newer read can have the key
        if (going.get(key) === value) {
          going.delete(key);
          if (result.good) ended.set(key, { value, at: clock.now() });
        }
        return result.value;
      },
      (error: unknown) => {
        if (going.get(key) === value) going.delete(key);
        throw error;
      },
    );
    going.set(key, value);
    return { value, from: "new", ageMs: 0 };
  };

  return {
    read(key, start) {
      const found = find(key, start);
      telemetry?.called(name, found);
      return found;
    },
    drop(key) {
      going.delete(key);
      ended.delete(key);
    },
    clear() {
      going.clear();
      ended.clear();
    },
    get size() {
      purge(clock.now());
      return going.size + ended.size;
    },
  };
};
