/**
 * The speed gate of the package: `node packages/algebra/bench/speed-gate.ts --base <commit> --dir <new folder>`, from the
 * root of the repository. In each case, the head takes at most 1.5 times the time of the base commit. This limit is the default of
 * the shared harness.
 *
 * A no read gets one second read of the open cases, with two times the rounds.
 *
 * After the gate, the run times the cases that are a record only and prints them. They do not change the exit code.
 *
 * Each run also times a base that is 2 times slower, and the gate must read it as a block. Run the gate in CI only: a time from a
 * shared computer tells nothing.
 */
import { speedGateCli } from "@mark1russell7/rigor-bench/speed-gate";
import { SPEED_GATE, speedRecord } from "./speed-options.ts";

const argv = process.argv.slice(2);
process.exitCode = await speedGateCli(argv, SPEED_GATE);

// A run of chosen cases, the help text and an error have no record.
if (process.exitCode !== 2 && !argv.some((word) => /^--(?:help|case)\b/.test(word))) {
  try {
    process.stdout.write(`${await speedRecord()}\n`);
  } catch (error) {
    process.stderr.write(`The record of the speed gate has no times: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
