/**
 * The page of the egress queue shows the values of the records of a run of CI. A test here fails when a number of the
 * page is not the number of the record. The first part makes records that follow the law, and it puts them through
 * the exporter to the page. The second part holds the newest copy of the site to the same rules.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { valueIn } from "@mark1russell7/quantity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as catalog from "../../cells/src/egress.ts";
import type { Cell, Run } from "../../harness/src/index.ts";
import EgressQueue from "../src/components/EgressQueue.tsx";
import EgressResults from "../src/components/EgressResults.tsx";
import { runUrl, valueText, type QueueCopy } from "../src/lib/cell-copy.ts";
import { newestName } from "../src/lib/newest-copy.ts";
import { EGRESS_PRESETS, egressLenses } from "../src/model/lenses/egress.ts";
import { withRuns } from "./copies.ts";
import { egressStudy } from "./egress-study.ts";
import { copyProblems, limitCopyOf } from "./limit-copy.ts";
import { egressRun, foundOf, rowOf } from "./limit-records.ts";
import { stringify } from "./records.ts";

const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));
const HZ = 1000;
// the law of a qdisc has no HZ, thus one catalog serves each copy
const STUDY = egressStudy(catalog);
const CELLS = STUDY.map(({ cell }) => cell);
const RUN = "50000000002";
const specOf = (cell: Cell) => catalog.EGRESS_SPECS[CELLS.indexOf(cell)]!;

/** This function gives the copy as the site gets it: through the exporter, the text of the file and the ids of the runs. */
const copyOf = (run: (cell: Cell, index: number) => Run = (cell, index) => egressRun(specOf(cell), index, HZ), cells = CELLS): QueueCopy =>
  JSON.parse(withRuns(stringify(limitCopyOf(STUDY, foundOf(cells, run), { kernel: "7.0.0", hz: HZ }, [])), [RUN])) as QueueCopy;

const pageOf = (copy: QueueCopy | null, start: string): string => renderToStaticMarkup(createElement(EgressQueue, { copy, start }));
const shownMedian = (copy: QueueCopy, id: string, name: string): number => {
  const median = copy.cells.find((cell) => cell.id === id)?.result?.terms.find((term) => term.term === name)?.median;
  if (median === undefined || median === null) throw new Error(`${id} has no ${name}`);
  return median;
};

