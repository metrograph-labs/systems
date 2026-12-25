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
// first read, for example first-egress, it gives that one on any day.

import { readdirSync, readFileSync } from "node:fs";
import { FIRST, firstReadAt, firstReadOf } from "./first-reads.ts";
import { LATE, lateOf } from "./late-refresh.ts";
import { type Start, startsOf } from "./own-refresh.ts";

const lateStarts = (): readonly Start[] => {
  const branches = readFileSync(0, "utf8").split("\n").filter((line) => line !== "");
  const late = lateOf(new Date(), readdirSync(new URL("../../site/src/data/", import.meta.url)), branches);
  for (const { selection, due, copies } of late) process.stderr.write(`${selection}: the turn of the week of ${due} brought no copy after ${copies.join(", ")}, thus it starts again\n`);
  return late.map((each) => each.start);
};

const firstStarts = (name: string): readonly Start[] => {
  const entry = name === FIRST ? firstReadAt(new Date()) : firstReadOf(name);
  process.stderr.write(entry === undefined ? "a person read the record of this day, thus nothing starts\n" : `${entry.name}: ${entry.item} waits for this record. ${entry.next}\n`);
  return entry?.starts ?? [];
};

const startsNow = (selection: string | undefined): readonly Start[] => {
  if (selection === LATE) return lateStarts();
  if (selection === FIRST || selection?.startsWith(`${FIRST}-`) === true) return firstStarts(selection);
  return startsOf(new Date(), selection);
};

for (const start of startsNow(process.argv[2])) process.stdout.write(`${JSON.stringify(start)}\n`);
