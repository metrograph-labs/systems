// The read of the fabric cells, as the command line of the procedures `lab.fabric.clocks` and `lab.fabric.read`. The
// argument is the folder of the records (CELLS_OUT of run.test.ts). With no argument it prints only the prediction. It
// exits with 1 when a record does not obey the prediction.
//
//   pnpm exec tsx packages/cells/src/fabric-cli.ts [folder]

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CELL_RECORD_FORMAT } from "@mark1russell7/harness";
import { invokePath, outputValue } from "@procedures/client";
import type { FabricClock, FabricRead, FabricRunRead } from "./fabric-clocks.ts";
import { fabricRegistry } from "./fabric-procedures.ts";

const registry = fabricRegistry();
const call = async (name: string, input: unknown): Promise<unknown> => outputValue(await invokePath(["lab", "fabric", name], input, { registry }));
const print = (line: string): void => void process.stdout.write(`${line}\n`);
const seconds = (time: number | null): string => (time === null ? "no time" : `${time} s`);

const movesOf = ({ moved }: FabricRunRead): string => (moved === null ? "" : `leaf1 moved after ${seconds(moved.leaf1)}, leaf2 after ${seconds(moved.leaf2)}, `);

const { clocks } = (await call("clocks", {})) as { readonly clocks: readonly FabricClock[] };
for (const { name, acts, formula, low, high } of clocks) print(`${name}: ${acts} after ${low} s to ${high} s (${formula})`);

const folder = process.argv[2];
if (folder !== undefined) {
  const records = readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as { readonly format?: string })
    .filter((record) => record.format === CELL_RECORD_FORMAT);
  const { runs, decisions, problems } = (await call("read", { records })) as FabricRead;
  for (const run of runs)
    print(`${run.cell}, run ${run.run}: ${movesOf(run)}the request ended after ${seconds(run.elapsed)}, ${run.retransmissions} retransmissions${run.void === null ? "" : `, void: ${run.void}`}`);
  for (const [cell, decision] of Object.entries(decisions)) print(`${cell}: ${decision}`);
  for (const problem of problems) print(`PROBLEM ${problem}`);
  print(problems.length === 0 ? "The predicted order holds." : `${problems.length} problems.`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
