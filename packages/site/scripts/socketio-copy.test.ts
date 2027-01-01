/**
 * The page of Socket.IO shows the values of the records of a run of CI. A test here fails when a value of the page
 * is not the value of the record. The first part makes records that follow the predictions, and it puts them through
 * the exporter to the page. The second part holds the newest copy of the site to the same rules.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { quantity } from "@mark1russell7/quantity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Cell, Measured, Run } from "../../harness/src/index.ts";
import SocketIoResults from "../src/components/SocketIoResults.tsx";
import { runUrl, type QueueCopy } from "../src/lib/cell-copy.ts";
import { newestName } from "../src/lib/newest-copy.ts";
import { withRuns } from "./copies.ts";
import { copyProblems, limitCopyOf, type LimitCell } from "./limit-copy.ts";
import { copyOfFolders } from "./limit-export.ts";
import { foundOf, rowOf } from "./limit-records.ts";
import { stringify } from "./records.ts";
import { socketIoRun } from "./socketio-records.ts";
import { socketIoStudy } from "./socketio-study.ts";
import { socketIoTermsOf } from "./socketio-terms.ts";

const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));

/** This function gives the catalog at a HZ. The catalog reads the HZ when it loads, thus it loads again. */
const studyAt = async (hz: number): Promise<LimitCell[]> => {
  vi.resetModules();
  vi.stubEnv("CELLS_HZ", String(hz));
  try {
    return socketIoStudy(await import("../../cells/src/socketio.ts"));
  } finally {
    vi.unstubAllEnvs();
  }
};

const HZ = 1000;
const STUDY = await studyAt(HZ);
const CELLS = STUDY.filter(({ cell }) => cell.prediction.detects === true).map(({ cell }) => cell);
const RUN = "50000000003";
const cellOf = (id: string): Cell => STUDY.find((each) => each.id === id)!.cell;

/** This function gives the copy as the site gets it: through the exporter, the text of the file and the ids of the runs. */
const copyOf = (run: (cell: Cell, index: number) => Run = (cell, index) => socketIoRun(cell, index, HZ), cells = CELLS): QueueCopy =>
  JSON.parse(withRuns(stringify(limitCopyOf(STUDY, foundOf(cells, run), { kernel: "7.0.0", hz: HZ }, [])), [RUN])) as QueueCopy;

/** This function reads the value that the page shows for one term of a cell. It calculates nothing. */
const shownValue = (copy: QueueCopy, id: string, name: string): number | null | undefined => copy.cells.find((cell) => cell.id === id)?.result?.terms.find((term) => term.term === name)?.median;

