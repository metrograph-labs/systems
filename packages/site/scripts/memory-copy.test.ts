/**
 * The page of the memory shows the values of the records of a run of CI. A test here fails when a value of the
 * page is not the value of the record. The first part makes records that follow the law, and it puts them through
 * the exporter to the page. The second part holds the newest copy of the site to the same rules.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Cell, Run } from "../../harness/src/index.ts";
import MemoryGrowth from "../src/components/MemoryGrowth.tsx";
import MemoryResults from "../src/components/MemoryResults.tsx";
import { runUrl, valueText, type QueueCopy } from "../src/lib/cell-copy.ts";
import { newestName } from "../src/lib/newest-copy.ts";
import { MEMORY_PRESETS } from "../src/model/lenses/memory.ts";
import { withRuns } from "./copies.ts";
import { copyProblems, limitCopyOf, type LimitCell } from "./limit-copy.ts";
import { foundOf, memoryRun, rowOf } from "./limit-records.ts";
import { memoryStudy } from "./memory-study.ts";
import { middle, round, stringify } from "./records.ts";

const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));

/** This function gives the catalog at a HZ. The catalog reads the HZ when it loads, thus it loads again. */
const studyAt = async (hz: number): Promise<LimitCell[]> => {
  vi.resetModules();
  vi.stubEnv("CELLS_HZ", String(hz));
  try {
    return memoryStudy(await import("../../cells/src/memory.ts"));
  } finally {
    vi.unstubAllEnvs();
  }
};

const HZ = 1000;
const STUDY = await studyAt(HZ);
const CELLS = STUDY.map(({ cell }) => cell);
const RUN = "50000000001";

/** This function gives the copy as the site gets it: through the exporter, the text of the file and the ids of the runs. */
const copyOf = (run: (cell: Cell, index: number) => Run = (cell, index) => memoryRun(cell, index, HZ), cells = CELLS): QueueCopy =>
  JSON.parse(withRuns(stringify(limitCopyOf(STUDY, foundOf(cells, run), { kernel: "7.0.0", hz: HZ }, [])), [RUN])) as QueueCopy;

/** This function gives the longest step of a growth cell in the records, in seconds: the step at the cap of the sleep. */
const longestOf = (cell: Cell, index: number): number => round(Math.max(...memoryRun(cell, index, HZ).events.flatMap((event) => (event.ev === "step" ? [Number(event["ns"])] : []))) / 1e9);

