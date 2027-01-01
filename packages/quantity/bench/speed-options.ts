/** The options of the speed gate of the package. */
import { fileURLToPath } from "node:url";
import type { SpeedGateCommand } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES } from "./speed-cases.ts";

/** The gate has no rounds and no rule of its own: the limits and the second read are those of `@mark1russell7/rigor-bench`. */
export const SPEED_GATE = {
  gate: "quantity-speed",
  title: "The speed of the conversions, the sums and the texts of the amounts",
  cases: Object.keys(CASES),
  command: [process.execPath, fileURLToPath(new URL("speed-child.ts", import.meta.url))],
} satisfies SpeedGateCommand;
