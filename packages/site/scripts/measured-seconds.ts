// The measured seconds of the cells that had only an estimate: packages/cells/src/refresh-cost.json.
//
//   pnpm exec tsx packages/site/scripts/measured-seconds.ts read <copies folder> <run> <records folder>...
//   pnpm exec tsx packages/site/scripts/measured-seconds.ts adopt <copies folder>
//
// The plan of the refresh gives each cell its seconds, and a test keeps each shard below its limit with them. A cell that
// no round has operated has an estimate under the key `planned`. The first round of such a cell measures it.
//
// The job export of a round does the two steps. The script refresh.ts starts `read` on the records of all the shards. It
// takes the start and the end of each record of a planned cell, and it writes the seconds next to the copies. Thus the
// artifact refresh has them, also after GitHub deletes the records. The scripts open-refresh.ts and adopt.ts start
// `adopt` after the move of the pages. It moves each planned cell to its measured seconds, and it adds the ID of the run.
// Then it writes the runner hours of each round on the page results/refresh. A cell with measured seconds keeps them.
//
// A study with a record for only a part of its planned cells stops `read`, and it names each missing cell. It also stops
// at a record that names no commit of its code, at a checkout with changes, and at records of two commits. A record with a
// count of runs that is not the count of the plan stops it too, because its seconds are not those of a round. The records do
// not name their run, thus the caller gives its ID. For a round of an earlier day, a person downloads its records:
//
//   gh run download <run> -R metrograph-labs/systems -p 'cells-*' -D <records folder>

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecordCode } from "../../harness/src/index.ts";
import { commitOf, readFolders, runnerOf } from "./records.ts";

/** This is the part of a raw record that gives its seconds and the commit of its code. A local debug run marks its record so. */
export interface Timed {
  readonly cell: { readonly name: string; readonly runs: number };
  readonly at: { readonly started: string; readonly ended: string };
  readonly code?: RecordCode;
  readonly debug?: boolean;
}

/** This is the text of refresh-cost.json: the measured seconds with their runs of CI, and the planned seconds. */
export interface Cost {
  readonly runs: readonly number[];
  readonly seconds: Readonly<Record<string, number>>;
  readonly planned: { readonly rule: string; readonly seconds: Readonly<Record<string, number>> };
}

/** These are the seconds of the planned cells of one round, with the runs of CI that measured them. */
export interface Measured {
  readonly runs: readonly number[];
  readonly seconds: Readonly<Record<string, number>>;
}

/** This is one cell of the plan, with the count of its runs. */
export interface PlannedRuns {
  readonly name: string;
  readonly runs: number;
}

/** This is one study of a round, with its cells. */
export interface RoundStudy {
  readonly round: number;
  readonly cells: readonly PlannedRuns[];
}

/** The path of the measured seconds in the folder of the copies. The folder of its own keeps it apart from the copies of the studies. */
export const SECONDS_FILE = join("cost", "measured-seconds.json");

/** The file with the seconds of each cell of the plan, from the root of the repository. */
export const COST = "packages/cells/src/refresh-cost.json";

/** The page with the runner hours of each round, from the root of the repository. */
const HOURS_PAGE = "packages/site/src/content/docs/results/refresh.mdx";

/** This function gives the whole seconds from the start of a record to its end. It refuses a record with no length. */
export const secondsOfRecord = (record: Timed): number => {
  const seconds = Math.round((Date.parse(record.at.ended) - Date.parse(record.at.started)) / 1000);
  if (!(seconds > 0)) throw new Error(`${record.cell.name}: the record has no length, from ${record.at.started} to ${record.at.ended}`);
  return seconds;
};

/**
 * This function gives the seconds of each planned cell with a record. The studies are the cells of each study. It gives
 * undefined when no record is of a planned cell, because most rounds measure nothing new. It refuses records with no
 * commit, a study with only a part of its cells, and a cell with a count of runs that is not in the plan.
 */
export const measuredOf = (cost: Cost, runs: readonly string[], records: readonly Timed[], studies: readonly (readonly PlannedRuns[])[]): Measured | undefined => {
  const strange = runs.filter((run) => !/^\d+$/.test(run));
  if (runs.length === 0 || strange.length > 0) throw new Error(`${strange.join(", ")}: a run ID is a number`);
  const planned = new Set(Object.keys(cost.planned.seconds));
  const own = records.filter((record) => planned.has(record.cell.name));
  if (own.length === 0) return undefined;
  if (commitOf(own).commit === undefined) throw new Error(`the records of the run ${runs.join(" and ")} name no commit of their code`);
  const measured = new Map(own.map((record) => [record.cell.name, secondsOfRecord(record)] as const));
  const missing = studies.flatMap((cells) => (cells.some(({ name }) => measured.has(name)) ? cells.filter(({ name }) => planned.has(name) && !measured.has(name)).map(({ name }) => name) : []));
  if (missing.length > 0) throw new Error(`the run ${runs.join(" and ")} has no record of ${missing.join(", ")}`);
  const runsOf = new Map(studies.flat().map(({ name, runs: count }) => [name, count] as const));
  const other = own.filter(({ cell }) => cell.runs !== runsOf.get(cell.name)).map(({ cell }) => `${cell.name}: the record has ${cell.runs} runs, and the plan has ${runsOf.get(cell.name) ?? "no such cell"}`);
  if (other.length > 0) throw new Error(other.join(". "));
  return { runs: runs.map(Number), seconds: Object.fromEntries(measured) };
};