describe("the page of the memory shows the records of a run", () => {
  const copy = copyOf();
  const html = renderToStaticMarkup(createElement(MemoryResults, { copy }));

  it("shows the law and the measured values of MEM.1 to MEM.5", () => {
    expect(copy.cells.map((cell) => [cell.id, cell.result?.decision, cell.result?.counted])).toEqual(["MEM.1", "MEM.2", "MEM.3", "MEM.4", "MEM.5"].map((id) => [id, "holds", 4]));
    expect(copyProblems(STUDY, copy)).toEqual([]);
    for (const { result } of copy.cells) for (const term of result!.terms) expect(html).toContain(rowOf(term));
  });

  it("links the run of CI that measured the values", () => {
    expect(html).toContain(`<a href="${runUrl(RUN)}">${RUN}</a>`);
    expect(copyProblems(STUDY, { ...copy, workflowRuns: [] })).toEqual(["the copy names no run of CI"]);
  });

  it("gives the time of the record, and moves with a record that changes", () => {
    const longest = (of: QueueCopy): readonly (number | null)[] => of.cells[0]!.result!.terms.find((term) => term.term === "the longest step at the cap of the sleep")!.values;
    expect(longest(copy)).toEqual([0, 1, 2, 3].map((index) => longestOf(CELLS[0]!, index)));
    // one run sleeps 5 ms more at its last step
    const slower = copyOf((cell, index) => {
      const run = memoryRun(cell, index, HZ);
      const last = run.events.findLastIndex((event) => event.ev === "step");
      return index !== 2 ? run : { ...run, events: run.events.map((event, at) => (at === last ? { ...event, ns: Number(event["ns"]) + 5_000_000 } : event)) };
    }, [CELLS[0]!]);
    expect(longest(slower)[2]).toBe(round(longestOf(CELLS[0]!, 2) + 0.005));
  });

  it("puts the median of a cell in the lane that has its law, only at the settings of the cell", () => {
    const [throttled, killed] = [copy.cells[0]!, copy.cells[2]!].map((cell) => cell.result!.terms);
    const mem1 = renderToStaticMarkup(createElement(MemoryGrowth, { copy, start: "mem1" }));
    const longest = middle([0, 1, 2, 3].map((index) => longestOf(CELLS[0]!, index)));
    expect(throttled![2]!.median).toBe(longest);
    // the text of the median is not the text of an end of the band
    expect(valueText("s", longest)).toBe("2.01 s");
    expect(mem1).toContain(`Measured <strong>${valueText("s", longest)} (median of 4 runs)</strong>`);
    expect(mem1).toContain("the sleep that memory.pressure does not count");
    const mem3 = renderToStaticMarkup(createElement(MemoryGrowth, { copy, start: "mem3" }));
    expect(killed!.find((term) => term.term === "the kills of the task b")?.median).toBe(1);
    expect(mem3).toContain("MEM.3, the kills of the task b");
    expect(mem3).not.toContain("the kills of the task a");
    expect(renderToStaticMarkup(createElement(MemoryGrowth, { copy }))).not.toContain("Measured <strong>");
    expect(renderToStaticMarkup(createElement(MemoryGrowth, { copy: { ...copy, hz: 250 }, start: "mem1" }))).not.toContain("Measured <strong>");
  });

  it("has a preset with the limits and the programs of each cell", () => {
    expect(MEMORY_PRESETS.flatMap((preset) => preset.cell ?? [])).toEqual(copy.cells.map((cell) => cell.id));
  });

  it("finds a value, a median or a band that is not the one of the records", () => {
    const changed = (path: "values" | "median" | "low", value: unknown): QueueCopy => {
      const next = structuredClone(copy) as unknown as { cells: { result: { terms: Record<string, unknown>[] } }[] };
      next.cells[0]!.result.terms[2]![path] = value;
      return next as unknown as QueueCopy;
    };
    const [seal] = copyProblems(STUDY, changed("values", [2.0015, 2.0015, 2.0015, 2.0015]));
    expect(seal).toBe("the values of the copy are not the values that the exporter read from the records of the run");
    // a hand edit that gives the values and their median together: only the seal finds it
    const both = structuredClone(changed("values", [2.0015, 2.0015, 2.0015, 2.0015])) as unknown as { cells: { result: { terms: { median: number }[] } }[] };
    both.cells[0]!.result.terms[2]!.median = 2.0015;
    expect(copyProblems(STUDY, both as unknown as QueueCopy)).toEqual([seal]);
    expect(copyProblems(STUDY, changed("median", 1.9))).toEqual([seal, expect.stringContaining("the median is 1.9, and its runs give")]);
    expect(copyProblems(STUDY, changed("low", 0))).toEqual([seal, expect.stringContaining("and the catalog gives")]);
  });

  it("asks for a seal from the first copy after the exporter that writes one", () => {
    const { seal: _seal, ...open } = copy;
    expect(copyProblems(STUDY, open)).toHaveLength(1);
    expect(copyProblems(STUDY, { ...open, ranAt: "2026-12-30" })).toEqual([]);
    // the older exporter also had no term of the pressure
    const fewer = { ...open, cells: open.cells.map((cell) => (cell.result === null ? cell : { ...cell, result: { ...cell.result, terms: cell.result.terms.filter((term) => !term.term.includes("memory.pressure")) } })) };
    expect(copyProblems(STUDY, { ...fewer, ranAt: "2026-12-30" })).toEqual([]);
    // no other term can be missing from it
    const none = { ...open, ranAt: "2026-12-30", cells: open.cells.map((cell) => ({ ...cell, result: { ...cell.result!, terms: [] } })) };
    expect(copyProblems(STUDY, none)).toHaveLength(5);
    expect(copyProblems(STUDY, fewer)).toContain("MEM.1: the copy has 4 terms, and the law has 5");
  });

  it("keeps the place of a cell with no record, and stops at another prediction or no record", () => {
    const one = copyOf(undefined, [CELLS[1]!]);
    expect(one.cells.map((cell) => cell.result === null)).toEqual([true, false, true, true, true]);
    expect(copyProblems(STUDY, one)).toEqual([]);
    const found = foundOf([CELLS[1]!], (cell, index) => memoryRun(cell, index, HZ));
    const other = STUDY.map((each) => ({ ...each, cell: { ...each.cell, prediction: { ...each.cell.prediction, why: "another law" } as Cell["prediction"] } }));
    expect(() => limitCopyOf(other, found, { kernel: "7.0.0", hz: HZ }, [])).toThrow("the prediction of the record is not the prediction of the catalog at HZ 1000");
    expect(() => limitCopyOf(STUDY, new Map(), { kernel: "7.0.0", hz: HZ }, [])).toThrow("no record of a cell of the study");
  });
});

const newest = newestName(readdirSync(DATA), "memory");

describe("the newest copy of the memory on the site", () => {
  it(newest === null ? "is not there: the page says that the cells have no record" : `${newest} has the values of its records`, async () => {
    const page = renderToStaticMarkup(createElement(MemoryResults));
    if (newest === null) {
      expect(page).toContain("have no record yet");
      return;
    }
    const copy = JSON.parse(readFileSync(`${DATA}${newest}`, "utf8")) as QueueCopy;
    expect(copyProblems(await studyAt(copy.hz), copy)).toEqual([]);
    expect(page).toBe(renderToStaticMarkup(createElement(MemoryResults, { copy })));
    expect(page).toContain("https://github.com/metrograph-labs/systems/actions/runs/");
  });
});
