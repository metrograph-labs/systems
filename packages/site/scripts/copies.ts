// The copies of a refresh: which JSON files of src/data an exporter wrote. A copy can overwrite a file
// with the same name, thus the script compares the hash of each file, not only its name.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "./records.ts";

/** This function gives the sha256 of each JSON file of a folder, by its name. */
export const snapshot = (folder: string): ReadonlyMap<string, string> =>
  new Map(
    readdirSync(folder)
      .filter((name) => name.endsWith(".json"))
      .map((name) => [name, createHash("sha256").update(readFileSync(join(folder, name))).digest("hex")] as const),
  );

/** This function gives the names of the files that are new, or whose bytes changed, after the exporters. */
export const changedFiles = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] =>
  [...after].filter(([name, hash]) => before.get(name) !== hash).map(([name]) => name);

/** The folder of the copies of the site. */
const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));

/** This form is the name of an exporter: a script of this folder. */
const EXPORTER = /^[a-z][a-z0-9-]*$/;

/** This form is the ID of a run of CI. */
const RUN = /^\d+$/;

/**
 * This function gives the IDs of the runs of CI that made the records of a copy. `WORKFLOW_RUNS` has them for a copy
 * from the records of earlier runs, with a space between two IDs. In a workflow, the records are from the run itself.
 */
export const workflowRunsOf = (env: Readonly<Record<string, string | undefined>>): readonly string[] => {
  const runs = (env["WORKFLOW_RUNS"] ?? env["GITHUB_RUN_ID"] ?? "").split(/\s+/).filter((run) => run !== "");
  if (runs.length === 0) throw new Error("the page links the runs of its records: set WORKFLOW_RUNS to their IDs");
  const strange = runs.filter((run) => !RUN.test(run));
  if (strange.length > 0) throw new Error(`${strange.join(", ")}: a run ID is a number`);
  return runs;
};

/** This function puts the runs of CI in the text of a copy, after its commit. The page of the study links them. */
export const withRuns = (text: string, runs: readonly string[]): string => {
  const { workflowRuns: _old, ...copy } = JSON.parse(text) as Readonly<Record<string, unknown>>;
  const fields = Object.entries(copy);
  const at = fields.findIndex(([key]) => key === "commit");
  // the records of the old form have no commit: then the runs are the last field
  return stringify(Object.fromEntries(fields.toSpliced(at < 0 ? fields.length : at + 1, 0, ["workflowRuns", runs])));
};

/**
 * This function starts each exporter on all the folders, and it copies each file of src/data that is new or
 * changed to the out folder, with the runs of CI that made its records. An exporter that stops does not stop the
 * next one. The function gives the names of the copies and the exporters that stopped.
 */
export const exportCopies = (
  exporters: readonly string[],
  out: string,
  folders: readonly string[],
  runs: readonly string[],
): { readonly copies: readonly string[]; readonly failed: readonly string[] } => {
  const before = snapshot(DATA);
  const failed: string[] = [];
  for (const exporter of exporters) {
    if (!EXPORTER.test(exporter)) throw new Error(`${JSON.stringify(exporter)} is not the name of an exporter`);
    const script = fileURLToPath(new URL(`./${exporter}.ts`, import.meta.url));
    try {
      execFileSync(process.execPath, ["--import", "tsx", script, ...folders], { stdio: "inherit" });
    } catch {
      failed.push(exporter);
    }
  }
  mkdirSync(out, { recursive: true });
  // a copy of a second round on one day overwrites the file of the first, thus a changed hash counts too
  const copies = changedFiles(before, snapshot(DATA));
  for (const name of copies) {
    const text = withRuns(readFileSync(join(DATA, name), "utf8"), runs);
    writeFileSync(join(DATA, name), text);
    writeFileSync(join(out, name), text);
  }
  return { copies, failed };
};
