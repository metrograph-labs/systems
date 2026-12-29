// The check of the copies of a refresh, before a page moves to them (SYS-101). A round is whole when each of its studies has
// one copy, and when each copy has each cell of its catalog with all of its runs. A page with a part of its cells looks
// the same as a whole page, thus a round with a missing cell moves no page. The check reads only the copies and the plan:
// it starts no program and no request.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { arrayOf, fieldOf, isRecord, numberOf, readNumber, readText, recordOf, textOf } from "@mark1russell7/optional/read";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { datedName } from "../src/lib/newest-copy.ts";
import { LIMIT_DAYS } from "../src/lib/stamps.ts";

/** One cell of a plan: its whole name in the catalog, and the count of its runs. */
export interface PlannedCell {
  readonly name: string;
  readonly runs: number;
}

/** One study of the schedule: the series of its copies, and the cells that each copy must have. */
export interface PlannedStudy {
  readonly series: string;
  readonly cells: readonly PlannedCell[];
}

/** These are all the studies of the schedule, with the selection that operates each one. */
const STUDIES: readonly (PlannedStudy & { readonly selection: string })[] = [
  ...REFRESHES.map(({ round, exporter, cells }) => ({ selection: `refresh-${round}`, series: exporter, cells })),
  ...OWN_REFRESHES.map(({ selection, series, cells }) => ({ selection, series, cells })),
];

/** This function gives the studies of a selection, for example refresh-2 or refresh-mesh. A strange selection has none. */
export const studiesOf = (selection: string): readonly PlannedStudy[] => STUDIES.filter((each) => each.selection === selection);

/** This function gives the studies of a set of copies, by the series in their names. */
export const studiesOfCopies = (names: Iterable<string>): readonly PlannedStudy[] => {
  const series = new Set([...names].map((name) => datedName(name)?.series));
  return STUDIES.filter((each) => series.has(each.series));
};

