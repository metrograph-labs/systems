import { describe, expect, it } from "vitest";
import { LEDGER, TOTAL, entryOf } from "./ledger.ts";

const tally = (key: string) => {
  const { holds, fails, measured, calibration } = entryOf(key).tally;
  return [entryOf(key).cells, holds, fails, measured, calibration];
};

describe("the ledger of the results", () => {
  it("counts the cells of each page as the text of the page gives them", () => {
    expect(tally("calibration")).toEqual([6, 6, 0, 0, 0]);
    expect(tally("cells")).toEqual([12, 12, 0, 0, 0]);
    // faults: "Of the 47 cells, 39 hold ... The other 8 cells are measurements only"
    expect(tally("faults")).toEqual([47, 39, 0, 8, 0]);
    // topologies: "Of the 46 cells, 40 hold against the prediction of the algebra, and 6 are measurements only"
    expect(tally("topologies")).toEqual([46, 40, 0, 6, 0]);
    expect(entryOf("topologies").heldOnRerun).toBe(0);
    expect(tally("sentinel")).toEqual([13, 9, 0, 4, 0]);
    // http: "Of the 39 cells, 38 hold against the prediction of the algebra, and 1 is a measurement only"
    expect(tally("http")).toEqual([39, 38, 0, 1, 0]);
    // mongodb: "Each of the 58 cells holds against the prediction of the algebra"
    expect(tally("mongodb")).toEqual([58, 58, 0, 0, 0]);
    // pg: "74 of the 75 cells hold against the prediction of the algebra, and 1 fails"
    expect(tally("pg")).toEqual([75, 74, 1, 0, 0]);
    // rabbitmq: "Each of the 21 cells holds against the prediction of the algebra"
    expect(tally("rabbitmq")).toEqual([21, 21, 0, 0, 0]);
    // grpc: "Each of the 48 cells holds or is a measurement. 47 cells hold, and the race of two deadlines is a measurement"
    expect(tally("grpc")).toEqual([48, 47, 0, 1, 0]);
    // kind: "Of the 31 cells, 25 hold ... 1 extends the band of its calibration"
    expect(tally("kind")).toEqual([31, 25, 0, 2, 3]);
    expect(entryOf("kind").tally.extend).toBe(1);
    // mesh: "Of the 16 cells, 14 hold and 2 are calibrations", and the one run of 2026-12-18 had no re-run
    expect(tally("mesh")).toEqual([16, 14, 0, 0, 2]);
    expect(entryOf("mesh").heldOnRerun).toBe(0);
    // r3: "Of the 115 cells of the queue, 114 hold and 1 is a measurement only", and 6 canonical cells: 1 holds
    // and 5 measure. Each cell of the run of 2026-12-18 holds at its first run, thus no cell held on a re-run
    expect(tally("r3")).toEqual([121, 115, 0, 6, 0]);
    expect(entryOf("r3").heldOnRerun).toBe(0);
    // port-range: "Each of the 8 cells holds against the prediction of the algebra"
    expect(tally("port-range")).toEqual([8, 8, 0, 0, 0]);
  });

  it("counts the runs of each page as the text of the page gives them", () => {
    // mongodb: "The cells have 638 counted runs, and no run is void"
    expect([entryOf("mongodb").counted, entryOf("mongodb").voided]).toEqual([638, 0]);
    // pg: "The cells have 825 counted runs, and no run is void"
    expect([entryOf("pg").counted, entryOf("pg").voided]).toEqual([825, 0]);
    // rabbitmq: "The cells have 231 counted runs, and no run is void"
    expect([entryOf("rabbitmq").counted, entryOf("rabbitmq").voided]).toEqual([231, 0]);
    // grpc: "The cells counted 528 runs, and no run was void"
    expect([entryOf("grpc").counted, entryOf("grpc").voided]).toEqual([528, 0]);
    // http: "No run of the 429 is void"
    expect([entryOf("http").counted + entryOf("http").voided, entryOf("http").voided]).toEqual([429, 0]);
    // faults: "No run of the 517 is void", and topologies: "no run of the 506 is void"
    expect([entryOf("faults").counted, entryOf("faults").voided]).toEqual([517, 0]);
    expect([entryOf("topologies").counted, entryOf("topologies").voided]).toEqual([506, 0]);
    // kind: "No run of the 341 is void"
    expect([entryOf("kind").counted, entryOf("kind").voided]).toEqual([341, 0]);
    // mesh: "The cells counted 176 runs, and no run was void"
    expect([entryOf("mesh").counted, entryOf("mesh").voided]).toEqual([176, 0]);
    // port-range: "The cells have 32 counted runs, and no run is void"
    expect([entryOf("port-range").counted, entryOf("port-range").voided]).toEqual([32, 0]);
  });

  it("gives the kernel, the clock and the catalogs of each page", () => {
        expect(LEDGER.map((entry) => `${entry.kernel} ${entry.hz}`)).toEqual(["6.6 250", "6.6 250", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000", "7.0 1000"]);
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
    expect([TOTAL.pages, TOTAL.cells]).toEqual([14, 541]);
    expect(TOTAL.tally).toEqual({ holds: 506, fails: 1, extend: 1, measured: 28, calibration: 5 });
    expect(TOTAL.tally.holds + TOTAL.tally.fails + TOTAL.tally.extend + TOTAL.tally.measured + TOTAL.tally.calibration).toBe(TOTAL.cells);
    expect([TOTAL.first, TOTAL.last]).toEqual(["2026-10-13", "2026-12-18"]);
  });
});
