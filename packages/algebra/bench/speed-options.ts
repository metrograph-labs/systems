/** The options of the speed gate of the package, and its record. `bench/speed-gate.ts` and the test of the second read use them. */
import { fileURLToPath } from "node:url";
import { freshRun, type StartChild } from "@mark1russell7/rigor-bench/fresh";
import { SPEED_ROUNDS, type SpeedGateCommand } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES, RECORD_CASES } from "./speed-cases.ts";

/**
 * The gate has no rounds and no rule of its own. After a no read, the shared harness reads the open cases a second time with two
 * times the rounds (`readTwice` of `@mark1russell7/rigor-bench`).
 */
export const SPEED_GATE = {
  gate: "algebra-speed",
  title: "The speed of the timers, the clocks and the transitions",
  cases: Object.keys(CASES),
  command: [process.execPath, fileURLToPath(new URL("speed-child.ts", import.meta.url))],
} satisfies SpeedGateCommand;

/**
 * This function times the cases that are a record only, in the code of this checkout, and gives one JSON line with the name `record-pair`.
 * The line has the pairs of the head against itself: they show the spread of each case. It has no limit and no outcome.
 */
export const speedRecord = async (options: { readonly repo?: string; readonly start?: StartChild } = {}): Promise<string> => {
  const { repo = process.cwd(), start } = options;
  const run = await freshRun({
    base: { id: "head", command: SPEED_GATE.command, cwd: repo },
    candidates: [],
    cases: Object.keys(RECORD_CASES),
    rounds: SPEED_ROUNDS,
    ...(start === undefined ? {} : { start }),
  });
  return JSON.stringify({ record: "record-pair", pair: "head~aa", records: run.pairs["head~aa"] ?? [] });
};
