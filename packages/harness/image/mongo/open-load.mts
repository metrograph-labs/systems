// The open-loop load of a client that tries again, with no driver in it. load-mongo.mts gives it the
// operation and the clock, and open-load.test.ts gives it a model of both. Node removes the types.

/** An arrival is one request of the schedule: its index and its planned time in ms from the start. */
export interface LoadPorts {
  /** This function gives the time in ms from the start of the schedule. */
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** This function writes one line of the client. */
  readonly emit: (ev: string, fields: Readonly<Record<string, unknown>>) => void;
  /** This function does one try of a request. It gives true for a reply in time, and false for a try that failed. */
  readonly attempt: () => Promise<boolean>;
}

/**
 * This function sends each arrival at its planned time, and no send waits for a reply. A request
 * does up to `attempts` tries, one after the other with no pause. `replied` has the status 200 for a
 * request with a reply, and 504 for a request with no try left. It also has the count of the tries.
 * The function resolves at the end of the last request.
 */
export const openLoad = async (times: readonly number[], attempts: number, ports: LoadPorts): Promise<void> => {
  const { now, sleep, emit, attempt } = ports;
  const request = async (i: number): Promise<void> => {
    emit("sent", { i });
    for (let tries = 1; tries <= attempts; tries += 1) {
      if (await attempt()) return emit("replied", { i, status: 200, tries });
    }
    emit("replied", { i, status: 504, tries: attempts });
  };
  const open: Promise<void>[] = [];
  for (const [i, planned] of times.entries()) {
    const wait = planned - now();
    if (wait > 0) await sleep(wait);
    open.push(request(i));
  }
  await Promise.all(open);
};

/** These are the settings of a calibration. */
export interface Calibration {
  /** This number is the capacity that the operation must give, in operations each second. */
  readonly capacity: number;
  /** This number is the size of the operation in the first round. */
  readonly first: number;
  /** This number is the largest size that the data permits. */
  readonly most: number;
  /** This count is the workers of the closed loop. More than one worker keeps the server busy. */
  readonly workers: number;
  /** This time is the length of one round, in ms. */
  readonly ms: number;
  /** This count is the most rounds. */
  readonly rounds: number;
  /** This share is the largest error of the capacity that ends the calibration. */
  readonly tolerance: number;
}

/**
 * This function finds the size of the operation that gives the wanted capacity on this machine. Each
 * round measures the throughput of a closed loop, and it scales the size by that throughput. It
 * throws when no round comes in the tolerance, because a load on a wrong capacity measures nothing.
 */
export const calibrate = async (
  settings: Calibration,
  operate: (size: number) => Promise<void>,
  now: () => number,
): Promise<{ readonly size: number; readonly capacity: number; readonly rounds: number }> => {
  let size = settings.first;
  let read = 0;
  for (let round = 1; round <= settings.rounds; round += 1) {
    const start = now();
    let done = 0;
    const worker = async (): Promise<void> => {
      do {
        await operate(size);
        done += 1;
      } while (now() - start < settings.ms);
    };
    await Promise.all(Array.from({ length: settings.workers }, worker));
    read = (done * 1000) / (now() - start);
    if (Math.abs(read / settings.capacity - 1) <= settings.tolerance) return { size, capacity: read, rounds: round };
    const next = Math.max(1, Math.round((size * read) / settings.capacity));
    if (next > settings.most) throw new Error(`the data has ${settings.most} documents, and this machine needs ${next}`);
    size = next;
  }
  throw new Error(`the capacity is ${read.toFixed(2)} each second after ${settings.rounds} rounds, wanted ${settings.capacity}`);
};
