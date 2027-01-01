// The comparison of two programs of the service contract: the resident memory, the start time and the CPU time at each load.
// Each run is a fresh process, and the sequence of the subjects turns at each round. The numbers of a shared computer have no
// value, thus only CI reads them. Linux only: the numbers come from /proc.

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { performance } from "node:perf_hooks";
import { type Completion, constant, latencyQuantile, measureLoad, schedule } from "@mark1russell7/rigor-chaos";
import { benchEnv } from "@mark1russell7/rigor-bench/fresh";
import { median } from "@mark1russell7/rigor-statistics";
import { type Subject, ask, startSubject } from "./process-suite.ts";

const MIB = 1024 * 1024;
/** A program that does not pass its startup probe in this time is an error. */
const STARTUP_MS = 20_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** This is the memory of a process in bytes, from `/proc/<pid>/smaps_rollup`. */
export interface Memory {
  /** The resident memory, with each shared page in full. */
  readonly rss: number;
  /** The resident memory that no file holds: the heap, the stacks and the compiled code. */
  readonly anonymous: number;
}

/** This function reads the memory from the text of `smaps_rollup`. It throws when a field is not there: no read is not zero. */
export const memoryOf = (text: string): Memory => {
  const field = (name: string): number => {
    const found = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(text);
    if (found === null) throw new Error(`smaps_rollup has no ${name}`);
    return Number(found[1]) * 1024;
  };
  return { rss: field("Rss"), anonymous: field("Anonymous") };
};

/** This function reads the CPU time of a process in ticks, in user mode and in the kernel, from the text of `/proc/<pid>/stat`. */
export const ticksOf = (text: string): number => {
  // the name of the program can have spaces and brackets, thus the fields count from the last bracket
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[11]) + Number(fields[12]);
  if (!Number.isFinite(ticks)) throw new Error("stat has no CPU time");
  return ticks;
};

/** One run of one subject at one load. */
export interface Run {
  readonly subject: string;
  /** The requests each second. */
  readonly rate: number;
  /** The time from the start of the process to the first pass of the startup probe. */
  readonly startMs: number;
  readonly memory: Memory;
  /** The CPU time of the process in the time of the load, for each second of the load. */
  readonly cpuMsPerS: number;
  /** The CPU time of the process before the load. */
  readonly startCpuMs: number;
  /** This value is null at the load 0. */
  readonly p99Ms: number | null;
  /** The requests with no answer 200. */
  readonly failures: number;
}

/** This function starts the subject, gives it one load, and reads its numbers. */
export const measure = async (subject: Subject, rate: number, ms: number): Promise<Run> => {
  const msPerTick = 1000 / Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
  const running = startSubject(subject);
  const agent = new Agent({ keepAlive: true, maxSockets: 32 });
  try {
    const health = (await running.until((line) => line["part"] === "listen health"))!["port"] as number;
    while ((await ask(health, "GET", "/startup").catch(() => null))?.status !== 200) {
      if (running.child.exitCode !== null || running.child.signalCode !== null)
        throw new Error(`${subject.name} ended in its startup: the code ${running.child.exitCode}, the signal ${running.child.signalCode}`);
      if (performance.now() - running.startedAt > STARTUP_MS) throw new Error(`${subject.name} did not end its startup in ${STARTUP_MS} ms`);
      await sleep(1);
    }
    const startMs = performance.now() - running.startedAt;
    const http = (await running.until((line) => line["part"] === "start http"))!["port"] as number;
    const cpu = (): number => ticksOf(readFileSync(`/proc/${running.child.pid}/stat`, "utf8")) * msPerTick;
    const before = cpu();
    let failures = 0;
    let p99Ms: number | null = null;
    if (rate === 0) await sleep(ms);
    else {
      const plan = schedule(constant(rate, ms), { arrivals: "poisson", seed: `service-contract-${rate}` });
      const start = performance.now();
      const now = (): number => performance.now() - start;
      const completions: Promise<Completion>[] = [];
      for (const [index, at] of plan.times.entries()) {
        if (at > now()) await sleep(at - now());
        const sent = now();
        completions.push(
          new Promise((resolve) => {
            const ended = (good: boolean): void => {
              if (!good) failures += 1;
              resolve({ index, sent, done: good ? now() : null });
            };
            const call = request({ host: "127.0.0.1", port: http, path: "/things", agent }, (response) => {
              response.resume();
              response.on("end", () => ended(response.statusCode === 200));
              response.on("error", () => ended(false));
            });
            call.on("error", () => ended(false));
            call.end();
          }),
        );
      }
      const done = await Promise.all(completions);
      p99Ms = latencyQuantile(measureLoad(plan, done, now()), 0.99);
      if (now() < ms) await sleep(ms - now());
    }
    // the memory is read while the process has its load behind it and its connections open
    const memory = memoryOf(readFileSync(`/proc/${running.child.pid}/smaps_rollup`, "utf8"));
    return { subject: subject.name, rate, startMs, memory, startCpuMs: before, cpuMsPerS: (cpu() - before) / (ms / 1000), p99Ms, failures };
  } finally {
    agent.destroy();
    running.child.kill("SIGKILL");
    await (running.child.exitCode === null && running.child.signalCode === null ? once(running.child, "exit") : undefined);
  }
};

