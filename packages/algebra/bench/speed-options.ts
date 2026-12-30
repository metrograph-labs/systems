/** The options of the speed gate of the package. `bench/speed-gate.ts` and the test of the second read use them. */
import { fileURLToPath } from "node:url";
import type { SpeedGateCommand } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES } from "./speed-cases.ts";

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
