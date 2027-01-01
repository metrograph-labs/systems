// The move of the pages to the copies of one round of the refresh (SYS-101).
//
//   gh run download <run> -R metrograph-labs/systems -n refresh -D <copies folder>
//   pnpm exec tsx packages/site/scripts/adopt.ts [--selection <selection>] <copies folder> [<report file>]
//
// The job export of the workflow uploads the copies of a round, or of a study with its own schedule, as the artifact
// refresh. On main, the script open-refresh.ts moves the pages to these copies and opens the pull request. A session
// starts this script for a run of a different branch, or when the job opened no pull request. The plan is the catalog of
// the checkout, thus the copies of a branch with a different catalog move in a checkout of that branch. The script checks each copy
// first (round.ts), and a copy with a missing cell stops it. With a selection, for example refresh-2, it also checks that
// each study of the round has its copy. Without one, it takes only the studies of the folder. Then it moves each page
// of a study to its new copy, writes the atlas again, and gives the report for the body of the pull request. The report lists the cells with a
// different decision, and each line of a page that still names the day of the old file.

import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { DERIVE, measureIn, secondsReportOf, summaryOf } from "./open-refresh.ts";
import { moveCopies, pagesOf, reportOf, type Move } from "./moves.ts";
import { dayOfTime, faultsOf, faultsOfSelection, readCopies, studiesOfCopies } from "./round.ts";

/** This is a refused folder with its faults, or the moves of the pages. */
export type Adopted = { readonly faults: readonly string[] } | { readonly moves: readonly Move[] };

/** This function checks the copies of a folder and moves the pages of a site to them. With a fault, it calls no move. */
export const adopt = (copies: string, selection: string | undefined, today: string, move: (copies: string) => readonly Move[]): Adopted => {
  const read = readCopies(copies);
  if (read.size === 0) return { faults: [`${copies} has no copy`] };
  const faults = selection === undefined ? faultsOf(studiesOfCopies(read.keys()), read, today) : faultsOfSelection(selection, read, today);
  return faults.length > 0 ? { faults } : { moves: move(copies) };
};

const main = (): number => {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { selection: { type: "string" } } });
  const [copies, report] = positionals;
  if (copies === undefined) {
    process.stderr.write("usage: pnpm exec tsx packages/site/scripts/adopt.ts [--selection <selection>] <copies folder> [<report file>]\n");
    return 2;
  }
  const site = fileURLToPath(new URL("..", import.meta.url));
  const adopted = adopt(copies, values.selection, dayOfTime(new Date()), (folder) => moveCopies(site, folder, pagesOf([...REFRESHES, ...OWN_REFRESHES])));
  if ("faults" in adopted) {
    process.stderr.write(summaryOf("The copies are not whole, thus no page moves.", adopted.faults));
    return 1;
  }
  const { moves } = adopted;
  // the folder of a round also has the seconds of each cell that had only an estimate
  const text = reportOf(moves) + secondsReportOf(() => measureIn(copies));
  if (report === undefined) process.stdout.write(text);
  else writeFileSync(report, text);
  // the atlas is written from the copies, thus it is written again in a process that reads the new files
  execFileSync("pnpm", ["exec", "tsx", DERIVE], { cwd: fileURLToPath(new URL("../../..", import.meta.url)), stdio: "inherit" });
  process.stdout.write(`${moves.length} copies, ${moves.filter((each) => each.from !== undefined || each.first === true).length} pages moved\n`);
  return 0;
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main();
