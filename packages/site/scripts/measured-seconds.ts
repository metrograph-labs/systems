// The measured seconds of the cells that had only an estimate: packages/cells/src/refresh-cost.json.
//
//   gh run download <run> -R metrograph-labs/systems -p 'cells-*' -D <records folder>
//   pnpm exec tsx packages/site/scripts/measured-seconds.ts <run> <records folder>/*
//
// The plan of the refresh gives each cell its seconds, and a test keeps each shard below its limit with them. A cell that
// no round has operated has an estimate under the key `planned`. Each folder is the output of one shard of a run of the
// workflow Cells: the raw record of each cell, summary.ndjson and runner.txt. The script takes the start and the end of
// each record, and it moves each planned cell with a record to the measured seconds. It adds the ID of the run. A cell
// with measured seconds keeps them. A study with a record for only a part of its planned cells stops the script, and it
// names each missing cell. It also stops at a record that names no commit of its code, at a checkout with changes, and at records of
// two commits. The records do not name their run, thus the person gives the ID of the run of the download. GitHub keeps
// the records for 30 days.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RecordCode } from "../../harness/src/index.ts";
import { commitOf, readFolders, runnerOf } from "./records.ts";

/** This is the part of a raw record that gives its seconds and the commit of its code. A local debug run marks its record so. */
export interface Timed {
  readonly cell: { readonly name: string };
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

/** This function gives the whole seconds from the start of a record to its end. It refuses a record with no length. */
export const secondsOfRecord = (record: Timed): number => {
  const seconds = Math.round((Date.parse(record.at.ended) - Date.parse(record.at.started)) / 1000);
  if (!(seconds > 0)) throw new Error(`${record.cell.name}: the record has no length, from ${record.at.started} to ${record.at.ended}`);
  return seconds;
};

/**
 * This function moves each planned cell with a record to the measured seconds, and it adds the run. The studies are the
 * names of the cells of each study. It refuses records with no planned cell or no commit, and a study with only a part of
 * its cells.
 */
export const withMeasured = <C extends Cost>(cost: C, run: string, records: readonly Timed[], studies: readonly (readonly string[])[]): C => {
  if (!/^\d+$/.test(run)) throw new Error(`${run}: a run ID is a number`);
  const planned = new Set(Object.keys(cost.planned.seconds));
  const own = records.filter((record) => planned.has(record.cell.name));
  if (own.length === 0) throw new Error(`the run ${run} has no record of a planned cell`);
  if (commitOf(own).commit === undefined) throw new Error(`the records of the run ${run} name no commit of their code`);
  const measured = new Map(own.map((record) => [record.cell.name, secondsOfRecord(record)] as const));
  const missing = studies.flatMap((names) => (names.some((name) => measured.has(name)) ? names.filter((name) => planned.has(name) && !measured.has(name)) : []));
  if (missing.length > 0) throw new Error(`the run ${run} has no record of ${missing.join(", ")}`);
  return {
    ...cost,
    runs: [...new Set([...cost.runs, Number(run)])],
    seconds: { ...cost.seconds, ...Object.fromEntries(measured) },
    planned: { ...cost.planned, seconds: Object.fromEntries(Object.entries(cost.planned.seconds).filter(([name]) => !measured.has(name))) },
  };
};

/** This function writes the measured seconds of a run into a file of the form of refresh-cost.json, and it gives one line for each cell that moved. */
export const measure = async (file: string, run: string, folders: readonly string[]): Promise<readonly string[]> => {
  // the catalogs read the HZ of the kernel when they load, thus they load after the HZ of the runner is known
  process.env["CELLS_HZ"] = String(runnerOf(folders).hz);
  const { REFRESHES } = await import("../../cells/src/refresh.ts");
  const cost = JSON.parse(readFileSync(file, "utf8")) as Cost;
  const records = [...readFolders<Timed, { readonly name: string }>(folders).values()].map((found) => found.record);
  const next = withMeasured(cost, run, records, REFRESHES.map((study) => study.cells.map((cell) => cell.name)));
  writeFileSync(file, `${JSON.stringify(next, null, 1)}\n`);
  return Object.keys(cost.planned.seconds)
    .filter((name) => !(name in next.planned.seconds))
    .map((name) => `${name}: ${next.seconds[name]} s (the estimate was ${cost.planned.seconds[name]} s)`);
};

const main = async (): Promise<number> => {
  const [run, ...folders] = process.argv.slice(2);
  if (run === undefined || folders.length === 0) {
    process.stderr.write("usage: pnpm exec tsx packages/site/scripts/measured-seconds.ts <run> <folder>...\n");
    return 2;
  }
  const lines = await measure(fileURLToPath(new URL("../../cells/src/refresh-cost.json", import.meta.url)), run, folders);
  process.stdout.write(`${lines.length} cells have measured seconds from the run ${run}:\n${lines.map((line) => `  ${line}\n`).join("")}`);
  return 0;
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main();
