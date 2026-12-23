/**
 * Each finding that the harness gives for any cell has a text for the page. A page with no texts of its own
 * (pg.ts) thus does not stop at a finding such as "nothing detected it: idle_timeout never fired".
 */
import { describe, expect, it } from "vitest";
import type { Cell, Measured, Verdict } from "../../harness/src/index.ts";
import type { Reading } from "./judged.ts";
import { findingOf, inBand, whyOf } from "./judged.ts";

describe("findingOf", () => {
  it("tells each finding of the harness with no text of the page", () => {
    expect(findingOf("nothing detected it: idle_timeout never fired")).toBe("nothing detected the fault: the timer idle_timeout did not fire");
    expect(findingOf("detected after 1.25 s, where it should recover")).toBe("the fault was detected after 1.25 s, where the prediction has a recovery");
    expect(findingOf("detected after 0.5 s, where the reply should come")).toBe("the fault was detected after 0.5 s, where the prediction has a reply");
    expect(findingOf("detected after 3 s, where nothing should")).toBe("the fault was detected after 3 s, where the prediction has no detection");
    expect(findingOf("it ended without its reference event (fault on the client socket)")).toBe("the run ended without its reference event (fault on the client socket)");
  });

  it("gives the text of the page first", () => {
    expect(findingOf("nothing detected it: keepalive never fired", { findings: [[/^nothing detected it: (.+) never fired$/, (m) => `own ${m[1]}`]] })).toBe("own keepalive");
  });

  it("stops at a finding with no text", () => {
    expect(() => findingOf("a new kind of finding")).toThrow('the finding "a new kind of finding" has no text for the page');
  });
});

describe("the count of the runs in the band", () => {
  const s = (value: number) => ({ value, unit: "s" as const });
  const run = (index: number, elapsed: number | null, finding: string | null = null): Measured =>
    ({ environment: 0, index, elapsed: elapsed === null ? null : s(elapsed), finding, void: null, outcome: { kind: elapsed === null ? "silent" : "eof" } }) as Measured;
  const NOTHING = "nothing detected it: the server ends the connection never fired";
  const measured = [run(0, 0.001), run(1, null, NOTHING), run(2, 0.5), run(3, 0.002, "it ended with ECONNRESET, not EOF")];
  const verdict = {
    counted: 4,
    voided: 0,
    decision: "fails",
    band: { low: s(-0.004), high: s(0.028) },
    median: s(0.002),
    medianInterval: { low: s(0.001), high: s(0.5) },
    outside: [
      { run: "env 0 run 1", why: NOTHING },
      { run: "env 0 run 3", why: "it ended with ECONNRESET, not EOF" },
      { run: "env 0 run 2", why: "0.5 s is outside [-0.004, 0.028] s" },
    ],
    why: "",
  } as Verdict;

  it("leaves out a run that measured no time and a run whose time is outside", () => {
    expect(inBand(verdict, measured)).toBe(2);
  });

  it("does not say that each run is in the band next to a run with no time", () => {
    const cell = { prediction: { detects: true, timer: "the server ends the connection", errno: "EOF", from: "peer-closed", low: s(0), high: s(0.024) } } as Cell;
    const one = { ...verdict, counted: 2, outside: [verdict.outside[0]!] } as Verdict;
    const reading: Reading = { cell, measured: measured.slice(0, 2), verdict: one, warmups: [] };
    expect(whyOf(reading)).toMatch(/^1 of the 2 counted runs are in the band of /);
    expect(whyOf(reading)).toContain("1 of the counted runs have a finding: nothing detected the fault");
  });
});
