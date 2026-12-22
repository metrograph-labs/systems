// The comparison of the arms of the jiffy terms (hz.ts). Each argument is the folder of the records of one arm: the
// folder `<n>-e4` in the artifact of the workflow VM. It exits with 1 when the HZ term does not hold.
//
//   pnpm exec tsx packages/cells/src/hz-cli.ts <arm at HZ 100> <arm at HZ 250> <arm at HZ 1000>

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CELL_RECORD_FORMAT, type VmCellRecord } from "@mark1russell7/harness";
import { hzArmOf, hzProblems } from "./hz.ts";

const recordsOf = (folder: string): VmCellRecord[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as VmCellRecord)
    .filter((record) => record.format === CELL_RECORD_FORMAT);

const arms = process.argv.slice(2).map((folder) => hzArmOf(recordsOf(folder)));
for (const arm of arms) {
  for (const [cell, times] of Object.entries(arm.times)) {
    const range = times.length === 0 ? "no run" : `${times.length} runs, ${Math.min(...times)} s to ${Math.max(...times)} s`;
    process.stdout.write(`${arm.kernel} at HZ ${String(arm.hz)}, ${cell}: ${range}\n`);
  }
}
const problems = hzProblems(arms);
for (const problem of problems) process.stdout.write(`${problem}\n`);
process.stdout.write(problems.length === 0 ? "The HZ term holds.\n" : `${problems.length} problems.\n`);
process.exitCode = problems.length === 0 ? 0 : 1;
