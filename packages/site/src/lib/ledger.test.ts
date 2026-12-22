import { describe, expect, it } from "vitest";
import { count } from "./format.ts";
import { dayOf, linuxOf, outcomeOf, STUDY_NAMES } from "./figures.ts";
import { LEDGER, TOTAL, entryOf } from "./ledger.ts";

const tally = (key: string) => {
  const { holds, fails, measured, calibration } = entryOf(key).tally;
  return [entryOf(key).cells, holds, fails, measured, calibration];
};

const sumOf = (value: (entry: (typeof LEDGER)[number]) => number): number => LEDGER.reduce((sum, entry) => sum + value(entry), 0);

// A refresh changes the counts of the pages with a copy. Thus these tests compare two reads of the copy, and only the
// pages of the lab machine have fixed numbers.
describe("the ledger of the results", () => {
  it("counts the cells of the two pages of the lab machine as their text gives them", () => {
    expect(tally("calibration")).toEqual([6, 6, 0, 0, 0]);
    expect(tally("cells")).toEqual([12, 12, 0, 0, 0]);
  });

  it("counts the cells and the runs of each page as the page shows them", () => {
    expect([...STUDY_NAMES, "calibration", "cells"].sort()).toEqual(LEDGER.map((entry) => entry.key).sort());
    for (const name of STUDY_NAMES) {
      const entry = entryOf(name);
      const outcome = outcomeOf(name);
      const { holds, fails, extend, measured, calibration } = entry.tally;
      expect(holds + fails + extend + measured + calibration, name).toBe(entry.cells);
      expect(outcome.cells, name).toMatch(holds === entry.cells ? new RegExp(`^Each of the ${entry.cells} cells holds`) : new RegExp(`^Of the ${entry.cells} cells, ${holds} holds? `));
      expect(outcome.failed.length, name).toBe(fails);
      expect(outcome.runs, name).toContain(`${count(entry.counted)} counted runs`);
      expect(outcome.runs, name).toContain(entry.voided === 0 ? "no run is void" : `${count(entry.voided)} run`);
      // a cell that held on a re-run is a cell that holds
      expect(entry.heldOnRerun, name).toBeLessThanOrEqual(holds);
      expect(entry.ranAt, name).toBe(dayOf(name));
      expect(linuxOf(name), name).toBe(`Linux ${entry.kernel}, with HZ ${entry.hz}`);
    }
  });

  it("gives the catalogs of each page", () => {
    expect(entryOf("pg").tags).toEqual(["T01", "T03", "T10"]);
    expect(entryOf("rabbitmq").tags).toEqual(["T01", "T11"]);
    expect(entryOf("grpc").tags).toEqual(["T01", "T03", "T02"]);
    expect(entryOf("r3").tags).toEqual(["T01", "T03"]);
    expect(entryOf("topologies").tags).toEqual(["T03", "T02", "TOX"]);
    expect(entryOf("sentinel").tags).toEqual(["T12"]);
    expect(entryOf("kind").tags).toEqual(["T07", "T18"]);
    expect(entryOf("mesh").tags).toEqual(["T15"]);
    expect(entryOf("port-range").tags).toEqual(["PR"]);
  });

  it("adds the pages into one total", () => {
    expect([TOTAL.pages, TOTAL.cells]).toEqual([14, sumOf((entry) => entry.cells)]);
    for (const decision of ["holds", "fails", "extend", "measured", "calibration"] as const) expect(TOTAL.tally[decision], decision).toBe(sumOf((entry) => entry.tally[decision]));
    expect(TOTAL.tally.holds + TOTAL.tally.fails + TOTAL.tally.extend + TOTAL.tally.measured + TOTAL.tally.calibration).toBe(TOTAL.cells);
    const days = LEDGER.map((entry) => entry.ranAt).sort();
    expect([TOTAL.first, TOTAL.last]).toEqual([days[0], days.at(-1)]);
  });
});
