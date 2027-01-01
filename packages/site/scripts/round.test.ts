import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { EGRESS_CELLS, EGRESS_SPECS } from "../../cells/src/egress.ts";
import { MEMORY_CELLS, MEMORY_SPECS } from "../../cells/src/memory.ts";
import { SOCKETIO_CELLS, SOCKETIO_SPECS } from "../../cells/src/socketio.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { STAGE_0_CELLS } from "../../cells/src/stage0.ts";
import { datedName, newestName } from "../src/lib/newest-copy.ts";
import { LIMIT_DAYS } from "../src/lib/stamps.ts";
import { adopt } from "./adopt.ts";
import { start, type Host } from "./open-refresh.ts";
import { dayOfTime, faultsOf, faultsOfSelection, studiesOf, studiesOfCopies, type PlannedStudy } from "./round.ts";
import { socketIoStudy } from "./socketio-study.ts";

const DATA = fileURLToPath(new URL("../src/data", import.meta.url));
const copyTextOf = (name: string): string => readFileSync(join(DATA, name), "utf8");
const copiesOf = (names: readonly string[]): ReadonlyMap<string, string> => new Map(names.map((name) => [name, copyTextOf(name)]));

/**
 * The recorded artifacts of two rounds. Round 2 is whole: the run 51831065001 gave this one copy. Round 1 is not whole:
 * the run 51831062544 gave no copy of the recovery drills, because these drills came into the round two days after it.
 */
const ROUND_2 = copiesOf(["pg-2026-12-26.json"]);
const ROUND_1 = copiesOf(["http-2026-12-25.json", "port-range-2026-12-26.json", "rabbitmq-2026-12-26.json", "sentinel-2026-12-25.json", "topologies-2026-12-25.json"]);
const TODAY = "2026-12-26";

/**
 * These are the faults that the plan of today finds in the two recorded rounds. Each one comes from a change of a catalog
 * after the round. Does a new cell make this test fail? Then add its line here. For a different line, the check is wrong.
 */
const CHANGED_SINCE: readonly string[] = [
  // the study of Socket.IO joined round 1 on 2027-01-01, thus the recorded round has no copy of it
  `socketio: no copy, thus each of its ${SOCKETIO_CELLS.length} cells is missing: ${SOCKETIO_CELLS.map((cell) => `"${cell.name}"`).join(", ")}`,
];

/** This is a copy as a test changes it. */
interface Raw {
  runs?: number;
  ranAt?: string;
  commit?: string;
  workflowRuns?: unknown;
  kernel?: string;
  cells: { name: string; plan?: string; verdict?: { decision?: string; counted: number; voided: number } }[];
}

/**
 * This function gives the plan of a study as it was at the day of a recorded copy. A catalog can get a cell or lose one
 * after that day, and no record can have that change before the next round. Most of the plan stays, or the test fails.
 */
const planAt = (study: PlannedStudy, name: string): PlannedStudy & { readonly name: string; readonly copy: Raw } => {
  const raw = JSON.parse(copyTextOf(name)) as Raw;
  const faults = (cells: Raw["cells"]): readonly string[] => faultsOf([study], new Map([[name, JSON.stringify({ ...raw, cells })]]), datedName(name)?.date ?? "");
  const copy = { ...raw, cells: raw.cells.filter((cell) => !faults([cell]).some((fault) => fault.includes(": the plan has no cell"))) };
  const missing = new Set(faults(copy.cells));
  const cells = study.cells
    .filter((cell) => !missing.has(`${name}: the cell "${cell.name}" is missing`))
    .map((cell) => ({ name: cell.name, runs: Math.min(cell.runs, raw.runs ?? cell.runs) }));
  expect(cells.length, `${name}: the cells of the plan with a record`).toBeGreaterThan(study.cells.length * 0.8);
  return { series: study.series, cells, name, copy };
};

/** These are the plans of a recorded round, from the names of its copies. */
const plansOf = (names: Iterable<string>): readonly PlannedStudy[] => {
  const copies = [...names];
  return studiesOfCopies(copies).map((study) => planAt(study, copies.find((name) => datedName(name)?.series === study.series) ?? ""));
};

/** This function gives the faults of round 2 after a change of its copy. */
const changed = (change: (copy: Raw) => unknown, name = "pg-2026-12-26.json", today = TODAY): readonly string[] => {
  const copy = JSON.parse(copyTextOf("pg-2026-12-26.json")) as Raw;
  change(copy);
  return faultsOf(plansOf(ROUND_2.keys()), new Map([[name, JSON.stringify(copy)]]), today);
};

