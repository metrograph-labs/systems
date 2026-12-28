// Opens the pull request of the copies of one refresh, after refresh.ts wrote them in the job export.
//
//   pnpm exec tsx packages/site/scripts/open-refresh.ts <selection> <copies folder>
//
// The script takes the newest main, moves each page to its new copy (moves.ts), and writes the atlas again from the new
// copies (atlas-cells-write.ts). Then it commits the site on a branch of its own, pushes the branch and opens the pull request with the report of the moves. Each run has its own branch, thus a new round does not change
// the pull request of an earlier one. A second attempt of the same run updates its open pull request.
//
// The job gives the token of the version App to the script, because the token of a workflow opens a pull request that
// starts no checks. The script does not merge: a person reads the lines of the report first, because a claim of a page
// can be false for the new copy. The numbers of the pages come from the copies (src/lib/figures.ts), thus the pull
// request changes no number by hand.
//
// The environment:
//   GH_TOKEN             The token of the version App (actions/create-github-app-token)
//   APP_SLUG             The slug of the App, for the name and the email of the commit
//   GITHUB_REPOSITORY    owner/name of the repository
//   GITHUB_RUN_ID        The run of the job, for the branch and for the link in the text
//   GITHUB_STEP_SUMMARY  The summary file of the step (optional)

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { moveCopies, pagesOf, reportOf, type Move } from "./moves.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SITE = fileURLToPath(new URL("..", import.meta.url));

/** The folders that a move can change. The commit has no other file. */
export const MOVED = "packages/site/src";

/** The script that writes the cells of the atlas again from the copies of the site. */
export const DERIVE = "packages/site/scripts/atlas-cells-write.ts";

/** The inputs of the script. */
export interface OpenInputs {
  /** The selection of the refresh, for example refresh-2 or refresh-mesh. */
  readonly selection: string;
  /** owner/name of the repository. */
  readonly repository: string;
  readonly runId: string;
  readonly appSlug: string;
}

/** The parts of the script that a test replaces. */
export interface OpenTools {
  /** One start of git at the root of the repository. It gives the standard output. */
  readonly git: (args: readonly string[]) => string;
  /** One start of gh. It gives the standard output. */
  readonly gh: (args: readonly string[]) => string;
  /** The move of the pages to the copies. */
  readonly move: () => readonly Move[];
  /** The files that a script makes from the copies, for example the cells of the atlas. It starts after the move. */
  readonly derive: () => void;
}

/** What the script did. */
export interface Opened {
  readonly action: "none" | "opened" | "updated";
  readonly line: string;
}

/** This form is a selection of a refresh. The name of the branch has it, thus no other text can go there. */
const SELECTION = /^refresh-[a-z0-9]+$/;

/** This function gives the branch of the pull request of a run. */
export const branchOf = ({ selection, runId }: OpenInputs): string => {
  if (!SELECTION.test(selection)) throw new Error(`${JSON.stringify(selection)} is not the selection of a refresh`);
  if (!/^\d+$/.test(runId)) throw new Error(`${JSON.stringify(runId)} is not the ID of a run`);
  return `refresh/${selection}-${runId}`;
};

/** This function gives the title of the pull request: the series of its copies. */
export const titleOf = (moves: readonly Move[]): string => `data(site): fresh runs of ${moves.map((move) => move.copy.series).join(", ")}`;

/** This function gives the text of the pull request: the run, what a person does, and the report of the moves. */
export const bodyOf = (inputs: OpenInputs, moves: readonly Move[]): string =>
  [
    `The run [${inputs.runId}](https://github.com/${inputs.repository}/actions/runs/${inputs.runId}) did the studies of \`${inputs.selection}\` again. This pull request moves each page to its new copy. The numbers of a page come from its copy.`,
    "",
    "Before the merge, a person reads the lines below, if there are any. A sentence can make a claim that the new copy does not support. The checks stop a page that names a cell with no time in the copy.",
    "",
    reportOf(moves),
  ].join("\n");

/** This function moves the pages, commits them, pushes the branch, and opens or updates the pull request. */
export const openRefresh = (inputs: OpenInputs, { git, gh, move, derive }: OpenTools): Opened => {
  const branch = branchOf(inputs);
  // A round takes hours, and main can change in that time. The push of a commit on the old main gives the old workflow
  // files again, and GitHub refuses that for a token with no permission for workflows. The checkout has one commit, thus
  // the branch starts at the new one. The exporters wrote their copies into the tree too: the switch drops these changes,
  // because the move brings each copy from its own folder.
  git(["fetch", "--depth", "1", "origin", "main"]);
  git(["switch", "--discard-changes", "-C", branch, "FETCH_HEAD"]);
  const moves = move();
  // a test holds each derived file to the copies, thus a move with no new atlas gives a red pull request
  derive();
  if (git(["status", "--porcelain", "--", MOVED]).trim() === "") return { action: "none", line: "No copy changed, thus the job opens no pull request." };
  const bot = `${inputs.appSlug}[bot]`;
  const user = gh(["api", `users/${bot}`, "--jq", ".id"]).trim();
  git(["config", "user.name", bot]);
  git(["config", "user.email", `${user}+${bot}@users.noreply.github.com`]);
  git(["add", "--", MOVED]);
  const title = titleOf(moves);
  git(["commit", "-m", title]);
  // the checkout keeps no credentials: gh gives git the token of GH_TOKEN
  gh(["auth", "setup-git"]);
  git(["push", "--force", "origin", `HEAD:refs/heads/${branch}`]);
  const at = ["-R", inputs.repository];
  const text = ["--title", title, "--body", bodyOf(inputs, moves)];
  const open = gh(["pr", "list", ...at, "--head", branch, "--state", "open", "--json", "number", "--jq", ".[0].number // empty"]).trim();
  if (open !== "") {
    gh(["pr", "edit", open, ...at, ...text]);
    return { action: "updated", line: `The job updated the pull request #${open}.` };
  }
  const url = gh(["pr", "create", ...at, "--base", "main", "--head", branch, ...text]).trim();
  return { action: "opened", line: `The job opened ${url}.` };
};

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`the environment has no ${name}`);
  return value;
};

const main = (): number => {
  const [selection, copies] = process.argv.slice(2);
  if (selection === undefined || copies === undefined) {
    process.stderr.write("usage: pnpm exec tsx packages/site/scripts/open-refresh.ts <selection> <copies folder>\n");
    return 2;
  }
  if (!existsSync(copies) || !readdirSync(copies).some((name) => name.endsWith(".json"))) {
    process.stdout.write("The refresh wrote no copy, thus the job opens no pull request.\n");
    return 0;
  }
  // the script has a process of its own, because this process can have the modules of the old copies
  const derive = (): void => void execFileSync("pnpm", ["exec", "tsx", DERIVE], { cwd: ROOT, stdio: "inherit" });
  const start = (program: string) => (args: readonly string[]) => execFileSync(program, args, { cwd: ROOT, encoding: "utf8" });
  const { line } = openRefresh(
    { selection, repository: required("GITHUB_REPOSITORY"), runId: required("GITHUB_RUN_ID"), appSlug: required("APP_SLUG") },
    { git: start("git"), gh: start("gh"), move: () => moveCopies(SITE, copies, pagesOf([...REFRESHES, ...OWN_REFRESHES])), derive },
  );
  process.stdout.write(`${line}\n`);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined && summary !== "") appendFileSync(summary, `${line}\n`);
  return 0;
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main();
