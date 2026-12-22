/**
 * The isolation ladder measures the cost of each way to keep two runs apart on one machine. The rungs are a process, a
 * worker thread, a container and a pod in a namespace of its own. Each rung starts the same Node program. The cost is the
 * time from the start to the first message of the program, and the memory of one more instance.
 */
import { median, quantile } from "@mark1russell7/rigor-statistics";

/** One started instance of a rung. */
export interface Instance {
  /** This method stops the instance and waits for its end. */
  stop(): Promise<void>;
}

/** A rung of the ladder. */
export interface Rung {
  readonly id: string;
  /** The count of single starts that the timing uses. */
  readonly starts: number;
  /** This method starts one instance and resolves at its first message. `name` is unique in the run. */
  start(name: string): Promise<Instance>;
}

/** The readings that the measure takes from the machine. A test gives its own. */
export interface Machine {
  /** The time in milliseconds of a monotonic clock. */
  now(): number;
  /** The memory in MiB that the kernel can give to a new program (`MemAvailable`). */
  available(): number;
  /** This method waits until the kernel has the memory of the stopped programs again. */
  settle(): Promise<void>;
}

/** The cost of one rung. The raw values stay in the record, so a reader can calculate another quantile. */
export interface RungCost {
  readonly id: string;
  readonly startMs: { readonly n: number; readonly p50: number; readonly p90: number; readonly values: readonly number[] };
  /** The memory in MiB of one instance: the fall of the available memory by `parallel` instances, divided by their count. */
  readonly memoryMiB: { readonly parallel: number; readonly p50: number; readonly values: readonly number[] };
}

/** The settings of a measure. */
export interface IsolationOptions {
  /** The count of instances that are open at once for the memory. */
  readonly parallel: number;
  /** The count of memory rounds. */
  readonly rounds: number;
}

const round = (value: number): number => Math.round(value * 10) / 10;

/** This function gives the MiB of the line `MemAvailable` of /proc/meminfo. */
export const availableOf = (meminfo: string): number => {
  const kib = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  if (kib === undefined) throw new Error("the text has no line MemAvailable");
  return Number(kib) / 1024;
};

/**
 * This function measures one rung. The first start is a warm-up and does not count: it reads the files from the disk.
 * The timed starts are one at a time, so no start waits for another.
 */
export const rungCost = async (rung: Rung, machine: Machine, { parallel, rounds }: IsolationOptions): Promise<RungCost> => {
  await (await rung.start(`${rung.id}-warm`)).stop();
  const times: number[] = [];
  for (let at = 0; at < rung.starts; at += 1) {
    const from = machine.now();
    const instance = await rung.start(`${rung.id}-t${at}`);
    times.push(round(machine.now() - from));
    await instance.stop();
  }
  const memory: number[] = [];
  for (let at = 0; at < rounds; at += 1) {
    await machine.settle();
    const before = machine.available();
    const names = Array.from({ length: parallel }, (_, index) => `${rung.id}-m${at}-${index}`);
    const settled = await Promise.allSettled(names.map((name) => rung.start(name)));
    const open = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const failed = settled.find((result) => result.status === "rejected");
    if (failed === undefined) {
      await machine.settle();
      memory.push(round((before - machine.available()) / parallel));
    }
    await Promise.all(open.map((instance) => instance.stop()));
    if (failed !== undefined) throw new Error(`a parallel start of the rung ${rung.id} failed`, { cause: failed.reason });
  }
  return {
    id: rung.id,
    startMs: { n: times.length, p50: round(quantile(times, 0.5)), p90: round(quantile(times, 0.9)), values: times },
    memoryMiB: { parallel, p50: round(median(memory)), values: memory },
  };
};
