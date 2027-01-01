import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MEMORY_CELLS } from "../../cells/src/memory.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { STAGE_0_CELLS } from "../../cells/src/stage0.ts";
import { adoptSeconds, COST, type Cost, hoursOf, measuredOf, readSeconds, SECONDS_FILE, secondsOfRecord, type Timed, withHours, withMeasured } from "./measured-seconds.ts";

const text = readFileSync(new URL("../../cells/src/refresh-cost.json", import.meta.url), "utf8");
const real = JSON.parse(text) as Cost;
const STAGE_0 = STAGE_0_CELLS.map((cell) => cell.name);
const MEMORY = MEMORY_CELLS.map((cell) => cell.name);
const studies = REFRESHES.map((study) => study.cells);
const RUNS = new Map(studies.flat().map((cell) => [cell.name, cell.runs] as const));

/** The cost before the first round of stage 0 and of the memory. A later round changes the file, and not this test. */
const cost: Cost = { runs: [1], seconds: { "a measured cell": 40 }, planned: { rule: "an estimate", seconds: Object.fromEntries([...STAGE_0, ...MEMORY].map((name) => [name, 900])) } };

const timedOf = (name: string, seconds: number): Timed => {
  const started = Date.parse("2027-01-06T13:00:00.000Z");
  return { code: { commit: "a".repeat(40), dirty: false }, cell: { name, runs: RUNS.get(name) ?? 1 }, at: { started: new Date(started).toISOString(), ended: new Date(started + seconds * 1000).toISOString() } };
};

const PAGE = "packages/site/src/content/docs/results/refresh.mdx";
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** This function moves the cost to the seconds of the records of a run. */
const moved = (run: string, records: readonly Timed[]): Cost => {
  const measured = measuredOf(cost, [run], records, studies);
  return measured === undefined ? cost : withMeasured(cost, measured);
};

/** This function writes one shard for each cell of stage 0, as the workflow uploads it. */
const shardsIn = (folder: string, seconds: number, names: readonly string[] = STAGE_0): readonly string[] =>
  names.map((name, index) => {
    const shard = join(folder, `cells-${index + 1}`);
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, "cell.json"), JSON.stringify(timedOf(name, seconds)));
    writeFileSync(join(shard, "summary.ndjson"), `${JSON.stringify({ name })}\n`);
    writeFileSync(join(shard, "runner.txt"), "kernel: 7.0.0-1\nCONFIG_HZ: CONFIG_HZ=1000\n");
    return shard;
  });

/** This function gives a folder with the cost before round 0 and the real page of the runner hours, and it deletes the folder after its use. */
const inRoot = async (use: (root: string, copies: string, before: Cost) => unknown): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "measured-seconds-"));
  const hz = process.env["CELLS_HZ"];
  try {
    const root = join(folder, "root");
    // stage 0 has an estimate again, as before round 0. The real file also has the key `estimated`, and an indent of 1
    const isStage0 = new Set(STAGE_0);
    const before: Cost = {
      ...real,
      runs: [1],
      seconds: Object.fromEntries(Object.entries(real.seconds).filter(([name]) => !isStage0.has(name))),
      planned: { ...real.planned, seconds: { ...real.planned.seconds, ...cost.planned.seconds } },
    };
    for (const path of [COST, PAGE]) mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, COST), `${JSON.stringify(before, null, 1)}\n`);
    cpSync(join(ROOT, PAGE), join(root, PAGE));
    await use(root, join(folder, "copies"), before);
  } finally {
    if (hz === undefined) delete process.env["CELLS_HZ"];
    else process.env["CELLS_HZ"] = hz;
    rmSync(folder, { recursive: true, force: true });
  }
};

