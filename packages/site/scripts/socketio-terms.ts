// The terms of the prediction of one cell of Socket.IO, from its counted runs. This file has no input and no output,
// thus its test needs no record.
//
// The band of a time is the band that the harness judges: the band of the prediction with the noise of the cell at
// each side. Thus a median outside the band of the page is also outside the band of the verdict.

import { valueIn, type Quantity } from "@mark1russell7/quantity";
import type { Cell, Measured } from "../../harness/src/index.ts";
import { noiseOf } from "../../harness/src/index.ts";
import type { QueueTerm } from "../src/lib/cell-copy.ts";
import { round, secondsOf } from "./records.ts";
import { termOf } from "./terms.ts";

/** This function gives each term of one cell: the detection, each wait of the reconnect, and the delivery of its stream. */
export const socketIoTermsOf = (cell: Cell, runs: readonly Measured[]): QueueTerm[] => {
  const { prediction } = cell;
  if (prediction.detects === null) throw new Error(`${cell.name} has no prediction of a detection`);
  // a connection that stays has one term: the count of its drops
  if (!prediction.detects) return [termOf("the drops of the connection", "count", 0, 0, runs.map((run) => (run.elapsed === null ? 0 : 1)))];
  const noise = valueIn(noiseOf(cell), "s");
  const time = (term: string, band: { readonly low: Quantity; readonly high: Quantity }, of: (run: Measured) => Quantity | null | undefined): QueueTerm =>
    termOf(term, "s", Math.max(0, round(valueIn(band.low, "s") - noise)), round(valueIn(band.high, "s") + noise), runs.map((run) => secondsOf(of(run))));
  const { delivery } = prediction;
  return [
    time("the time to the detection", prediction, (run) => run.elapsed),
    ...(prediction.reconnects?.waits ?? []).map((band, at) => time(`the wait before try ${at + 1}`, band, (run) => run.reconnect?.waits[at])),
    ...(delivery === undefined
      ? []
      : [
          termOf("the events that the receiver lost", "count", delivery.lost.low, delivery.lost.high, runs.map((run) => run.delivery?.lost ?? null)),
          termOf("the events that the receiver got again", "count", delivery.duplicates.low, delivery.duplicates.high, runs.map((run) => run.delivery?.duplicates ?? null)),
        ]),
    ...(delivery?.recovered === undefined
      ? []
      : [termOf("the sessions that the server restored", "count", Number(delivery.recovered), Number(delivery.recovered), runs.map((run) => (typeof run.delivery?.recovered === "boolean" ? Number(run.delivery.recovered) : null)))]),
  ];
};
