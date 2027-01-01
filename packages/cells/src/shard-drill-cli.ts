// The gate of the drills on shards (shard-drill.ts). The argument is the folder of the records: one JSON file for each
// drill. It exits with 1 when the drills do not hold the rung of 10,000 tenants, and also when the folder has no drill.
//
//   pnpm exec tsx packages/cells/src/shard-drill-cli.ts <folder>

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { invokePath, outputValue } from "@procedures/client";
import { shardDrillRegistry } from "./shard-drill-procedures.ts";

const folder = process.argv[2];
if (folder === undefined) throw new Error("the gate needs the folder of the records");
const drills = readdirSync(folder)
  .filter((name) => name.endsWith(".json"))
  .toSorted()
  .map((name): unknown => JSON.parse(readFileSync(join(folder, name), "utf8")));

const answer = (await outputValue(await invokePath(["lab", "shards", "check"], { drills, now: new Date().toISOString() }, { registry: shardDrillRegistry() }))) as {
  readonly held: boolean;
  readonly problems: readonly string[];
  readonly budgets: readonly { readonly measure: string; readonly outcome: string; readonly reason: string }[];
  readonly readings: readonly { readonly loss: string; readonly at: string; readonly load: number; readonly tenants: number; readonly rpo: number; readonly rto: number | null }[];
};
const lines = [
  ...answer.readings.map((each) => `${each.at}, loss ${each.loss}, ${each.tenants} tenants, ${each.load} writes each second: RPO ${each.rpo} s, RTO ${each.rto === null ? "no service" : `${each.rto} s`}`),
  ...answer.problems,
  ...answer.budgets.map((budget) => `${budget.measure}: ${budget.outcome}, ${budget.reason}`),
  answer.held ? "The drills hold the rung." : "The drills do not hold the rung.",
];
process.stdout.write(`${lines.join("\n")}\n`);
process.exitCode = answer.held ? 0 : 1;
