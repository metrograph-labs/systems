// The copy of a study whose cells have a law with terms: the memory and the egress queue. The exporter of each study
// reads the folders and writes the file. This file has no input and no output, thus its test makes records of its own.
//
// Each value of a copy comes from a raw record of a run of CI. The raw records stay in the artifacts of that run, thus
// the copy has a seal: the hash of its values, from the exporter. `copyProblems` finds a value that changed after that.

import { isDeepStrictEqual } from "node:util";
import { canonicalHash } from "@mark1russell7/rigor-generators";
import type { Cell, Measured } from "../../harness/src/index.ts";
import type { QueueCopy, QueueResult, QueueTerm } from "../src/lib/cell-copy.ts";
import type { CellRecord, Reading, Summary } from "./judged.ts";
import { read } from "./judged.ts";
import type { Found } from "./records.ts";
import { commitOf, dateOf, middle, voidsOf } from "./records.ts";

/** A cell of a study: its place in the catalog, its words, and the terms of its law from the runs that count. */
export interface LimitCell {
  readonly cell: Cell;
  readonly id: string;
  readonly name: string;
  readonly why: string;
  /** This function gives each term of the law. With no run, each term has its band and no value. */
  readonly terms: (counted: readonly Measured[]) => QueueTerm[];
  /** This text tells that each counted run follows the law. */
  readonly follows: (counted: number) => string;
}

/** The runner of a copy: its kernel, and the HZ that the catalog reads. */
export interface Runner {
  readonly kernel: string;
  readonly hz: number;
}

/** A copy of a study with terms, with its source and its seal. */
export type LimitCopy = QueueCopy & { readonly source: string; readonly seal: string };

/** The first exporter of the memory wrote no seal, and it did not know the terms of `LATER_TERMS`. A copy from this day on has both. */
const SEALED_FROM = "2027-01-01";
const LATER_TERMS: readonly string[] = ["the sleep that memory.pressure does not count"];

/**
 * This function gives the seal of a copy: the SHA-256 of its values as canonical JSON. The values are the day, the
 * commit, the kernel, the HZ and each cell. The ids of the runs are not a part, because a later script adds them.
 */
export const sealOf = ({ ranAt, commit, kernel, hz, cells }: Pick<QueueCopy, "ranAt" | "commit" | "kernel" | "hz" | "cells">): string =>
  canonicalHash({ ranAt, commit: commit ?? null, kernel, hz, cells });

/**
 * This function tells the verdict of a cell: each counted run follows the law, or the first finding of a run. A detection can
 * also miss its prediction on the interval of its median, with no run outside. Then the text gives the reason of the harness.
 */
const whyOf = ({ verdict }: Reading, follows: LimitCell["follows"]): string => {
  const first = verdict.outside[0];
  if (first !== undefined) return `${new Set(verdict.outside.map((each) => each.run)).size} of the ${verdict.counted} counted runs have a finding. The first one: ${first.why}.`;
  if (verdict.counted === 0) return "No run counted.";
  return verdict.decision === "holds" ? follows(verdict.counted) : `No counted run is outside its band, but the interval of the median is not inside the prediction: ${verdict.why}.`;
};

const resultOf = (each: LimitCell, entry: Found<CellRecord, Summary>, hz: number): QueueResult => {
  if (!isDeepStrictEqual(entry.record.cell.prediction, each.cell.prediction)) throw new Error(`${each.cell.name}: the prediction of the record is not the prediction of the catalog at HZ ${hz}`);
  const reading = read(entry);
  return {
    decision: reading.verdict.decision,
    counted: reading.verdict.counted,
    voided: reading.verdict.voided,
    why: whyOf(reading, each.follows),
    voids: voidsOf(reading.measured.flatMap((run) => (run.void === null ? [] : [run.void]))),
    terms: each.terms(reading.measured.filter((run) => run.void === null)),
    first: entry.first,
  };
};

/**
 * This function gives the copy of a study. The harness judges each record again, and the function stops when that verdict
 * disagrees with the line of summary.ndjson, or when a prediction disagrees with the catalog. A cell with no record keeps its place, with no result.
 */
export const limitCopyOf = (study: readonly LimitCell[], found: ReadonlyMap<string, Found<CellRecord, Summary>>, runner: Runner, workflows: readonly number[]): LimitCopy => {
  const records = study.flatMap(({ cell }) => found.get(cell.name)?.record ?? []);
  if (records.length === 0) throw new Error("the folders have no record of a cell of the study");
  const cells = study.map((each) => {
    const entry = found.get(each.cell.name);
    return { id: each.id, name: each.name, why: each.why, result: entry === undefined ? null : resultOf(each, entry, runner.hz) };
  });
  const copy = {
    source: "the raw records of the runners of GitHub, judged again by the harness. A re-run replaces the first run of its cell",
    ranAt: dateOf(records.map((record) => record.at.ended)),
    ...commitOf(records),
    workflows,
    kernel: runner.kernel,
    hz: runner.hz,
    cells,
  };
  return { ...copy, seal: sealOf(copy) };
};

const termProblems = (id: string, shown: QueueTerm, law: QueueTerm): string[] => {
  const at = `${id}, ${law.term}`;
  if (!isDeepStrictEqual([shown.term, shown.unit, shown.low, shown.high], [law.term, law.unit, law.low, law.high])) return [`${at}: the copy has the band of "${shown.term}" from ${shown.low} to ${shown.high}, and the catalog gives ${law.low} to ${law.high}`];
  const median = middle(shown.values.filter((value): value is number => value !== null));
  const inside = median === null ? null : median >= law.low && median <= law.high;
  return [
    ...(shown.median === median ? [] : [`${at}: the median is ${shown.median}, and its runs give ${median}`]),
    ...(shown.inside === inside ? [] : [`${at}: the copy says inside ${shown.inside}, and the median gives ${inside}`]),
  ];
};

/**
 * This function gives each fault of a copy that a page shows: a value that is not the value of the exporter, a median that is
 * not the median of its runs, a band that is not the band of the catalog, or no run of CI. `study` is the catalog at the HZ of the copy.
 */
export const copyProblems = (study: readonly LimitCell[], copy: QueueCopy): string[] => {
  const problems: string[] = [];
  const old = copy.seal === undefined && copy.ranAt < SEALED_FROM;
  if (!old && copy.seal !== sealOf(copy)) problems.push("the values of the copy are not the values that the exporter read from the records of the run");
  if ((copy.workflowRuns ?? copy.workflows).length === 0) problems.push("the copy names no run of CI");
  const names = (cells: readonly { readonly id: string; readonly name: string }[]): string[] => cells.map((cell) => `${cell.id} ${cell.name}`);
  if (!isDeepStrictEqual(names(copy.cells), names(study))) return [...problems, "the cells of the copy are not the cells of the catalog"];
  copy.cells.forEach(({ id, result }, index) => {
    if (result === null) return;
    const shown = new Set(result.terms.map((term) => term.term));
    const law = study[index]!.terms([]).filter((term) => !old || shown.has(term.term) || !LATER_TERMS.includes(term.term));
    if (result.terms.length !== law.length) problems.push(`${id}: the copy has ${result.terms.length} terms, and the law has ${law.length}`);
    else problems.push(...law.flatMap((term, at) => termProblems(id, result.terms[at]!, term)));
    if (result.terms.some((term) => term.values.length !== result.counted)) problems.push(`${id}: a term does not have one value for each of the ${result.counted} counted runs`);
  });
  return problems;
};
