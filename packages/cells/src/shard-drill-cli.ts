// The gate of the drills on shards (shard-drill.ts). The argument is the folder of the records: one JSON file for each
// drill. It exits with 1 when the drills do not hold the rung of 10,000 tenants, when a file is not a record, and when
// the folder has no drill. With --flip it also puts a fault in each measure, and it exits with 1 when a fault stays green.
//
//   pnpm exec tsx packages/cells/src/shard-drill-cli.ts [--flip] <folder>

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { invokePath, outputValue } from "@procedures/client";
import { shardDrillRegistry, shardDrillSchema } from "./shard-drill-procedures.ts";

const args = process.argv.slice(2);
const flip = args.includes("--flip");
const folder = args.find((arg) => arg !== "--flip");
if (folder === undefined) throw new Error("the gate needs the folder of the records");

const registry = shardDrillRegistry();
const call = async (name: string, input: unknown): Promise<unknown> => outputValue(await invokePath(["lab", "shards", name], input, { registry }));
const print = (line: string): void => void process.stdout.write(`${line}\n`);

// a file that is not a record is one problem with its name, and the other drills keep their lines
const drills: unknown[] = [];
const refused: string[] = [];
for (const name of readdirSync(folder).filter((each) => each.endsWith(".json")).toSorted()) {
  try {
    const parsed = shardDrillSchema.safeParse(JSON.parse(readFileSync(join(folder, name), "utf8")));
    if (parsed.success) drills.push(parsed.data);
    else refused.push(`${name} is not a record: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")}`);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    refused.push(`${name} is not JSON: ${error.message}`);
  }
}

const now = new Date().toISOString();
const answer = (await call("check", { drills, now })) as {
  readonly held: boolean;
  readonly problems: readonly string[];
  readonly budgets: readonly { readonly measure: string; readonly outcome: string; readonly reason: string }[];
  readonly readings: readonly { readonly loss: string; readonly at: string; readonly load: number; readonly tenants: number; readonly rpo: number; readonly rto: number | null }[];
};
for (const each of answer.readings)
  print(`${each.at}, loss ${each.loss}, ${each.tenants} tenants, ${each.load} writes each second: RPO ${each.rpo} s, RTO ${each.rto === null ? "no service" : `${each.rto} s`}`);
for (const problem of [...refused, ...answer.problems]) print(problem);
for (const budget of answer.budgets) print(`${budget.measure}: ${budget.outcome}, ${budget.reason}`);
const held = answer.held && refused.length === 0;
print(held ? "The drills hold the rung." : "The drills do not hold the rung.");

let red = true;
if (flip) {
  const { flips } = (await call("flip", { drills, now })) as { readonly flips: readonly { readonly measure: string; readonly red: boolean }[] };
  for (const each of flips) print(`a fault above the limit of "${each.measure}": ${each.red ? "the rung is beyond" : "the fault stays green"}`);
  red = flips.every((each) => each.red);
}
process.exitCode = held && red ? 0 : 1;