describe("the page of the egress queue shows the records of a run", () => {
  const copy = copyOf();
  const html = renderToStaticMarkup(createElement(EgressResults, { copy }));

  it("shows the law and the measured values of EQ.1 to EQ.7, with the link to the run", () => {
    expect(copy.cells.map((cell) => [cell.id, cell.result?.decision, cell.result?.counted])).toEqual(["EQ.1", "EQ.2", "EQ.3", "EQ.4", "EQ.5", "EQ.6", "EQ.7"].map((id) => [id, "holds", 4]));
    expect(copyProblems(STUDY, copy)).toEqual([]);
    for (const { result } of copy.cells) for (const term of result!.terms) expect(html).toContain(rowOf(term));
    expect(html).toContain(`<a href="${runUrl(RUN)}">${RUN}</a>`);
  });

  it("puts the measured drops in the lane of the qdisc, and the departures in the lane of the device", () => {
    // EQ.2: 10 of 20 drop, and the tenth frame leaves after 10 times 12.112 ms and the late timer of the runs
    const eq2 = pageOf(copy, "eq2");
    expect(eq2).toContain("EQ.2, the datagrams that the qdisc drops");
    expect(eq2).toContain("Measured <strong>10 (median of 4 runs)</strong>");
    expect(shownMedian(copy, "EQ.2", "the last departure")).toBeCloseTo(0.12137, 6);
    expect(eq2).toContain(`Measured <strong>${valueText("s", shownMedian(copy, "EQ.2", "the last departure"))} (median of 4 runs)</strong>`);
    expect(eq2).toContain("EQ.2, the first departure");
  });

  it("names the burst of a departure, and counts it from the start of that burst", () => {
    // EQ.3: burst 1 starts to leave, and burst 2 ends
    const eq3 = pageOf(copy, "eq3");
    for (const name of ["the first departure of burst 1", "the last departure of burst 2"]) {
      expect(eq3).toContain(`EQ.3, ${name}`);
      expect(eq3).toContain(`Measured <strong>${valueText("s", shownMedian(copy, "EQ.3", name))} (median of 4 runs)</strong>`);
    }
    // the timeline counts from the start of burst 1, and burst 2 starts 30 ms after it
    const { settings } = EGRESS_PRESETS.find((preset) => preset.id === "eq3")!;
    const [lane] = egressLenses(copy).device.lanes(settings);
    const dots = lane!.measured.map((each) => (each.at === null ? Number.NaN : valueIn(each.at, "s")));
    expect(dots).toHaveLength(2);
    expect(dots[0]).toBeCloseTo(shownMedian(copy, "EQ.3", "the first departure of burst 1"), 9);
    expect(dots[1]).toBeCloseTo(shownMedian(copy, "EQ.3", "the last departure of burst 2") + 0.03, 9);
    // EQ.7: a burst of one datagram has one departure
    const eq7 = pageOf(copy, "eq7");
    for (const name of ["the departure of burst 1", "the departure of burst 3"]) expect(eq7).toContain(`EQ.7, ${name}`);
  });

  it("shows no measured value at other settings, for a ring or with no copy", () => {
    for (const start of ["defaults", "silent", "ring", "ring-hidden"]) expect(pageOf(copy, start), start).not.toContain("Measured <strong>");
    expect(pageOf(null, "eq1")).not.toContain("Measured <strong>");
  });

  it("has a preset with the settings of each cell", () => {
    expect(EGRESS_PRESETS.flatMap((preset) => preset.cell ?? [])).toEqual(copy.cells.map((cell) => cell.id));
  });

  it("moves with a record that changes, and says when the change is outside the law", () => {
    // one run gives each departure 1 ms later
    const later = (runs: readonly number[], ns: number): QueueCopy =>
      copyOf((cell, index) => {
        const run = egressRun(specOf(cell), index, HZ);
        return runs.includes(index) ? { ...run, events: run.events.map((event) => (typeof event["left"] === "number" ? { ...event, left: event["left"] + ns } : event)) } : run;
      }, [CELLS[0]!]);
    const values = (of: QueueCopy) => of.cells[0]!.result!.terms.find((term) => term.term === "the last departure")!.values.map((value) => value!);
    expect(values(later([3], 1_000_000))[3]! - values(copy)[3]!).toBeCloseTo(0.001, 9);
    expect(later([0, 1, 2, 3], 5_000_000).cells[0]!.result).toMatchObject({ decision: "fails", why: expect.stringContaining("4 of the 4 counted runs have a finding") });
  });

  it("finds a number that is not the one of the records", () => {
    const text = JSON.stringify(copy);
    const last = shownMedian(copy, "EQ.1", "the last departure");
    const changed = JSON.parse(text.replaceAll(String(last), "0.1213")) as QueueCopy;
    expect(copyProblems(STUDY, changed)[0]).toBe("the values of the copy are not the values that the exporter read from the records of the run");
    expect(copyProblems(STUDY, { ...copy, workflowRuns: [] })).toEqual(["the copy names no run of CI"]);
  });
});

const newest = newestName(readdirSync(DATA), "egress");

describe("the newest copy of the egress queue on the site", () => {
  it(newest === null ? "is not there: the page says that the cells have no record" : `${newest} has the values of its records`, () => {
    const page = renderToStaticMarkup(createElement(EgressResults));
    if (newest === null) {
      expect(page).toContain("have no record yet");
      return;
    }
    const copy = JSON.parse(readFileSync(`${DATA}${newest}`, "utf8")) as QueueCopy;
    expect(copyProblems(STUDY, copy)).toEqual([]);
    expect(page).toBe(renderToStaticMarkup(createElement(EgressResults, { copy })));
    expect(page).toContain("https://github.com/metrograph-labs/systems/actions/runs/");
  });
});