/** This function reads each copy of a folder, by its name. A folder that is not there has no copy. */
export const readCopies = (folder: string): ReadonlyMap<string, string> =>
  new Map(existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")).sort().map((name) => [name, readFileSync(join(folder, name), "utf8")]) : []);

/** A copy can start the name of a cell with the name of its server, for example `grpc-go: `. The catalog has no such start. */
const SERVER = /^[\w-]+: /;

/**
 * This function gives the planned cells that a cell of a copy can be. A copy keeps the plan ID or the catalog of a cell
 * apart from its name, and it leaves out the client and the server. Thus the planned name starts with the ID and ends with
 * the name of the copy. The clock of the runner gives some names a number, thus an ID of one cell is sufficient.
 */
const candidatesOf = (planned: readonly PlannedCell[], cell: unknown): readonly PlannedCell[] => {
  const start = textOf(cell, "plan") ?? textOf(cell, "catalog");
  const name = textOf(cell, "name") ?? "";
  const started = start === undefined ? planned : planned.filter((each) => each.name.startsWith(`${start} `));
  if (start !== undefined && started.length === 1) return started;
  const ends = [name, name.replace(SERVER, "")].filter((each) => each !== "");
  return started.filter((each) => ends.some((end) => each.name === end || each.name.endsWith(` ${end}`)));
};

/** This function gives the verdict of a cell, from the place where its copy keeps it. */
const verdictOf = (cell: unknown): unknown => recordOf(cell, "verdict") ?? recordOf(cell, "result") ?? cell;

/** This function gives what is wrong with the cells of a copy: a missing cell, a strange one, or one with too few runs. */
const cellFaultsOf = ({ cells: planned }: PlannedStudy, cells: readonly unknown[]): readonly string[] => {
  const faults: string[] = [];
  const found = new Set<PlannedCell>();
  for (const cell of cells) {
    const candidates = candidatesOf(planned, cell);
    const [plan] = candidates;
    const name = [textOf(cell, "plan") ?? textOf(cell, "id"), textOf(cell, "name")].filter((part) => part !== undefined).join(" ") || "a cell with no name";
    if (plan === undefined) faults.push(`the plan has no cell "${name}"`);
    else if (candidates.length > 1) faults.push(`the name "${name}" is the name of ${candidates.length} cells of the plan`);
    else if (found.has(plan)) faults.push(`the cell "${plan.name}" is there two times`);
    else {
      const verdict = verdictOf(cell);
      const [decision, counted, voided] = [textOf(verdict, "decision"), numberOf(verdict, "counted") ?? 0, numberOf(verdict, "voided") ?? 0];
      // a cell with no verdict is a missing cell: the exporter found no record
      if (decision === undefined) continue;
      found.add(plan);
      if (counted + voided < plan.runs) faults.push(`the cell "${plan.name}" has ${counted + voided} runs of ${plan.runs}`);
      else if (counted === 0) faults.push(`the cell "${plan.name}" has no counted run`);
    }
  }
  return [...planned.filter((each) => !found.has(each)).map((each) => `the cell "${each.name}" is missing`), ...faults];
};

const DAY = 86_400_000;

/** This function gives what is wrong with the head of a copy: its day, its commit, its runs of CI and its kernel. */
const headFaultsOf = (copy: unknown, date: string, today: string): readonly string[] => {
  const runner = recordOf(copy, "runner") ?? copy;
  const runs = arrayOf(copy, "workflowRuns", readText) ?? [readNumber(fieldOf(copy, "workflow"))].filter((run) => run !== undefined).map(String);
  const day = textOf(copy, "ranAt") ?? textOf(copy, "date");
  const age = (Date.parse(today) - Date.parse(date)) / DAY;
  return [
    ...(day === date ? [] : [`its records are from ${day ?? "no day"}, and its name has ${date}`]),
    ...(age < 0 ? [`its day ${date} is after today, ${today}`] : []),
    ...(age > LIMIT_DAYS ? [`it is ${age} days old, and the limit of a page is ${LIMIT_DAYS} days`] : []),
    ...(/^[0-9a-f]{40}$/.test(textOf(copy, "commit") ?? "") ? [] : ["it names no commit of its code"]),
    ...(runs.length > 0 && runs.every((run) => /^\d+$/.test(run)) ? [] : ["it names no run of CI"]),
    ...(textOf(runner, "kernel") !== undefined && numberOf(runner, "hz") !== undefined ? [] : ["it names no kernel with its clock"]),
  ];
};

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The faults of a round: the lines name each study, copy and cell. A whole round has none. `today` is a day, for example 2027-01-06. */
export const faultsOf = (studies: readonly PlannedStudy[], copies: ReadonlyMap<string, string>, today: string): readonly string[] => {
  const known = new Set(studies.map((study) => study.series));
  const strange = [...copies.keys()].filter((name) => !known.has(datedName(name)?.series ?? ""));
  return [
    ...studies.flatMap((study) => {
      const names = [...copies.keys()].filter((name) => datedName(name)?.series === study.series);
      const [name] = names;
      if (name === undefined) return [`${study.series}: no copy, thus each of its ${study.cells.length} cells is missing: ${study.cells.map((cell) => `"${cell.name}"`).join(", ")}`];
      if (names.length > 1) return [`${study.series}: ${names.length} copies (${names.join(", ")}), and a round gives one`];
      const copy = parsed(copies.get(name) ?? "");
      if (!isRecord(copy)) return [`${name}: it is not a JSON record`];
      const cells = fieldOf(copy, "cells");
      return [...headFaultsOf(copy, datedName(name)?.date ?? "", today), ...(Array.isArray(cells) ? cellFaultsOf(study, cells) : ["it has no list of cells"])].map((fault) => `${name}: ${fault}`);
    }),
    ...strange.map((name) => `${name}: no study of this round writes this copy`),
  ];
};

/** This function gives the faults of the copies of one selection. A selection with no study is a fault too. */
export const faultsOfSelection = (selection: string, copies: ReadonlyMap<string, string>, today: string): readonly string[] => {
  const studies = studiesOf(selection);
  return studies.length === 0 ? [`the selection ${selection} has no study`] : faultsOf(studies, copies, today);
};

/** This function gives the day of a time in UTC, for example 2027-01-06. */
export const dayOfTime = (at: Date): string => at.toISOString().slice(0, 10);