/** This function moves each cell that is still planned to its measured seconds, and it adds the runs. With no such cell, the cost stays the same. */
export const withMeasured = <C extends Cost>(cost: C, measured: Measured): C => {
  const moved = Object.entries(measured.seconds).filter(([name]) => name in cost.planned.seconds);
  if (moved.length === 0) return cost;
  const names = new Set(moved.map(([name]) => name));
  return {
    ...cost,
    runs: [...new Set([...cost.runs, ...measured.runs])],
    seconds: { ...cost.seconds, ...Object.fromEntries(moved) },
    planned: { ...cost.planned, seconds: Object.fromEntries(Object.entries(cost.planned.seconds).filter(([name]) => !names.has(name))) },
  };
};

/** This function gives the runner hours of each round. A cell with no seconds gets the mean of the other cells of its study. */
export const hoursOf = (cost: Cost, studies: readonly RoundStudy[]): ReadonlyMap<number, number> => {
  const seconds = new Map<number, number>();
  for (const { round, cells } of studies) {
    const known = cells.flatMap((cell) => cost.seconds[cell.name] ?? cost.planned.seconds[cell.name] ?? []);
    if (known.length === 0) throw new Error(`a study of round ${round} has no cell with seconds`);
    const sum = known.reduce((all, each) => all + each, 0);
    seconds.set(round, (seconds.get(round) ?? 0) + sum + (sum / known.length) * (cells.length - known.length));
  }
  return new Map([...seconds].map(([round, all]) => [round, Math.round(all / 3600)]));
};

/** This function puts the runner hours in the last column of the row of each round. It refuses a page with no row for a round. */
export const withHours = (page: string, hours: ReadonlyMap<number, number>): string => {
  let text = page;
  for (const [round, each] of hours) {
    const row = new RegExp(`^(\\| ${round} \\| \\[.*\\| )\\d+( \\|)$`, "m");
    if (!row.test(text)) throw new Error(`the page has no row for the runner hours of round ${round}`);
    text = text.replace(row, (_, before: string, after: string) => `${before}${each}${after}`);
  }
  return text;
};

/**
 * This function reads the records of a run and writes the seconds of its planned cells into the folder of the copies. It
 * gives the names of these cells. A run with no planned cell writes no file.
 */
export const readSeconds = async (root: string, copies: string, runs: readonly string[], folders: readonly string[]): Promise<readonly string[]> => {
  // the catalogs read the HZ of the kernel when they load, thus they load after the HZ of the runner is known
  process.env["CELLS_HZ"] = String(runnerOf(folders).hz);
  const { REFRESHES } = await import("../../cells/src/refresh.ts");
  const cost = JSON.parse(readFileSync(join(root, COST), "utf8")) as Cost;
  const records = [...readFolders<Timed, { readonly name: string }>(folders).values()].map((found) => found.record);
  const measured = measuredOf(cost, runs, records, REFRESHES.map((study) => study.cells));
  if (measured === undefined) return [];
  const file = join(copies, SECONDS_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(measured, null, 1)}\n`);
  return Object.keys(measured.seconds);
};

/**
 * This function moves the cost file and the page of the runner hours to the seconds of a folder of copies. It gives one
 * line for each cell that moved. A folder with no seconds changes nothing.
 */
export const adoptSeconds = (root: string, copies: string, studies: readonly RoundStudy[]): readonly string[] => {
  const from = join(copies, SECONDS_FILE);
  if (!existsSync(from)) return [];
  const file = join(root, COST);
  const cost = JSON.parse(readFileSync(file, "utf8")) as Cost;
  const next = withMeasured(cost, JSON.parse(readFileSync(from, "utf8")) as Measured);
  if (next === cost) return [];
  const page = join(root, HOURS_PAGE);
  const text = withHours(readFileSync(page, "utf8"), hoursOf(next, studies));
  writeFileSync(file, `${JSON.stringify(next, null, 1)}\n`);
  writeFileSync(page, text);
  return Object.keys(cost.planned.seconds)
    .filter((name) => !(name in next.planned.seconds))
    .map((name) => `${name}: ${next.seconds[name]} s (the estimate was ${cost.planned.seconds[name]} s)`);
};

const USAGE = `usage: pnpm exec tsx packages/site/scripts/measured-seconds.ts read <copies folder> <run> <records folder>...
       pnpm exec tsx packages/site/scripts/measured-seconds.ts adopt <copies folder>
`;

const main = async (): Promise<number> => {
  const [step, copies, run, ...folders] = process.argv.slice(2);
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  if (step === "read" && copies !== undefined && run !== undefined && folders.length > 0) {
    // a copy from the records of two runs gives both IDs, with a space between them
    const names = await readSeconds(root, copies, run.split(" "), folders);
    process.stdout.write(`${names.length} cells with an estimate have measured seconds from the run ${run}\n`);
    return 0;
  }
  if (step === "adopt" && copies !== undefined && run === undefined) {
    const { REFRESHES } = await import("../../cells/src/refresh.ts");
    process.stdout.write(adoptSeconds(root, copies, REFRESHES).map((line) => `${line}\n`).join(""));
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main();
