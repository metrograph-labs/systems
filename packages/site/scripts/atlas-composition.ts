// The composition of the atlas: each cell of the labs with the record of its newest copy, and the text of src/atlas/cells.json.
//
// The records come from the copies that the pages show (RunResults.tsx), and from the newest file of the other series. Thus a
// refresh changes the atlas too: the script atlas-cells-write.ts writes the file again after the move of the pages.

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ALL } from "../../cells/src/all.ts";
import { KIND_CATALOGS } from "../../cells/src/kind-runs.ts";
import { R3_CELLS } from "../../cells/src/r3.ts";
import { COPIES, KIND_CELLS, cellId, kindCellId, type Copy } from "../src/components/RunResults.tsx";
import { newestName } from "../src/lib/newest-copy.ts";
import { atlasCells, type Measured } from "./atlas-cells.ts";

/** A cell of the network failures or of the topologies: its verdict and the time of each run. */
interface Timed {
  readonly name: string;
  readonly catalog?: string;
  readonly verdict: { readonly decision: string; readonly median: number | null };
  readonly runs: ReadonlyArray<{ readonly elapsed: number | null }>;
}

/** A drill of the recovery, with the times of its runs. */
interface Drill {
  readonly name: string;
  readonly decision: string;
  readonly median: number | null;
  readonly runs: ReadonlyArray<ReadonlyArray<number | null>>;
}

/** A cell with a decision and no time: the plan or the id is its name. */
interface Judged {
  readonly plan?: string;
  readonly id?: string;
  readonly result: { readonly decision: string };
}

const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));

/** This function reads the newest copy of a series. An old copy stays in the folder, thus a name in the source would show it after a refresh. */
const newest = <Cell>(series: string): { readonly cells: readonly Cell[] } => {
  const name = newestName(readdirSync(DATA), series);
  if (name === null) throw new Error(`the site has no copy of the series ${series}`);
  return JSON.parse(readFileSync(`${DATA}${name}`, "utf8")) as { readonly cells: readonly Cell[] };
};

const acceptQueue = newest<Judged>("accept-queue");
const faults = newest<Timed>("faults");
const portRange = newest<Judged>("port-range");
const recovery = newest<Drill>("recovery");
const topologies = newest<Timed>("topologies");

/** These are the cells of kind. A refresh catalog has the cells of an earlier catalog again, with new predictions: the first one is the cell of the page. */
export const KINDS = [...new Map([...Object.values(KIND_CATALOGS).flat()].reverse().map((cell) => [cell.name, cell])).values()].reverse();
/** These are the cells of the harness and of the queue R3. */
export const LAB = [...ALL, ...R3_CELLS];

const times = (runs: ReadonlyArray<number | null>): number[] => runs.filter((run) => run !== null);

/** The records of the harness cells by the name of the cell. A copy keeps a short name, and its plan id starts the full name. */
const records = new Map<string, Measured>();
for (const cell of faults.cells) records.set(`T01 ${cell.name}`, { decision: cell.verdict.decision, median: cell.verdict.median, runs: times(cell.runs.map((run) => run.elapsed)), href: "results/faults/" });
for (const cell of topologies.cells) records.set(`${cell.catalog} ${cell.name}`, { decision: cell.verdict.decision, median: cell.verdict.median, runs: times(cell.runs.map((run) => run.elapsed)), href: "results/topologies/" });
for (const cell of recovery.cells) records.set(cell.name, { decision: cell.decision, median: cell.median, runs: times(cell.runs.flat()), href: "results/recovery/" });
for (const cell of portRange.cells) records.set(cell.plan!, { decision: cell.result.decision, median: null, runs: [], href: "results/port-range/" });
for (const cell of acceptQueue.cells) records.set(cell.id!, { decision: cell.result.decision, median: null, runs: [], href: "lab/queue/" });

/** These are the cells of the copies of the pages, each with the start and the end of its full name. */
export const copies = (Object.keys(COPIES) as Copy[]).flatMap((copy) => COPIES[copy].map((cell) => ({ copy, cell, plan: `${cell.plan ?? cell.catalog} `, end: cell.name.replace(/^(grpc-go|etcd): /, "") })));
const byId = new Map(KIND_CELLS.map((cell) => [cell.id, cell]));
const byName = new Map(KIND_CELLS.map((cell) => [cell.name, cell]));

const measured = ({ name, id }: { readonly name: string; readonly id?: string }): Measured | undefined => {
  if (id !== undefined) {
    const cell = byName.get(name) ?? byId.get(id);
    return cell === undefined ? undefined : { decision: cell.decision, median: cell.median, runs: times(cell.values), ...(cell.unit === "s" ? {} : { unit: cell.unit }), href: `results/${cell.template === "T15" ? "mesh" : "kind"}/#${kindCellId(cell)}` };
  }
  const own = records.get(name) ?? records.get(name.split(" ")[0]!.replace(/:$/, ""));
  if (own !== undefined) return own;
  const found = copies.find(({ plan, end }) => name.startsWith(plan) && name.endsWith(end));
  return found === undefined ? undefined : { decision: found.cell.decision, median: found.cell.median, runs: times(found.cell.runs.flat()), href: `results/${found.copy}/#${cellId(found.cell)}` };
};

/** These are the shapes and the cells of the atlas. */
export const made = atlasCells(LAB, KINDS, measured);

/** This is the text of `src/atlas/cells.json`. The file has one shape or one cell on each line, thus a change of a cell is a change of one line. */
export const textOfCells = `{\n  "shapes": [\n${made.shapes.map((shape) => `    ${JSON.stringify(shape)}`).join(",\n")}\n  ],\n  "cells": [\n${made.cells.map((cell) => `    ${JSON.stringify(cell)}`).join(",\n")}\n  ]\n}\n`;
