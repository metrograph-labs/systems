// The parts that the exports of a study with terms share: accept-queue.ts and egress.ts. A term is one value of
// the law of a cell. Its band comes from the prediction, and it has the value of each counted run. The
// component QueueResults of the site shows the terms.

import { basename, dirname } from "node:path";
import type { QueueTerm } from "../src/components/QueueResults.tsx";
import { middle } from "./records.ts";

/** This function gives one term from its band and the value of each counted run. */
export const termOf = (term: string, unit: QueueTerm["unit"], low: number, high: number, values: readonly (number | null)[]): QueueTerm => {
  const median = middle(values.filter((value): value is number => value !== null));
  return { term, unit, low, high, values, median, inside: median === null ? null : median >= low && median <= high };
};

/**
 * The workflow Copy puts the records of the run with the id N in a folder `<sequence>-N`. This function gives
 * the id of each run, in the sequence of the folders. A folder of another form gives no id.
 */
export const workflowsOf = (shards: readonly string[]): number[] => [
  ...new Set(shards.flatMap((shard) => /^\d{3}-(\d+)$/.exec(basename(dirname(shard)))?.slice(1).map(Number) ?? [])),
];