describe("the check of a round", () => {
  it("accepts the recorded artifact of a whole round", () => {
    expect(faultsOf(plansOf(ROUND_2.keys()), ROUND_2, TODAY)).toEqual([]);
    const whole = new Map([...ROUND_1, ...copiesOf(["recovery-2026-12-23.json"])]);
    expect(faultsOf(plansOf(whole.keys()), whole, TODAY)).toEqual([]);
    // the script of the job uses the plan of today, thus the names and the runs of that plan must agree with the exporters
    expect([...faultsOfSelection("refresh-1", whole, TODAY), ...faultsOfSelection("refresh-2", ROUND_2, TODAY)]).toEqual(CHANGED_SINCE);
  });

  it("refuses the recorded round with no copy of the recovery drills, and names each of their cells", () => {
    const plans = plansOf([...ROUND_1.keys(), "recovery-2026-12-23.json"]);
    const faults = faultsOf(plans, ROUND_1, TODAY);
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatch(/^recovery: no copy, thus each of its \d+ cells is missing: "RD\.1 one node, disk lost/);
    expect(faults[0]).toContain('"RD.100.failover three members');
    expect(faultsOf(studiesOf("refresh-2"), new Map(), TODAY)).toHaveLength(1);
  });

  it("names the one missing cell of each study of the schedule", () => {
    const studies = [...REFRESHES.map(({ exporter, cells }) => ({ series: exporter, cells })), ...OWN_REFRESHES];
    const names = readdirSync(DATA);
    let examined = 0;
    for (const { series, cells } of studies) {
      const name = newestName(names, series);
      // stage 0, the memory, the egress queue and Socket.IO have no copy before their first round: the next test has their names
      if (name === null) continue;
      const { copy, ...plan } = planAt({ series, cells }, name);
      const study = [plan];
      const day = datedName(name)?.date ?? "";
      expect(faultsOf(study, new Map([[name, JSON.stringify(copy)]]), day), name).toEqual([]);
      const missing = copy.cells.map((_, at) => faultsOf(study, new Map([[name, JSON.stringify({ ...copy, cells: copy.cells.toSpliced(at, 1) })]]), day));
      for (const faults of missing) expect(faults, name).toEqual([expect.stringMatching(/: the cell ".*" is missing$/)]);
      // each cell of the plan is missing one time, thus no cell takes the name of a different one
      expect(missing.flat().sort(), name).toEqual(plan.cells.map((cell) => `${name}: the cell "${cell.name}" is missing`).sort());
      examined += 1;
    }
    expect(examined).toBeGreaterThanOrEqual(14);
  });

  it("knows the names of the first copies of stage 0, of the memory, of the egress queue and of Socket.IO", () => {
    const head = { ranAt: "2027-01-06", commit: "a".repeat(40), workflowRuns: ["1"], kernel: "7.0.0", hz: 1000 };
    const verdictOf = (runs: number) => ({ decision: "holds", counted: runs, voided: 0 });
    const round = (series: string, cells: readonly unknown[]): ReadonlyMap<string, string> => new Map([[`${series}-2027-01-06.json`, JSON.stringify({ ...head, cells })]]);
    const stage0 = STAGE_0_CELLS.map((cell) => ({ name: cell.name.replace("CAL stage 0, ", ""), verdict: verdictOf(cell.runs) }));
    const memory = MEMORY_CELLS.map((cell, at) => ({ id: MEMORY_SPECS[at]?.plan, name: MEMORY_SPECS[at]?.name, result: verdictOf(cell.runs) }));
    const egress = EGRESS_CELLS.map((cell, at) => ({ id: EGRESS_SPECS[at]?.plan, name: EGRESS_SPECS[at]?.name, result: verdictOf(cell.runs) }));
    const socketio = socketIoStudy({ SOCKETIO_CELLS, SOCKETIO_SPECS }).map(({ id, name, cell }) => ({ id, name, result: verdictOf(cell.runs) }));
    const check = (series: string, cells: readonly unknown[]): readonly string[] => {
      const copies = round(series, cells);
      return faultsOf(studiesOfCopies(copies.keys()), copies, "2027-01-06");
    };
    expect(check("calibration", stage0)).toEqual([]);
    expect(check("memory", memory)).toEqual([]);
    expect(check("egress", egress)).toEqual([]);
    expect(check("socketio", socketio)).toEqual([]);
    expect(check("socketio", socketio.slice(1))).toEqual([`socketio-2027-01-06.json: the cell "${SOCKETIO_CELLS[0]?.name}" is missing`]);
    expect(check("egress", egress.slice(0, -1))).toEqual([`egress-2027-01-06.json: the cell "${EGRESS_CELLS.at(-1)?.name}" is missing`]);
    // the exporter of the memory writes a cell with no record as a null
    expect(check("memory", memory.with(1, { ...memory[1]!, result: null as never }))).toEqual([`memory-2027-01-06.json: the cell "${MEMORY_CELLS[1]?.name}" is missing`]);
    expect(check("calibration", stage0.slice(1))).toEqual([`calibration-2027-01-06.json: the cell "${STAGE_0_CELLS[0]?.name}" is missing`]);
  });

  it("refuses a cell with too few runs, with no counted run, two times or not in the plan", () => {
    const cellOf = (copy: Raw) => copy.cells.find((cell) => cell.plan === "T01.defaults.122")!;
    expect(changed((copy) => Object.assign(cellOf(copy).verdict ?? cellOf(copy), { counted: 9, voided: 1 }))).toEqual([expect.stringMatching(/the cell "T01\.defaults\.122 .*" has 10 runs of 11$/)]);
    expect(changed((copy) => Object.assign(cellOf(copy).verdict ?? cellOf(copy), { counted: 0, voided: 11 }))).toEqual([expect.stringMatching(/the cell "T01\.defaults\.122 .*" has no counted run$/)]);
    // a void run is a run: the verdict tells that it does not count
    expect(changed((copy) => Object.assign(cellOf(copy).verdict ?? cellOf(copy), { counted: 9, voided: 2 }))).toEqual([]);
    expect(changed((copy) => copy.cells.push(cellOf(copy)))).toEqual([expect.stringMatching(/the cell "T01\.defaults\.122 .*" is there two times$/)]);
    expect(changed((copy) => copy.cells.push({ name: "a cell of a different study", plan: "T99.none.1" }))).toEqual(['pg-2026-12-26.json: the plan has no cell "T99.none.1 a cell of a different study"']);
  });

  it("refuses a copy with a wrong head: its day, its age, its commit, its run and its kernel", () => {
    expect(changed((copy) => (copy.ranAt = "2026-12-25"))).toEqual(["pg-2026-12-26.json: its records are from 2026-12-25, and its name has 2026-12-26"]);
    expect(changed((copy) => (copy.commit = "main"))).toEqual(["pg-2026-12-26.json: it names no commit of its code"]);
    expect(changed((copy) => delete copy.workflowRuns)).toEqual(["pg-2026-12-26.json: it names no run of CI"]);
    expect(changed((copy) => (copy.workflowRuns = []))).toEqual(["pg-2026-12-26.json: it names no run of CI"]);
    expect(changed((copy) => delete copy.kernel)).toEqual(["pg-2026-12-26.json: it names no kernel with its clock"]);
    const day = (after: number): string => dayOfTime(new Date(Date.parse(TODAY) + after * 86_400_000));
    expect(changed(() => {}, undefined, day(LIMIT_DAYS))).toEqual([]);
    expect(changed(() => {}, undefined, day(LIMIT_DAYS + 1))).toEqual([`pg-2026-12-26.json: it is ${LIMIT_DAYS + 1} days old, and the limit of a page is ${LIMIT_DAYS} days`]);
    expect(changed(() => {}, undefined, day(-1))).toEqual(["pg-2026-12-26.json: its day 2026-12-26 is after today, 2026-12-25"]);
  });

  it("refuses a text with no record, two copies of a study and the copy of a different round", () => {
    const pg = copyTextOf("pg-2026-12-26.json");
    const check = (copies: Readonly<Record<string, string>>): readonly string[] => faultsOf(plansOf(ROUND_2.keys()), new Map(Object.entries(copies)), TODAY);
    expect(check({ "pg-2026-12-26.json": pg.slice(0, 900) })).toEqual(["pg-2026-12-26.json: it is not a JSON record"]);
    expect(check({ "pg-2026-12-26.json": '{"cells":{}}' }).at(-1)).toBe("pg-2026-12-26.json: it has no list of cells");
    expect(check({ "pg-2026-12-25.json": pg, "pg-2026-12-26.json": pg })).toEqual(["pg: 2 copies (pg-2026-12-25.json, pg-2026-12-26.json), and a round gives one"]);
    expect(check({ "pg-2026-12-26.json": pg, "http-2026-12-25.json": copyTextOf("http-2026-12-25.json") })).toEqual(["http-2026-12-25.json: no study of this round writes this copy"]);
  });

  it("knows each selection of the schedule, and refuses a different one", () => {
    expect(studiesOf("refresh-0").map((study) => study.series)).toEqual(["mongodb", "faults", "calibration", "egress"]);
    expect(studiesOf("refresh-pulsar").map((study) => study.series)).toEqual(["s2-pulsar"]);
    expect(faultsOfSelection("refresh-4", ROUND_2, TODAY)).toEqual(["the selection refresh-4 has no study"]);
  });
});

/** This function gives a folder with the recorded copy of round 2. `without` tells how many of its first cells are missing. */
const inFolder = (without: number, use: (copies: string, folder: string) => void): void => {
  const folder = mkdtempSync(join(tmpdir(), "site-round-"));
  try {
    const copies = join(folder, "copies");
    mkdirSync(copies);
    const copy = JSON.parse(copyTextOf("pg-2026-12-26.json")) as Raw;
    writeFileSync(join(copies, "pg-2026-12-26.json"), JSON.stringify({ ...copy, cells: copy.cells.slice(without) }));
    use(copies, folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

// No test starts a script in a process of its own. The script of a round pushes a branch, and a test with a broken check did
// that one time. Thus each program is a function that records its call.
describe("the scripts that take the copies of a round", () => {
  const calls: string[] = [];
  const program = (name: string) => (args: readonly string[]) => {
    calls.push(`${name} ${args[0]}`);
    return "";
  };
  const host: Host = { git: program("git"), gh: program("gh"), derive: () => void calls.push("derive"), move: () => (calls.push("move"), []), measure: () => (calls.push("measure"), []) };
  const ENV = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "owner/name", GITHUB_RUN_ID: "77", APP_SLUG: "robot" };
  const MISSING = /pg-2026-12-26\.json: the cell "T01\.defaults\.9 .*" is missing/;

  it("stop before the first program for a round with a missing cell, and name the cell", () => {
    inFolder(1, (copies, folder) => {
      calls.length = 0;
      const summary = join(folder, "summary.md");
      let out = "";
      const code = start(["refresh-2", copies], { ...ENV, GITHUB_STEP_SUMMARY: summary }, host, TODAY, (text) => (out += text));
      expect(code).toBe(1);
      expect(calls).toEqual([]);
      expect(out).toMatch(/^::error title=The round is not whole::/m);
      expect(out).toMatch(MISSING);
      expect(readFileSync(summary, "utf8")).toMatch(MISSING);
      const adopted = adopt(copies, undefined, TODAY, host.move);
      expect("faults" in adopted ? adopted.faults.join("\n") : "").toMatch(MISSING);
      expect(calls).toEqual([]);
    });
  });

  it("refuse a folder with no copy, and a round with no copy of one study", () => {
    calls.length = 0;
    expect(start(["refresh-2", join(tmpdir(), "no-such-folder-of-copies")], ENV, host, TODAY, () => {})).toBe(1);
    expect(adopt(join(tmpdir(), "no-such-folder-of-copies"), undefined, TODAY, host.move)).toEqual({ faults: [expect.stringContaining("has no copy")] });
    inFolder(0, (copies) => {
      expect(adopt(copies, "refresh-1", TODAY, host.move)).toHaveProperty("faults");
      let out = "";
      expect(start(["refresh-4", copies], ENV, host, TODAY, (text) => (out += text))).toBe(1);
      expect(out).toMatch(/^::error title=The round is not whole::the selection refresh-4 has no study$/m);
    });
    expect(calls).toEqual([]);
  });

  it("start the pull request only in a workflow, because a start on a computer drops the changes of its tree", () => {
    calls.length = 0;
    inFolder(0, (copies) => {
      let out = "";
      const { GITHUB_ACTIONS: _flag, ...computer } = ENV;
      expect(start(["refresh-2", copies], computer, host, TODAY, (text) => (out += text))).toBe(2);
      expect(out).toContain("starts only in a workflow of GitHub");
      expect(start(["refresh-2"], ENV, host, TODAY, () => {})).toBe(2);
    });
    expect(calls).toEqual([]);
  });
});
