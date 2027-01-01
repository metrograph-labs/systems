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
import { fileURLToPath } from "node:url";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { exportCopies, workflowRunsOf } from "./copies.ts";

const [selection, out, ...folders] = process.argv.slice(2);
if (selection === undefined || out === undefined || folders.length === 0) {
  process.stderr.write("usage: pnpm exec tsx packages/site/scripts/refresh.ts <selection> <out folder> <folder>...\n");
  process.exit(2);
}

const isRound = REFRESHES.some((each) => selection === `refresh-${each.round}`);
const studies: readonly { readonly page: string; readonly exporter: string }[] = [
  ...REFRESHES.filter((each) => selection === `refresh-${each.round}`),
  ...OWN_REFRESHES.filter((each) => each.selection === selection),
];
if (studies.length === 0) throw new Error(`the selection ${selection} has no study`);

const runs = workflowRunsOf(process.env);
const { copies, failed } = exportCopies(
  studies.map((study) => study.exporter),
  out,
  folders,
  runs,
);
process.stdout.write(`${selection}: ${copies.length} new or changed copies (${copies.join(", ")})\n`);
// the seconds have a process of their own, because the catalogs load after the HZ of the runner is known
if (isRound) {
  const script = fileURLToPath(new URL("./measured-seconds.ts", import.meta.url));
  try {
    execFileSync(process.execPath, ["--import", "tsx", script, "read", out, runs.join(" "), ...folders], { stdio: "inherit" });
  } catch {
    // the copies are good with no seconds, thus the job opens the pull request, and this step is red
    process.stderr.write("no measured seconds: the script measured-seconds.ts stopped\n");
    process.exitCode = 1;
  }
}
if (failed.length > 0) {
  const pages = studies.filter((study) => failed.includes(study.exporter)).map((study) => study.page);
  process.stderr.write(`no new copy for ${pages.join(", ")}: its exporter stopped\n`);
  process.exit(1);
}
