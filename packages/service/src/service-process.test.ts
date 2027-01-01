import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { memoryOf, ruleDifferences, tableOf, ticksOf } from "../test/contract/compare.ts";
import type { ServiceContract } from "../test/contract/contract.ts";
import { BREAKS, differencesOf, LATE_MS, LOOP, OTHER_METHOD, type Seen, vectorsOf } from "../test/contract/process-suite.ts";

/**
 * These tests hold the suite for a real process, and they start no process. `process-it.test.ts` starts the two programs, in
 * CI only.
 */

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`../contract/${name}`, import.meta.url), "utf8"));
const contract = read("service-contract.json") as ServiceContract;
const rules = read("service-process.json") as {
  readonly loop: { readonly name: string; readonly timeoutMs: number; readonly slowRound: number; readonly slowMs: number; readonly backoff: { readonly base: number } };
  readonly telemetry: { readonly otherMethod: string };
  readonly tolerance: { readonly late: number };
  readonly vectors: { readonly lines: Readonly<Record<string, { readonly input: readonly string[]; readonly output: readonly string[] }>> };
};
const clean = contract.scenarios[0]!;
/** What an observer of a life with no difference sees. */
const kept: Seen = { code: 0, signal: null, afterMs: 1200, parts: clean.parts, phases: clean.phases, answers: [], probes: [] };

describe("the suite of the contract for a real process", () => {
  it("has the tolerance, the loop and the other method of the process rules", () => {
    const { name, timeoutMs, slowRound, slowMs, backoff } = rules.loop;
    expect(LOOP).toEqual({ name, timeoutMs, slowRound, backoffMs: backoff.base });
    expect(slowMs).toBeGreaterThan(timeoutMs);
    expect(LATE_MS).toBe(rules.tolerance.late);
    expect(OTHER_METHOD).toBe(rules.telemetry.otherMethod);
  });

  it("gives each vector with the fields of the process rules", () => {
    const vectors = vectorsOf(contract);
    expect(new Set(vectors.map(({ given }) => given.kind))).toEqual(new Set(Object.keys(rules.vectors.lines)));
    for (const { given, answer } of vectors) {
      const line = rules.vectors.lines[given.kind]!;
      expect([...line.input]).toEqual(expect.arrayContaining(Object.keys(given).filter((name) => name !== "kind")));
      expect(Object.keys(answer)).toEqual(line.output);
    }
  });

  it("names a scenario of the contract for each fault", () => {
    for (const { part } of Object.values(BREAKS)) if (typeof part === "number") expect(contract.scenarios[part]).toBeDefined();
  });

  it("finds no difference in a life that keeps the contract", () => {
    expect(differencesOf(clean, kept)).toEqual([]);
  });

  it.each<[string, Partial<Seen>]>([
    ["a part that did not stop", { parts: clean.parts.slice(0, -1) }],
    ["two phases in the wrong sequence", { phases: [clean.phases[1]!, clean.phases[0]!, ...clean.phases.slice(2)] }],
    ["an answer that the contract does not have", { answers: [503] }],
    ["an exit code", { code: 1 }],
    ["an exit before the hold ended", { afterMs: 999 }],
    ["an exit after the caps and the tolerance", { afterMs: 10_000 + LATE_MS + 1 }],
    ["a life with no signal", { afterMs: null }],
    ["a probe", { probes: ["/readiness: 200, and the contract has 503"] }],
  ])("finds one difference: %s", (_name, change) => {
    expect(differencesOf(clean, { ...kept, ...change })).toHaveLength(1);
  });
});

describe("the numbers of the comparison", () => {
  it("reads the memory in bytes, and refuses a text with no such field", () => {
    expect(memoryOf("Rss:               47840 kB\nPss:   13000 kB\nAnonymous:   10240 kB\n")).toEqual({ rss: 47840 * 1024, anonymous: 10240 * 1024 });
    expect(() => memoryOf("Pss: 1 kB\n")).toThrow("no Rss");
  });

  it("reads the CPU time of a program with a bracket and a space in its name", () => {
    expect(ticksOf("42 (a ) b) S 1 2 3 4 5 6 7 8 9 10 70 5 0 0 20")).toBe(75);
    expect(() => ticksOf("42 (a) S 1 2")).toThrow("no CPU time");
  });

  it("finds each load where the medians break the rule of the memory or of the CPU time", () => {
    const run = (subject: string, rate: number, rss: number, cpuMsPerS: number) => ({ subject, rate, startMs: 1, startCpuMs: 1, memory: { rss: rss * 1024 ** 2, anonymous: 0 }, cpuMsPerS, p99Ms: null, failures: 0 });
    const node = [run("node", 0, 100, 2), run("node", 100, 100, 50)];
    // the limits are in the rules, and a load with no requests has no rule of the CPU time
    expect(ruleDifferences([...node, run("pilot", 0, 25, 3), run("pilot", 100, 25, 50)], "node", "pilot")).toEqual([]);
    expect(ruleDifferences([...node, run("pilot", 0, 26, 3), run("pilot", 100, 25, 51)], "node", "pilot")).toEqual([
      "rule 2 at 0 requests a second: 26.0 MiB, and the limit is 25.0 MiB",
      "rule 3 at 100 requests a second: 51.0 ms of CPU time each second, and the limit is 50.0 ms",
    ]);
  });

  it("gives one row for each load and program, with the median and the range", () => {
    const run = (subject: string, rss: number) => ({ subject, rate: 0, startMs: 10, startCpuMs: 5, memory: { rss: rss * 1024 ** 2, anonymous: 1024 ** 2 }, cpuMsPerS: 0, p99Ms: null, failures: 0 });
    const computer = { cpu: "a processor", cores: 4, node: "v26.0.0", os: "linux", arch: "x64" };
    const rows = tableOf([run("a", 1), run("b", 9), run("a", 3), run("a", 2)], computer).trim().split("\n").slice(2);
    expect(rows).toEqual([
      "| 0 | a | 3 | 2.0 (1.0 to 3.0) | 1.0 (1.0 to 1.0) | 10 (10 to 10) | 5 (5 to 5) | 0.0 (0.0 to 0.0) | none |",
      "| 0 | b | 1 | 9.0 (9.0 to 9.0) | 1.0 (1.0 to 1.0) | 10 (10 to 10) | 5 (5 to 5) | 0.0 (0.0 to 0.0) | none |",
      "",
      "The computer: a processor, 4 processors, Node.js v26.0.0.",
    ]);
  });
});