/** This function measures each subject at each rate in each round. The sequence of the subjects turns at each round. */
export const compare = async (subjects: readonly Subject[], rates: readonly number[], rounds: number, ms: number): Promise<readonly Run[]> => {
  const runs: Run[] = [];
  for (let round = 0; round < rounds; round += 1)
    for (const rate of rates)
      for (let at = 0; at < subjects.length; at += 1) runs.push(await measure(subjects[(at + round) % subjects.length]!, rate, ms));
  return runs;
};

/** The pilot can use at most this part of the resident memory of Node.js: the rule 2 of docs/SERVICE-CONTRACT.md. */
export const MEMORY_SHARE = 1 / 4;

/**
 * This function tells each load where the medians break the rule 2 or the rule 3 of docs/SERVICE-CONTRACT.md. The rule 2 compares the
 * resident memory at each load, and the rule 3 compares the CPU time at each load with requests.
 */
export const ruleDifferences = (runs: readonly Run[], base: string, pilot: string): readonly string[] => {
  const rates = [...new Set(runs.map(({ rate }) => rate))];
  return rates.flatMap((rate) => {
    const middle = (subject: string, of: (run: Run) => number): number => median(runs.filter((run) => run.rate === rate && run.subject === subject).map(of));
    const [memory, limit] = [middle(pilot, (run) => run.memory.rss), middle(base, (run) => run.memory.rss) * MEMORY_SHARE];
    const [cpu, most] = [middle(pilot, (run) => run.cpuMsPerS), middle(base, (run) => run.cpuMsPerS)];
    // the two forms find a median that is not a number too
    return [
      ...(memory <= limit ? [] : [`rule 2 at ${rate} requests a second: ${(memory / MIB).toFixed(1)} MiB, and the limit is ${(limit / MIB).toFixed(1)} MiB`]),
      ...(rate === 0 || cpu <= most ? [] : [`rule 3 at ${rate} requests a second: ${cpu.toFixed(1)} ms of CPU time each second, and the limit is ${most.toFixed(1)} ms`]),
    ];
  });
};

const cell = (values: readonly (number | null)[], places: number): string => {
  const known = values.filter((value) => value !== null);
  if (known.length === 0) return "none";
  const [low, middle, high] = [Math.min(...known), median(known), Math.max(...known)].map((value) => value.toFixed(places));
  return `${middle} (${low} to ${high})`;
};

/**
 * This function gives the runs as a Markdown table: the median of each number, with the lowest and the highest one. The line below
 * the table names the computer, because the CPU times of two models do not compare.
 */
export const tableOf = (runs: readonly Run[], { cpu, cores, node } = benchEnv()): string => {
  const keys = [...new Set(runs.map(({ rate, subject }) => JSON.stringify([rate, subject])))];
  const rows = keys.map((key) => {
    const [rate, subject] = JSON.parse(key) as [number, string];
    const of = runs.filter((run) => run.rate === rate && run.subject === subject);
    const numbers = [
      cell(of.map(({ memory }) => memory.rss / MIB), 1),
      cell(of.map(({ memory }) => memory.anonymous / MIB), 1),
      cell(of.map(({ startMs }) => startMs), 0),
      cell(of.map(({ startCpuMs }) => startCpuMs), 0),
      cell(of.map(({ cpuMsPerS }) => cpuMsPerS), 1),
      cell(of.map(({ p99Ms }) => p99Ms), 1),
    ];
    return `| ${[rate, subject, of.length, ...numbers].join(" | ")} |`;
  });
  return [
    "| Requests a second | Program | Runs | Resident MiB | Anonymous MiB | Start ms | CPU ms of the start | CPU ms each second of load | p99 ms |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `The computer: ${cpu}, ${cores} processors, Node.js ${node}.`,
    "",
  ].join("\n");
};
