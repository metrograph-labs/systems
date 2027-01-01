// The step "The studies of the week" of the workflow Studies: one line of JSON for each workflow that it starts, with
// the inputs of the dispatch (own-refresh.ts). A week with no study gives no line.
//
//   pnpm exec tsx packages/cells/src/own-refresh-cli.ts [<selection>] < branches.txt
//
// With a selection, for example refresh-mesh, the script gives the start of that study in any week. With the selection
// late, it gives each turn that brought no copy to main (late-refresh.ts), and the standard error gives the reason. Then the
// standard input has the branches of the open pull requests, one on each line.
//
// With the selection first, it gives the first read of the day for cells with no record (first-reads.ts). With the name of a
// first read, for example first-tick, it gives that one on any day.

import { readdirSync, readFileSync } from "node:fs";
import { ProcedureRegistry, invokePath, outputValue } from "@procedures/client";
import { FIRST, firstReadProcedures } from "./first-reads.ts";
import { LATE, lateOf } from "./late-refresh.ts";
import { type Start, startsOf } from "./own-refresh.ts";

const lateStarts = (): readonly Start[] => {
  const branches = readFileSync(0, "utf8").split("\n").filter((line) => line !== "");
  const late = lateOf(new Date(), readdirSync(new URL("../../site/src/data/", import.meta.url)), branches);
  for (const { selection, due, copies } of late) process.stderr.write(`${selection}: the turn of the week of ${due} brought no copy after ${copies.join(", ")}, thus it starts again\n`);
  return late.map((each) => each.start);
};

/** The answer of the procedure lab.reads.first. This script has no exporter, thus its output is the only record of a start. */
interface First {
  readonly name?: string;
  readonly item?: string;
  readonly next?: string;
  readonly starts: readonly Start[];
  readonly over: readonly string[];
}

const firstStarts = async (name: string): Promise<readonly Start[]> => {
  const registry = new ProcedureRegistry();
  registry.registerAll(firstReadProcedures());
  const input = { at: new Date().toISOString(), ...(name === FIRST ? {} : { name }) };
  const first = (await outputValue(await invokePath(["lab", "reads", "first"], input, { registry }))) as First;
  process.stderr.write(first.name === undefined ? "no entry has a turn on this day, thus nothing starts\n" : `${first.name}: ${first.item} waits for this record. ${first.next}\n`);
  // a command of the workflow: the run shows it as a warning
  if (first.over.length > 0) process.stderr.write(`::warning title=First reads with no record::${first.over.join(", ")}: each one had its two turns. Read its record, or start it by hand.\n`);
  return first.starts;
};

const startsNow = async (selection: string | undefined): Promise<readonly Start[]> => {
  if (selection === LATE) return lateStarts();
  if (selection === FIRST || selection?.startsWith(`${FIRST}-`) === true) return firstStarts(selection);
  return startsOf(new Date(), selection);
};

for (const start of await startsNow(process.argv[2])) process.stdout.write(`${JSON.stringify(start)}\n`);
