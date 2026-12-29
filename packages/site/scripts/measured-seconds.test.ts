import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MEMORY_CELLS } from "../../cells/src/memory.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { STAGE_0_CELLS } from "../../cells/src/stage0.ts";
import { type Cost, secondsOfRecord, type Timed, withMeasured } from "./measured-seconds.ts";
import { readFolders } from "./records.ts";

const text = readFileSync(new URL("../../cells/src/refresh-cost.json", import.meta.url), "utf8");
const file = JSON.parse(text) as Cost;
const STAGE_0 = STAGE_0_CELLS.map((cell) => cell.name);
const MEMORY = MEMORY_CELLS.map((cell) => cell.name);
const studies = REFRESHES.map((study) => study.cells.map((cell) => cell.name));

/** The cost before the first round of stage 0 and of the memory. A later round changes the file, and not this test. */
const cost: Cost = { runs: [1], seconds: { "a measured cell": 40 }, planned: { rule: "an estimate", seconds: Object.fromEntries([...STAGE_0, ...MEMORY].map((name) => [name, 900])) } };

const recordOf = (name: string, seconds: number): Timed => {
  const started = Date.parse("2027-01-06T13:00:00.000Z");
  return { cell: { name }, at: { started: new Date(started).toISOString(), ended: new Date(started + seconds * 1000).toISOString() } };
};

describe("the measured seconds of a round", () => {
  it("move each cell of stage 0 from the estimate to the seconds of its record", () => {
    const next = withMeasured(cost, "77", [recordOf("a measured cell", 90), ...STAGE_0.map((name, index) => recordOf(name, 100.4 + index))], studies);
    expect(next.seconds).toEqual({ "a measured cell": 40, ...Object.fromEntries(STAGE_0.map((name, index) => [name, 100 + index])) });
    expect(Object.keys(next.planned.seconds)).toEqual(MEMORY);
    expect(next.runs).toEqual([1, 77]);
  });

  it("refuse a study with a part of its cells, and name each missing cell", () => {
    const [missing, ...rest] = STAGE_0;
    expect(() => withMeasured(cost, "77", rest.map((name) => recordOf(name, 100)), studies)).toThrow(`the run 77 has no record of ${missing}`);
  });

  it("refuse a run with no planned cell, and a run ID that is not a number", () => {
    expect(() => withMeasured(cost, "77", [recordOf("a measured cell", 90)], studies)).toThrow("no record of a planned cell");
    expect(() => withMeasured(cost, "local", STAGE_0.map((name) => recordOf(name, 100)), studies)).toThrow("a run ID is a number");
  });

  it("refuse a record of a debug run, and a record with no length", () => {
    expect(() => secondsOfRecord({ ...recordOf("a cell", 9), debug: true })).toThrow("a debug record is not a run of CI");
    expect(() => secondsOfRecord(recordOf("a cell", 0))).toThrow("no length");
    expect(() => secondsOfRecord({ cell: { name: "a cell" }, at: { started: "", ended: "" } })).toThrow("no length");
  });

  it("read the folders of the shards of a run", () => {
    const folder = mkdtempSync(join(tmpdir(), "measured-seconds-"));
    try {
      const folders = STAGE_0.map((name, index) => {
        const shard = join(folder, `cells-${index + 1}`);
        mkdirSync(shard);
        writeFileSync(join(shard, "cell.json"), JSON.stringify(recordOf(name, 60)));
        writeFileSync(join(shard, "summary.ndjson"), `${JSON.stringify({ name })}\n`);
        return shard;
      });
      const records = [...readFolders<Timed, { readonly name: string }>(folders).values()].map((found) => found.record);
      expect(withMeasured(cost, "77", records, studies).seconds).toMatchObject(Object.fromEntries(STAGE_0.map((name) => [name, 60])));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("keep the text form of the file, thus a change shows only the cells that moved", () => {
    expect(`${JSON.stringify(file, null, 1)}\n`).toBe(text);
  });
});
