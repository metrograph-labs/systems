// Opens the pull request of the copies of one refresh, after refresh.ts wrote them in the job export.
//
//   pnpm exec tsx packages/site/scripts/open-refresh.ts <selection> <copies folder>
//
// The script first checks that the round is whole (round.ts): each study has its copy, and each copy has each cell of its
// catalog with all of its runs. A round with a missing cell opens no pull request. The script names each missing cell and
// exits with 1, and the workflow Studies starts that round again on the next Friday.
//
// Then the script takes the newest main, moves each page to its new copy (moves.ts), and writes the atlas again from the
// new copies (atlas-cells-write.ts). It also moves each cell with an estimate to the seconds that the round measured
// (measured-seconds.ts). It commits the site on a branch of its own, pushes the branch and opens a draft pull
// request with the report of the moves. Each run has its own branch, thus a new round does not change the pull request of
// an earlier one. A second attempt of the same run updates its open pull request.
//
// The job gives the token of the version App to the script, because the token of a workflow opens a pull request that
// starts no checks. The script does not merge: a person reads the lines of the report first, because a claim of a page
// can be false for the new copy. The numbers of the pages come from the copies (src/lib/figures.ts), thus the pull
// request changes no number by hand.
//
// The script starts only in a workflow: a start on a computer stops before the first command.
//
// The environment:
//   GITHUB_ACTIONS       The flag of a workflow, which GitHub sets
//   GH_TOKEN             The token of the version App (actions/create-github-app-token)
//   APP_SLUG             The slug of the App, for the name and the email of the commit
//   GITHUB_REPOSITORY    owner/name of the repository
//   GITHUB_RUN_ID        The run of the job, for the branch and for the link in the text
//   GITHUB_STEP_SUMMARY  The summary file of the step (optional)

import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@mark1russell7/text";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { moveCopies, pagesOf, reportOf, type Move } from "./moves.ts";
import { COST } from "./measured-seconds.ts";
import { dayOfTime, faultsOfSelection, readCopies } from "./round.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SITE = fileURLToPath(new URL("..", import.meta.url));

/** The folder of the site that a move can change. */
export const MOVED = "packages/site/src";

/** These are the paths of the commit: the site, and the seconds of the cells. The commit has no other file. */
export const PATHS: readonly string[] = [MOVED, COST];

/** The script that moves each cell with an estimate to its measured seconds. */
export const SECONDS = "packages/site/scripts/measured-seconds.ts";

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
  /** What is wrong with the copies of the round. A whole round has no fault. It starts first. */
  readonly check: () => readonly string[];
  /** One start of git at the root of the repository. It gives the standard output. */
  readonly git: (args: readonly string[]) => string;
  /** One start of gh. It gives the standard output. */
  readonly gh: (args: readonly string[]) => string;
  /** The move of the pages to the copies. */
  readonly move: () => readonly Move[];
  /** The files that a script makes from the copies, for example the cells of the atlas. It starts after the move. */
  readonly derive: () => void;
  /** The move of the cells with an estimate to the seconds of the round. It gives one line for each cell. */
  readonly measure: () => readonly string[];
}

