// The records of the ladder of tenants, from the folders of the workflow Cells: the load of a night and
// the drills of a Sunday (SYS-93). The scripts tenants.ts and recovery.ts read them.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RungRecord } from "@mark1russell7/rigor-bench";
import { measureGroup, recordProblems } from "../../harness/src/index.ts";
import { ladderCell, RUNGS } from "../../cells/src/ladder.ts";
import { RECOVERY_CELLS, RECOVERY_RUNGS, RECOVERY_SIZE_CELLS, recoveryRecord } from "../../cells/src/recovery.ts";
import type { LoadRuns } from "../../cells/src/tenant-ladder.ts";
import type { CellRecord, Reading, Summary } from "./judged.ts";
import { read } from "./judged.ts";
import type { Found } from "./records.ts";
import { commitOf, only } from "./records.ts";

/** This type has the raw records of some folders, by the name of each cell. */
export type FoundCells = ReadonlyMap<string, Found<CellRecord, Summary>>;

/** This function gives one line for each record of some cells that does not pin the programs of its runs. */
export const unpinnedOf = (entries: ReadonlyArray<Found<CellRecord, Summary>>): readonly string[] =>
  entries.flatMap(({ record }) => {
    const problems = recordProblems(record);
    return problems.length === 0 ? [] : [`not a record: ${record.cell.name}: ${problems.join("; ")}`];
  });

/** This function gives the commit of the drills: the given one, or the commit that the records name. It stops when there is none. */
export function commitOfDrills(records: readonly object[], given?: string): string {
  const commit = given ?? commitOf(records).commit;
  if (commit === undefined) throw new Error("the records name no commit: give it with --commit <sha>");
  return commit;
}

/** This function gives the time of the last record of some cells, or it stops when there is none. */
export const lastOf = (entries: ReadonlyArray<Found<CellRecord, Summary>>): string => {
  const last = entries.map(({ record }) => record.at.ended).sort().at(-1);
  if (last === undefined) throw new Error("the folders have no record");
  return last;
};

/** A night is the load of each rung in one run of the workflow, with its commit and its time. */
export interface Night {
  readonly runs: LoadRuns;
  readonly commit: string;
  readonly at: string;
  /** These lines tell of each rung with no record, and of each record that is not a record. */
  readonly problems: readonly string[];
}

/**
 * This function gives the night of some folders. A cell with the name of an older catalog is not
 * the cell of the rung, thus the rung has no record. The function takes the reader of a record as a
 * parameter, thus a test needs no raw lines of a client.
 */
export const nightOf = (found: FoundCells, reader: (entry: Found<CellRecord, Summary>) => Pick<Reading, "measured"> = read): Night => {
  const rungs = RUNGS.map((rung) => ({ rung, name: ladderCell(rung).name }));
  const held = rungs.flatMap(({ rung, name }) => {
    const entry = found.get(name);
    return entry === undefined ? [] : [{ rung, entry }];
  });
  const entries = held.map(({ entry }) => entry);
  const lost = rungs.filter(({ name }) => !found.has(name)).map(({ name }) => `no record: ${name}`);
  if (entries.length === 0) throw new Error(`the folders have no record of a rung: ${lost.join("; ")}`);
  return {
    runs: new Map(held.map(({ rung, entry }) => [rung.tenants, reader(entry).measured])),
    commit: only("the commit of the night", entries.map(({ record }) => record.code?.commit ?? "no commit")),
    at: lastOf(entries),
    problems: [...lost, ...unpinnedOf(entries)],
  };
};

/**
 * This function gives the model of the processor of the runner for each rung, from the `runner.txt` of the folder with the
 * cell. A later folder replaces an earlier one, as in `readFolders`. A rung is not in the map when its folder does not name a processor.
 */
export const processorsOf = (folders: readonly string[]): ReadonlyMap<number, string> => {
  const out = new Map<number, string>();
  for (const folder of folders) {
    const file = join(folder, "runner.txt");
    const model = existsSync(file) ? /^cpu: (.+)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim() : undefined;
    const names = new Set(readFileSync(join(folder, "summary.ndjson"), "utf8").split("\n").flatMap((line) => (line.trim() === "" ? [] : [(JSON.parse(line) as Summary).name])));
    for (const rung of RUNGS) {
      if (!names.has(ladderCell(rung).name)) continue;
      if (model === undefined) out.delete(rung.tenants);
      else out.set(rung.tenants, model);
    }
  }
  return out;
};

/** This function gives the entry of each drill of the ladder of recovery, or it stops and names each drill with no record. */
export const drillEntries = (found: FoundCells): ReadonlyArray<Found<CellRecord, Summary>> => {
  const lost = RECOVERY_CELLS.filter((cell) => !found.has(cell.name)).map((cell) => cell.name);
  if (lost.length > 0) throw new Error(`the folders have no record of ${lost.join(", ")}`);
  return RECOVERY_CELLS.map((cell) => found.get(cell.name)!);
};

/**
 * This function gives the entry of each drill of the size of a restore that the folders hold. No rung reads these
 * drills, and the runs before 2026-12-25 do not hold them. Thus a drill with no record is not an error here.
 */
export const sizeEntries = (found: FoundCells): ReadonlyArray<Found<CellRecord, Summary>> =>
  RECOVERY_SIZE_CELLS.flatMap((cell) => {
    const entry = found.get(cell.name);
    return entry === undefined ? [] : [entry];
  });

/** This function gives the record of each rung of the ladder of recovery from the measures of its drills. */
export const drillRecords = (entries: ReadonlyArray<Found<CellRecord, Summary>>, commit: string): readonly RungRecord[] => {
  const drillOf = (prefix: string) => {
    const entry = entries.find((each) => each.record.cell.name.startsWith(`${prefix} `));
    if (entry === undefined) throw new Error(`no record of the drill ${prefix}`);
    return entry.record.runs.map((each) => measureGroup(entry.record.cell, each));
  };
  const at = lastOf(entries);
  return RECOVERY_RUNGS.map((rung) => recoveryRecord(rung, { [rung.drill]: drillOf(rung.drill), [rung.kept]: drillOf(rung.kept) }, commit, at));
};