describe("the page of Socket.IO shows the records of a run", () => {
  const copy = copyOf();
  const html = renderToStaticMarkup(createElement(SocketIoResults, { copy }));

  it("gives each cell of the catalog an ID of its own, and the delivery cells the ID of their plan", () => {
    const ids = STUDY.map((each) => each.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(0, 5)).toEqual(["SIO.1", "SIO.2", "SIO.3", "SIO.4", "SIO.5"]);
    expect(ids).toEqual(expect.arrayContaining(["D1", "D2", "D3", "D4", "U1", "U2", "U3", "U4", "U5"].map((plan) => `SIO.${plan}`)));
  });

  it("shows the prediction and the measured values of each cell, with the link to the run", () => {
    const judged = copy.cells.filter((cell) => cell.result !== null);
    expect(judged.map((cell) => [cell.id, cell.result?.decision, cell.result?.counted])).toEqual(STUDY.filter(({ cell }) => CELLS.includes(cell)).map(({ id }) => [id, "holds", 11]));
    expect(copyProblems(STUDY, copy)).toEqual([]);
    for (const { result } of judged) for (const term of result!.terms) expect(html).toContain(rowOf(term));
    expect(html).toContain(`<a href="${runUrl(RUN)}">${RUN}</a>`);
    // the FIN cell, the cell of the server and a delivery cell each tell what they test
    for (const words of ["The kernel tells the client of the FIN at once.", "Only the timer of the server for a pong", "A stall of the network crosses a stream", "The client drops a connection whose server is alive."]) expect(html).toContain(words);
    // a slow link in time has no detection: its text says that the connection stays
    expect(STUDY.filter(({ cell }) => cell.fault === "netem").map(({ cell, why }) => [cell.prediction.detects, why.includes("the connection stays")])).toEqual([[false, true], [true, false]]);
  });

  it("shows the detection, each wait of the reconnect and the delivery", () => {
    expect(shownValue(copy, "SIO.1", "the time to the detection")).toBeCloseTo(3.00225, 6);
    // the FIN cell refuses three tries: 0.5 s, then 1 s and 2 s
    expect([1, 2, 3].map((n) => Math.round(shownValue(copy, "SIO.4", `the wait before try ${n}`)! * 10) / 10)).toEqual([0.5, 1, 2]);
    // no recovery loses the events of the outage, and a recovery of 30 s loses none
    expect(shownValue(copy, "SIO.D1", "the events that the receiver lost")).toBe(62);
    expect(shownValue(copy, "SIO.D1", "the sessions that the server restored")).toBe(0);
    expect(shownValue(copy, "SIO.D2", "the events that the receiver lost")).toBe(0);
    expect(shownValue(copy, "SIO.D2", "the sessions that the server restored")).toBe(1);
    // 2 retries lose the event in flight, and 3 retries keep it
    expect(shownValue(copy, "SIO.U3", "the events that the receiver lost")).toBe(1);
    expect(shownValue(copy, "SIO.U2", "the events that the receiver lost")).toBe(0);
    // a stall toward the client only: 3 retries give the event one time more, and 2 retries give it one time
    expect(shownValue(copy, "SIO.U4", "the events that the receiver got again")).toBe(1);
    expect(shownValue(copy, "SIO.U5", "the events that the receiver got again")).toBe(0);
    expect(shownValue(copy, "SIO.U5", "the events that the receiver lost")).toBe(0);
  });

  it("moves with a record that changes, and says when the change is outside the prediction", () => {
    const late = copyOf((cell, index) => socketIoRun(cell, index, HZ, { late: 50_000_000 }), [cellOf("SIO.1")]);
    expect(shownValue(late, "SIO.1", "the time to the detection")).toBeCloseTo(3.05225, 6);
    expect(late.cells[0]!.result).toMatchObject({ decision: "fails", why: expect.stringContaining("11 of the 11 counted runs have a finding") });
    expect(late.cells[0]!.result!.terms[0]!.inside).toBe(false);
    const lossy = copyOf((cell, index) => socketIoRun(cell, index, HZ, { lost: 1 }), [cellOf("SIO.U2")]);
    expect(lossy.cells.find((cell) => cell.id === "SIO.U2")!.result).toMatchObject({ decision: "fails" });
    expect(shownValue(lossy, "SIO.U2", "the events that the receiver lost")).toBe(1);
  });

  it("gives the reason of a cell that fails on its median, with no run outside its band", () => {
    // the prediction of the FIN cell is 0 to 1 ms: a run at 2.5 ms is inside the noise, and the median is not inside the prediction
    const slow = copyOf((cell, index) => socketIoRun(cell, index, HZ, { late: 2_000_000 }), [cellOf("SIO.4")]).cells.find((cell) => cell.id === "SIO.4")!.result!;
    expect(slow.decision).toBe("fails");
    expect(slow.why).toContain("No counted run is outside its band, but the interval of the median is not inside the prediction: 11 of 11 runs inside");
    expect(slow.why).not.toContain("is inside each band of the prediction");
  });

  it("reads the same copy from the folder of a shard, and takes only its own cells", async () => {
    const folder = mkdtempSync(join(tmpdir(), "socketio-"));
    vi.stubEnv("CELLS_HZ", String(HZ));
    try {
      const found = foundOf(CELLS, (cell, index) => socketIoRun(cell, index, HZ));
      [...found.values()].forEach(({ record }, index) => writeFileSync(join(folder, `${index}.json`), JSON.stringify(record)));
      writeFileSync(join(folder, "summary.ndjson"), [...found.values()].map(({ summary }) => JSON.stringify(summary)).join("\n"));
      writeFileSync(join(folder, "runner.txt"), `kernel: 7.0.0-1007-azure\nCONFIG_HZ: CONFIG_HZ=${HZ}\n`);
      const read = await copyOfFolders([folder], () => Promise.resolve(STUDY));
      expect(stringify(read)).toBe(stringify(limitCopyOf(STUDY, found, { kernel: "7.0.0", hz: HZ }, [])));
      const own = STUDY.slice(1);
      const part = await copyOfFolders([folder], () => Promise.resolve(own));
      expect(part.cells.map((cell) => cell.id)).toEqual(own.map((each) => each.id));
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true });
    }
  });

  it("finds a number that is not the one of the records, and a copy with no run of CI", () => {
    const changed = JSON.parse(JSON.stringify(copy).replaceAll(":62,", ":40,")) as QueueCopy;
    expect(copyProblems(STUDY, changed)[0]).toBe("the values of the copy are not the values that the exporter read from the records of the run");
    expect(copyProblems(STUDY, { ...copy, workflowRuns: [] })).toEqual(["the copy names no run of CI"]);
  });

  it("counts the drops of a connection that stays, and refuses a cell with no prediction of a detection", () => {
    const stays: Cell = { ...cellOf("SIO.1"), prediction: { detects: false, window: quantity(20, "s") } };
    const runs = [null, quantity(3, "s")].map((elapsed) => ({ elapsed }) as Measured);
    expect(socketIoTermsOf(stays, runs)).toEqual([{ term: "the drops of the connection", unit: "count", low: 0, high: 0, values: [0, 1], median: 0.5, inside: false }]);
    expect(() => socketIoTermsOf({ ...stays, prediction: { detects: null, why: "a measurement" } as Cell["prediction"] }, [])).toThrow("no prediction of a detection");
  });
});

const newest = newestName(readdirSync(DATA), "socketio");

describe("the newest copy of Socket.IO on the site", () => {
  it(newest === null ? "is not there: the page says that the cells have no record" : `${newest} has the values of its records`, async () => {
    const page = renderToStaticMarkup(createElement(SocketIoResults));
    if (newest === null) {
      expect(page).toContain("have no record yet");
      return;
    }
    const copy = JSON.parse(readFileSync(`${DATA}${newest}`, "utf8")) as QueueCopy;
    expect(copyProblems(await studyAt(copy.hz), copy)).toEqual([]);
    expect(page).toBe(renderToStaticMarkup(createElement(SocketIoResults, { copy })));
    expect(page).toContain("https://github.com/metrograph-labs/systems/actions/runs/");
  });
});