describe("the measured seconds of a round", () => {
  it("move each cell of stage 0 from the estimate to the seconds of its record", () => {
    const next = moved("77", [timedOf("a measured cell", 90), ...STAGE_0.map((name, index) => timedOf(name, 100.4 + index))]);
    expect(next.seconds).toEqual({ "a measured cell": 40, ...Object.fromEntries(STAGE_0.map((name, index) => [name, 100 + index])) });
    expect(Object.keys(next.planned.seconds)).toEqual(MEMORY);
    expect(next.runs).toEqual([1, 77]);
  });

  it("refuse a study with a part of its cells, and name each missing cell", () => {
    const [missing, ...rest] = STAGE_0;
    expect(() => moved("77", rest.map((name) => timedOf(name, 100)))).toThrow(`the run 77 has no record of ${missing}`);
  });

  it("give nothing for a run with no planned cell, and refuse a run ID that is not a number", () => {
    expect(measuredOf(cost, ["77"], [timedOf("a measured cell", 90)], studies)).toBeUndefined();
    for (const runs of [["local"], ["77", ""], []]) expect(() => measuredOf(cost, runs, STAGE_0.map((name) => timedOf(name, 100)), studies)).toThrow("a run ID is a number");
  });

  it("keep the seconds of a cell that an earlier round measured, and then add no run", () => {
    const once = moved("77", STAGE_0.map((name) => timedOf(name, 100)));
    expect(withMeasured(once, { runs: [78], seconds: Object.fromEntries(STAGE_0.map((name) => [name, 999])) })).toBe(once);
  });

  it("refuse the records of a debug run, of a checkout with changes, of two commits and of no commit", () => {
    const withFirst = (change: Partial<Timed>) => () => moved("77", STAGE_0.map((name, index) => ({ ...timedOf(name, 100), ...(index === 0 ? change : {}) })));
    expect(withFirst({ debug: true })).toThrow("the copy cannot name the commit of its code");
    expect(withFirst({ code: { commit: "a".repeat(40), dirty: true } })).toThrow("the checkout has changes");
    expect(withFirst({ code: { commit: "b".repeat(40), dirty: false } })).toThrow("the records disagree on the commit of the code");
    const old = STAGE_0.map((name) => ({ cell: timedOf(name, 100).cell, at: timedOf(name, 100).at }));
    expect(() => moved("77", old)).toThrow("name no commit of their code");
  });

  it("refuse a dispatch with a different count of runs, because its seconds are not those of a round", () => {
    const double = STAGE_0.map((name) => ({ ...timedOf(name, 100), cell: { name, runs: 60 } }));
    expect(() => moved("77", double)).toThrow(`${STAGE_0[0]}: the record has 60 runs, and the plan has 30`);
  });

  it("refuse a record with no length", () => {
    expect(() => secondsOfRecord(timedOf("a cell", 0))).toThrow("no length");
    expect(() => secondsOfRecord({ cell: { name: "a cell", runs: 1 }, at: { started: "", ended: "" } })).toThrow("no length");
  });

  it("go from the shards to the copies, and from there into the cost file, where no other line changes", () =>
    inRoot(async (root, copies, before) => {
      expect(await readSeconds(root, copies, ["77"], shardsIn(join(root, "records"), 60))).toEqual(STAGE_0);
      expect(JSON.parse(readFileSync(join(copies, SECONDS_FILE), "utf8"))).toEqual({ runs: [77], seconds: Object.fromEntries(STAGE_0.map((name) => [name, 60])) });
      expect(adoptSeconds(root, copies, REFRESHES)).toEqual(Object.keys(before.planned.seconds).filter((name) => STAGE_0.includes(name)).map((name) => `${name}: 60 s (the estimate was 900 s)`));
      const planned = Object.fromEntries(Object.entries(before.planned.seconds).filter(([name]) => !STAGE_0.includes(name)));
      const after = { ...before, runs: [...before.runs, 77], seconds: { ...before.seconds, ...Object.fromEntries(STAGE_0.map((name) => [name, 60])) }, planned: { ...before.planned, seconds: planned } };
      expect(readFileSync(join(root, COST), "utf8")).toBe(`${JSON.stringify(after, null, 1)}\n`);
      // a second start finds no cell with an estimate
      expect(adoptSeconds(root, copies, REFRESHES)).toEqual([]);
    }));

  it("write no file for a round with no planned cell, and the adoption then changes nothing", () =>
    inRoot(async (root, copies) => {
      expect(await readSeconds(root, copies, ["77"], shardsIn(join(root, "records"), 60, ["a measured cell"]))).toEqual([]);
      expect(existsSync(join(copies, SECONDS_FILE))).toBe(false);
      const text = readFileSync(join(root, COST), "utf8");
      expect(adoptSeconds(root, copies, REFRESHES)).toEqual([]);
      expect(readFileSync(join(root, COST), "utf8")).toBe(text);
    }));

  it("change the runner hours of the round on its page, which the test of the page holds to the cost file", () =>
    inRoot(async (root, copies) => {
      // each cell takes 2 hours, thus the round gets 12 hours less the estimates of stage 0
      await readSeconds(root, copies, ["77"], shardsIn(join(root, "records"), 7200));
      adoptSeconds(root, copies, REFRESHES);
      const hours = hoursOf(JSON.parse(readFileSync(join(root, COST), "utf8")) as Cost, REFRESHES);
      const rows = readFileSync(join(root, PAGE), "utf8").split("\n").filter((line) => /^\| \d \| \[/.test(line));
      expect(rows.map((row) => Number(row.split("|").at(-2)))).toEqual([...hours.values()]);
      expect(hours.get(0)).toBeGreaterThan(24);
    }));

  it("refuse a page with no row for a round", () => {
    expect(() => withHours("| 0 | [a](../a/) | 3 |\n", new Map([[1, 4]]))).toThrow("no row for the runner hours of round 1");
    expect(withHours("| 0 | [a](../a/) | 3 |\n| 1 | [b](../b/) | 3 |\n", new Map([[1, 14]]))).toBe("| 0 | [a](../a/) | 3 |\n| 1 | [b](../b/) | 14 |\n");
  });

  it("give a cell with no seconds the mean of its study", () => {
    const studyOf = (...names: string[]) => [{ round: 0, cells: names.map((name) => ({ name, runs: 1 })) }];
    const hours: Cost = { runs: [], seconds: { a: 3600 }, planned: { rule: "", seconds: { b: 10_800 } } };
    expect(hoursOf(hours, studyOf("a", "b", "c")).get(0)).toBe(6);
    expect(() => hoursOf(hours, studyOf("c"))).toThrow("has no cell with seconds");
  });

  it("find the real file in the same text form", () => {
    expect(`${JSON.stringify(real, null, 1)}\n`).toBe(text);
  });
});
