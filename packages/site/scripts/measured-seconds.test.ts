import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MEMORY_CELLS } from "../../cells/src/memory.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { STAGE_0_CELLS } from "../../cells/src/stage0.ts";
import { type Cost, measure, secondsOfRecord, type Timed, withMeasured } from "./measured-seconds.ts";

const text = readFileSync(new URL("../../cells/src/refresh-cost.json", import.meta.url), "utf8");
const real = JSON.parse(text) as Cost;
const STAGE_0 = STAGE_0_CELLS.map((cell) => cell.name);
const MEMORY = MEMORY_CELLS.map((cell) => cell.name);
const studies = REFRESHES.map((study) => study.cells.map((cell) => cell.name));

/** The cost before the first round of stage 0 and of the memory. A later round changes the file, and not this test. */
const cost: Cost = { runs: [1], seconds: { "a measured cell": 40 }, planned: { rule: "an estimate", seconds: Object.fromEntries([...STAGE_0, ...MEMORY].map((name) => [name, 900])) } };

const timedOf = (name: string, seconds: number): Timed => {
  const started = Date.parse("2027-01-06T13:00:00.000Z");
  return { code: { commit: "a".repeat(40), dirty: false }, cell: { name }, at: { started: new Date(started).toISOString(), ended: new Date(started + seconds * 1000).toISOString() } };
};

describe("the measured seconds of a round", () => {
  it("move each cell of stage 0 from the estimate to the seconds of its record", () => {
    const next = withMeasured(cost, "77", [timedOf("a measured cell", 90), ...STAGE_0.map((name, index) => timedOf(name, 100.4 + index))], studies);
    expect(next.seconds).toEqual({ "a measured cell": 40, ...Object.fromEntries(STAGE_0.map((name, index) => [name, 100 + index])) });
    expect(Object.keys(next.planned.seconds)).toEqual(MEMORY);
    expect(next.runs).toEqual([1, 77]);
  });

  it("refuse a study with a part of its cells, and name each missing cell", () => {
    const [missing, ...rest] = STAGE_0;
    expect(() => withMeasured(cost, "77", rest.map((name) => timedOf(name, 100)), studies)).toThrow(`the run 77 has no record of ${missing}`);
  });

  it("refuse a run with no planned cell, and a run ID that is not a number", () => {
    expect(() => withMeasured(cost, "77", [timedOf("a measured cell", 90)], studies)).toThrow("no record of a planned cell");
    expect(() => withMeasured(cost, "local", STAGE_0.map((name) => timedOf(name, 100)), studies)).toThrow("a run ID is a number");
  });

  it("refuse the records of a debug run, of a checkout with changes, of two commits and of no commit", () => {
    const withFirst = (change: Partial<Timed>) => () => withMeasured(cost, "77", STAGE_0.map((name, index) => ({ ...timedOf(name, 100), ...(index === 0 ? change : {}) })), studies);
    expect(withFirst({ debug: true })).toThrow("the copy cannot name the commit of its code");
    expect(withFirst({ code: { commit: "a".repeat(40), dirty: true } })).toThrow("the checkout has changes");
    expect(withFirst({ code: { commit: "b".repeat(40), dirty: false } })).toThrow("the records disagree on the commit of the code");
    const old = STAGE_0.map((name) => ({ cell: { name }, at: timedOf(name, 100).at }));
    expect(() => withMeasured(cost, "77", old, studies)).toThrow("name no commit of their code");
  });

  it("refuse a record with no length", () => {
    expect(() => secondsOfRecord(timedOf("a cell", 0))).toThrow("no length");
    expect(() => secondsOfRecord({ cell: { name: "a cell" }, at: { started: "", ended: "" } })).toThrow("no length");
  });

  it("go into the file from the folders of the shards of a run, and no other line of the file changes", async () => {
    const folder = mkdtempSync(join(tmpdir(), "measured-seconds-"));
    try {
      const file = join(folder, "cost.json");
      // the real file has the key `estimated` too, and an indent of 1
      const before = { ...real, ...cost };
      writeFileSync(file, `${JSON.stringify(before, null, 1)}\n`);
      const folders = STAGE_0.map((name, index) => {
        const shard = join(folder, `cells-${index + 1}`);
        mkdirSync(shard);
        writeFileSync(join(shard, "cell.json"), JSON.stringify(timedOf(name, 60)));
        writeFileSync(join(shard, "summary.ndjson"), `${JSON.stringify({ name })}\n`);
        writeFileSync(join(shard, "runner.txt"), "kernel: 7.0.0-1\nCONFIG_HZ: CONFIG_HZ=1000\n");
        return shard;
      });
      const lines = await measure(file, "77", folders);
      expect(lines).toEqual(STAGE_0.map((name) => `${name}: 60 s (the estimate was 900 s)`));
      const after = { ...before, runs: [1, 77], seconds: { ...cost.seconds, ...Object.fromEntries(STAGE_0.map((name) => [name, 60])) }, planned: { rule: "an estimate", seconds: Object.fromEntries(MEMORY.map((name) => [name, 900])) } };
      expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(after, null, 1)}\n`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("find the real file in the same text form", () => {
    expect(`${JSON.stringify(real, null, 1)}\n`).toBe(text);
  });
});
