// The copies of one round of the refresh of the studies (SYS-101): a new src/data/<name>-<date>.json for each study.
//
//   pnpm exec tsx packages/site/scripts/refresh.ts <selection> <out folder> <folder>...
//
// The selection is a round, for example refresh-2, or a study with a schedule of its own, for example refresh-mesh
// (own-refresh.ts). Each folder is the output of one shard of the run in its workflow. The script starts the exporter of each
// study of the round on all the folders, and each exporter takes the records of its own catalog. Then it copies each
// file of src/data that is new or changed to the out folder. A failing cell is a finding, thus the copy shows it. An exporter stops
// only when it cannot read a record again. The copy names the run of CI that made the records. For the records of an
// earlier run, set WORKFLOW_RUNS to its ID. Then the script starts the next exporter, and it exits with 1 at the end.
// For a round, it also starts measured-seconds.ts. That script writes the seconds of each cell that had only an estimate.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { exportCopies, workflowRunsOf } from "./copies.ts";

/** The programs of the script, which a test replaces. */
export interface Host {
  readonly copies: typeof exportCopies;
  /** This function writes the seconds of the new cells of a round next to its copies. */
  readonly seconds: (out: string, runs: readonly string[], folders: readonly string[]) => void;
}

/** This function starts `measured-seconds.ts` in a process of its own, because the catalogs load after the HZ of the runner is known. */
export const secondsIn: Host["seconds"] = (out, runs, folders) =>
  void execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./measured-seconds.ts", import.meta.url)), "read", out, runs.join(" "), ...folders], { stdio: "inherit" });

/** This function is the script: it takes the arguments and the environment, writes its text to `write`, and gives the exit code. */
export const start = (args: readonly string[], env: Readonly<Record<string, string | undefined>>, host: Host, write: (text: string) => void): number => {
  const [selection, out, ...folders] = args;
  if (selection === undefined || out === undefined || folders.length === 0) {
    write("usage: pnpm exec tsx packages/site/scripts/refresh.ts <selection> <out folder> <folder>...\n");
    return 2;
  }
  const rounds = REFRESHES.filter((each) => selection === `refresh-${each.round}`);
  const studies: readonly { readonly page: string; readonly exporter: string }[] = [...rounds, ...OWN_REFRESHES.filter((each) => each.selection === selection)];
  if (studies.length === 0) throw new Error(`the selection ${selection} has no study`);

  const runs = workflowRunsOf(env);
  const { copies, failed } = host.copies(
    studies.map((study) => study.exporter),
    out,
    folders,
    runs,
  );
  write(`${selection}: ${copies.length} new or changed copies (${copies.join(", ")})\n`);
  let code = 0;
  if (rounds.length > 0) {
    try {
      host.seconds(out, runs, folders);
    } catch {
      // the copies are good with no seconds, thus the job opens the pull request, and this step is red
      write("no measured seconds: the script measured-seconds.ts stopped\n");
      code = 1;
    }
  }
  if (failed.length > 0) {
    const pages = studies.filter((study) => failed.includes(study.exporter)).map((study) => study.page);
    write(`no new copy for ${pages.join(", ")}: its exporter stopped\n`);
    code = 1;
  }
  return code;
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
  process.exitCode = start(process.argv.slice(2), process.env, { copies: exportCopies, seconds: secondsIn }, (text) => process.stdout.write(text));
