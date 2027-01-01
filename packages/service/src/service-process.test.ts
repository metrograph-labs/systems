import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { memoryOf, tableOf, ticksOf } from "../test/contract/compare.ts";
import type { ServiceContract } from "../test/contract/contract.ts";
import { BREAKS, differencesOf, LATE_MS, OTHER_METHOD, type Seen, vectorsOf } from "../test/contract/process-suite.ts";

/**
 * These tests hold the suite for a real process, and they start no process. `process-it.test.ts` starts the two programs, in
 * CI only.
 */

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`../contract/${name}`, import.meta.url), "utf8"));
const contract = read("service-contract.json") as ServiceContract;
const rules = read("service-process.json") as {
  readonly telemetry: { readonly otherMethod: string };
  readonly tolerance: { readonly late: number };
  readonly vectors: { readonly lines: Readonly<Record<string, { readonly input: readonly string[]; readonly output: readonly string[] }>> };
};
const clean = contract.scenarios[0]!;
/** What an observer of a life with no difference sees. */
const kept: Seen = { code: 0, signal: null, afterMs: 1200, parts: clean.parts, phases: clean.phases, answers: [], probes: [] };

describe("the suite of the contract for a real process", () => {
  it("has the tolerance and the other method of the process rules", () => {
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
    for (const part of Object.values(BREAKS)) if (typeof part === "number") expect(contract.scenarios[part]).toBeDefined();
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
