// The move of the pages to the copies of one round of the refresh (SYS-101).
//
//   gh run download <run> -R metrograph-labs/systems -n refresh -D <copies folder>
//   pnpm exec tsx packages/site/scripts/adopt.ts <copies folder> [<report file>]
//
// The job export of the workflow uploads the copies of a round, or of a study with its own schedule, as the artifact
// refresh. On main, the script open-refresh.ts moves the pages to these copies and opens the pull request. A session
// starts this script for a run of a different branch, or when the job opened no pull request. The script moves each page
// of a study to its new copy, writes the atlas again, and gives the report for the body of the pull request. The report lists the cells with a
// different decision, and each line of a page that still names the day of the old file.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { DERIVE } from "./open-refresh.ts";
import { moveCopies, pagesOf, reportOf } from "./moves.ts";

const [copies, report] = process.argv.slice(2);
if (copies === undefined) {
  process.stderr.write("usage: pnpm exec tsx packages/site/scripts/adopt.ts <copies folder> [<report file>]\n");
  process.exit(2);
}

const SITE = fileURLToPath(new URL("..", import.meta.url));
const moves = moveCopies(SITE, copies, pagesOf([...REFRESHES, ...OWN_REFRESHES]));
const text = reportOf(moves);
if (report === undefined) process.stdout.write(text);
else writeFileSync(report, text);
// the atlas is written from the copies, thus it is written again in a process that reads the new files
execFileSync("pnpm", ["exec", "tsx", DERIVE], { cwd: fileURLToPath(new URL("../../..", import.meta.url)), stdio: "inherit" });
process.stdout.write(`${moves.length} copies, ${moves.filter((move) => move.from !== undefined || move.first === true).length} pages moved\n`);
