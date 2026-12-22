import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Shown, timingText } from "../components/TimerTable.tsx";
import harness from "../data/harness-2026-10-13.json";
import { TIMERS } from "./timers.ts";
import { hasTiming, jiffies, timersFrom, type RunnerCopy, type TimedCopyCell } from "./timing.ts";

const timed = (name: string, onSlot: number, twoOrMore: number, mostBehind: number, reason: string | null = null): TimedCopyCell => ({
  name,
  timers: { firings: onSlot + twoOrMore, onSlot, oneBehind: 0, twoOrMore, owned: 0, mostBehind },
  verdict: { voided: reason === null ? 0 : 1 },
  runs: [{ void: null }, { void: reason }],
});
const LATE = "its keepalive timer ran 9 jiffies behind its wheel slot: the VM delayed it, not the kernel";
const runner = (cells: readonly TimedCopyCell[]): RunnerCopy => ({ ranAt: "2027-01-06", kernel: "7.0.0", hz: 1000, cells });

describe("the study of the timers", () => {
  it("takes the copy of the runners when each of its cells has the firings", () => {
    const study = timersFrom(runner([timed("a", 10, 0, 1), timed("b", 5, 2, 9, LATE)]), harness);
    expect(study).toMatchObject({ runner: true, ranAt: "2027-01-06", hz: 1000 });
    expect(study.total).toEqual({ name: "All 2 cells", firings: 17, onSlot: 15, oneBehind: 0, twoOrMore: 2, owned: 0, mostBehind: 9, runs: 4, voided: 1, late: 1 });
  });

  it("shows the runs of the lab machine while a cell of the copy has no firings", () => {
    const { timers: _timers, ...bare } = timed("b", 1, 0, 0);
    expect(hasTiming({ cells: [timed("a", 1, 0, 0), bare] })).toBe(false);
    expect(hasTiming({ cells: [] })).toBe(false);
    const study = timersFrom(runner([timed("a", 1, 0, 0), bare]), harness);
    expect(study).toMatchObject({ runner: false, ranAt: "2026-10-13", hz: 250 });
    expect(study.total).toMatchObject({ name: "All 12 cells", firings: 1019, onSlot: 977, oneBehind: 37, twoOrMore: 5, mostBehind: 103, runs: 132, late: 1 });
  });

  it("writes the jiffies with their time at the HZ of the runs", () => {
    expect([jiffies(1, 1000), jiffies(103, 250)]).toEqual(["1 jiffy (1 ms)", "103 jiffies (412 ms)"]);
  });

  it("gives each number that the page shows in a sentence", () => {
    const text = readFileSync(new URL("../content/docs/results/timers.mdx", import.meta.url), "utf8");
    const shown = [...text.matchAll(/<Timing show="(\w+)" \/>/g)].map((use) => use[1] as Shown);
    expect(new Set(shown)).toEqual(new Set(["day", "place", "kernel", "cells", "onSlot", "firings", "oneBehind", "twoOrMore", "worst", "runs", "late", "owned"]));
    for (const show of shown) expect(timingText(show), show).toMatch(/\S/);
    expect(timingText("worst")).toBe(jiffies(TIMERS.total.mostBehind, TIMERS.hz));
  });
});