/** What the script did. */
export interface Opened {
  readonly action: "none" | "opened" | "updated" | "refused";
  readonly line: string;
  /** These are the faults of a refused round. */
  readonly faults?: readonly string[];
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

/**
 * This function moves the measured seconds and gives the text about them. A round with no new cell has no text. The seconds
 * are a side figure of the plan, thus their failure does not stop the move of good copies: the text names the failure.
 */
export const secondsReportOf = (measure: () => readonly string[]): string => {
  try {
    const measured = measure();
    return measured.length === 0 ? "" : ["", "These cells had only an estimate of their time. This round measured them:", "", ...measured.map((line) => `- ${line}`), ""].join("\n");
  } catch (error) {
    return `\nThe measured seconds of the round did not move, thus its new cells keep their estimates: ${errorMessage(error).split("\n")[0]}. The log of the job has the cause.\n`;
  }
};

/** This function gives the text of the pull request: the run, what a person does, the report of the moves, and the measured seconds. */
export const bodyOf = (inputs: OpenInputs, moves: readonly Move[], seconds = ""): string =>
  [
    `The run [${inputs.runId}](https://github.com/${inputs.repository}/actions/runs/${inputs.runId}) did the studies of \`${inputs.selection}\` again. This pull request moves each page to its new copy. The numbers of a page come from its copy.`,
    "",
    "Each study has its copy, and each copy has each cell of its catalog with all of its runs. Before the merge, a person reads the lines below, if there are any. A sentence can make a claim that the new copy does not support. The checks stop a page that names a cell with no time in the copy.",
    "",
    reportOf(moves) + seconds,
  ].join("\n");

/** This function checks the round, moves the pages, commits them, pushes the branch, and opens or updates the draft pull request. */
export const openRefresh = (inputs: OpenInputs, { check, git, gh, move, derive, measure }: OpenTools): Opened => {
  const branch = branchOf(inputs);
  const faults = check();
  if (faults.length > 0) return { action: "refused", line: `The copies of ${inputs.selection} are not a whole round, thus the job opens no pull request.`, faults };
  // A round takes hours, and main can change in that time. The push of a commit on the old main gives the old workflow
  // files again, and GitHub refuses that for a token with no permission for workflows. The checkout has one commit, thus
  // the branch starts at the new one. The exporters wrote their copies into the tree too: the switch drops these changes,
  // because the move brings each copy from its own folder.
  git(["fetch", "--depth", "1", "origin", "main"]);
  git(["switch", "--discard-changes", "-C", branch, "FETCH_HEAD"]);
  const moves = move();
  // a test holds each derived file to the copies, thus a move with no new atlas gives a red pull request
  derive();
  const seconds = secondsReportOf(measure);
  if (git(["status", "--porcelain", "--", ...PATHS]).trim() === "") return { action: "none", line: "No copy changed, thus the job opens no pull request." };
  const bot = `${inputs.appSlug}[bot]`;
  const user = gh(["api", `users/${bot}`, "--jq", ".id"]).trim();
  git(["config", "user.name", bot]);
  git(["config", "user.email", `${user}+${bot}@users.noreply.github.com`]);
  git(["add", "--", ...PATHS]);
  const title = titleOf(moves);
  git(["commit", "-m", title]);
  // the checkout keeps no credentials: gh gives git the token of GH_TOKEN
  gh(["auth", "setup-git"]);
  git(["push", "--force", "origin", `HEAD:refs/heads/${branch}`]);
  const at = ["-R", inputs.repository];
  const text = ["--title", title, "--body", bodyOf(inputs, moves, seconds)];
  const open = gh(["pr", "list", ...at, "--head", branch, "--state", "open", "--json", "number", "--jq", ".[0].number // empty"]).trim();
  if (open !== "") {
    gh(["pr", "edit", open, ...at, ...text]);
    return { action: "updated", line: `The job updated the pull request #${open}.` };
  }
  const url = gh(["pr", "create", "--draft", ...at, "--base", "main", "--head", branch, ...text]).trim();
  return { action: "opened", line: `The job opened ${url}.` };
};

/** This function gives the text of the job: what the script did, and one line for each fault of a refused round. */
export const summaryOf = (line: string, faults: readonly string[]): string => [line, ...(faults.length === 0 ? [] : ["", ...faults.map((fault) => `- ${fault}`)]), ""].join("\n");

/** This function gives the annotation of a refused round, in one line. A command of a workflow writes `%`, CR and LF as `%25`, `%0D` and `%0A`. */
export const annotationOf = (faults: readonly string[]): string =>
  `::error title=The round is not whole::${faults.join("\n").replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;

/** The programs of the host, which a test replaces. `move` and `measure` take the folder of the copies. */
export interface Host extends Pick<OpenTools, "git" | "gh" | "derive"> {
  readonly move: (copies: string) => readonly Move[];
  readonly measure: (copies: string) => readonly string[];
}

const USAGE = "usage: pnpm exec tsx packages/site/scripts/open-refresh.ts <selection> <copies folder>\n";

/**
 * This function is the script: it takes the arguments and the environment, writes its text to `write`, and gives the exit
 * code. It refuses a start outside a workflow, because it drops the changes of the tree, sets the author of the commits and
 * pushes a branch. A person starts `adopt.ts`, which has no request and no push.
 */
export const start = (args: readonly string[], env: Readonly<Record<string, string | undefined>>, host: Host, today: string, write: (text: string) => void): number => {
  const [selection, copies] = args;
  if (selection === undefined || copies === undefined) {
    write(USAGE);
    return 2;
  }
  if (env["GITHUB_ACTIONS"] !== "true") {
    write("This script starts only in a workflow of GitHub, because it pushes a branch. Start adopt.ts on this computer.\n");
    return 2;
  }
  const required = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === "") throw new Error(`the environment has no ${name}`);
    return value;
  };
  const inputs = { selection, repository: required("GITHUB_REPOSITORY"), runId: required("GITHUB_RUN_ID"), appSlug: required("APP_SLUG") };
  const { action, line, faults = [] } = openRefresh(inputs, { ...host, move: () => host.move(copies), measure: () => host.measure(copies), check: () => faultsOfSelection(selection, readCopies(copies), today) });
  const text = summaryOf(line, faults);
  write(text);
  // GitHub shows the annotation on the page of the run
  if (action === "refused") write(`${annotationOf(faults)}\n`);
  const summary = env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined && summary !== "") appendFileSync(summary, text);
  return action === "refused" ? 1 : 0;
};

/** This function starts the move of the measured seconds in a process of its own, as the atlas has one. It gives the lines of the script. */
export const measureIn = (copies: string): readonly string[] =>
  execFileSync("pnpm", ["exec", "tsx", SECONDS, "adopt", resolve(copies)], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
    .split("\n")
    .filter((line) => line !== "");

/** These are the real programs: git and gh at the root of the repository, and the move of the pages of this site. */
const realHost = (): Host => {
  const program = (name: string) => (args: readonly string[]) => execFileSync(name, args, { cwd: ROOT, encoding: "utf8" });
  return {
    git: program("git"),
    gh: program("gh"),
    move: (copies) => moveCopies(SITE, copies, pagesOf([...REFRESHES, ...OWN_REFRESHES])),
    // the script has a process of its own, because this process can have the modules of the old copies
    derive: () => void execFileSync("pnpm", ["exec", "tsx", DERIVE], { cwd: ROOT, stdio: "inherit" }),
    measure: measureIn,
  };
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
  process.exitCode = start(process.argv.slice(2), process.env, realHost(), dayOfTime(new Date()), (text) => process.stdout.write(text));
