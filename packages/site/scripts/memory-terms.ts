// The terms of the law of one memory cell, from the readings of its counted runs. This file has no input and no
// output, thus its test needs no record.

import { stepBand } from "../../harness/src/index.ts";
import type { MemoryOomPrediction, MemoryPrediction, MemoryReading, MemoryStepReading, MemoryThrottlePrediction } from "../../harness/src/index.ts";
import type { QueueTerm } from "../src/lib/cell-copy.ts";
import { round, secondsOf } from "./records.ts";
import { termOf } from "./terms.ts";

const most = (values: readonly number[]): number | null => (values.length === 0 ? null : round(Math.max(...values)));

/**
 * This function gives the slack that one step used, in seconds: its time after the last end of its sleep. A
 * step with no sleep uses its whole time. The high end of each band holds one slack, thus the value is
 * comparable with that slack. It is the value that sets the slack of the cells.
 */
const slackOf = (law: MemoryThrottlePrediction, step: MemoryStepReading): number =>
  Math.max(0, secondsOf(step.time)! - (secondsOf(stepBand(law, step.usage).band.high)! - secondsOf(law.quiet.high)!));

/**
 * This function gives the part of the sleeps that `memory.pressure` does not count, in seconds, or null with no pressure file.
 * The sleeps are the low ends of the bands, as in the judge of the harness.
 */
const uncountedOf = (law: MemoryThrottlePrediction, reading: MemoryReading): number | null => {
  const stall = secondsOf(reading.stall);
  if (stall === null) return null;
  const sleeps = reading.steps.filter((step) => step.read).reduce((sum, step) => sum + secondsOf(stepBand(law, step.usage).band.low)!, 0);
  return round(Math.max(0, sleeps - stall));
};

const throttleTerms = (law: MemoryThrottlePrediction, readings: readonly MemoryReading[]): QueueTerm[] => {
  const high = law.limits.high ?? 0;
  const cap = law.steps.at(-1)!.band;
  const read = (reading: MemoryReading): MemoryStepReading[] => reading.steps.filter((step) => step.read);
  const outside = (reading: MemoryReading): number =>
    read(reading).filter((step) => {
      const { band } = stepBand(law, step.usage);
      const time = secondsOf(step.time)!;
      return time < secondsOf(band.low)! || time > secondsOf(band.high)!;
    }).length;
  return [
    termOf("the steps with a time outside the law", "count", 0, 0, readings.map(outside)),
    termOf("the longest step below memory.high", "s", secondsOf(law.quiet.low)!, secondsOf(law.quiet.high)!, readings.map((reading) => most(read(reading).filter((step) => step.usage + law.drift <= high).map((step) => secondsOf(step.time)!)))),
    termOf("the longest step at the cap of the sleep", "s", secondsOf(cap.low)!, secondsOf(cap.high)!, readings.map((reading) => most(read(reading).filter((step) => step.usage >= law.capFrom).map((step) => secondsOf(step.time)!)))),
    termOf("the most slack that a step uses", "s", 0, secondsOf(law.quiet.high)!, readings.map((reading) => most(read(reading).map((step) => slackOf(law, step))))),
    termOf("the sleep that memory.pressure does not count", "s", 0, 0, readings.map((reading) => uncountedOf(law, reading))),
  ];
};

const oomTerms = (law: MemoryOomPrediction, readings: readonly MemoryReading[]): QueueTerm[] => [
  termOf("the kills of the OOM killer", "count", law.kills, law.kills, readings.map((reading) => reading.events["oom_kill"] ?? 0)),
  ...law.tasks.map((task) => {
    const want = task.outcome === "killed" ? 1 : 0;
    return termOf(`the kills of the task ${task.name}`, "count", want, want, readings.map((reading) => reading.tasks.filter((seen) => seen.name === task.name && seen.outcome === "killed").length));
  }),
];

/** This function gives each term of the law of one cell. Each reading is in the sequence of the runs. */
export const memoryTermsOf = (law: MemoryPrediction, readings: readonly MemoryReading[]): QueueTerm[] => (law.kind === "throttle" ? throttleTerms(law, readings) : oomTerms(law, readings));
