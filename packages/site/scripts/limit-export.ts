// The steps that the exporters of the studies with terms share: memory.ts, egress.ts and socketio.ts. Each exporter gives
// its study and the name of its file.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CellRecord, Summary } from "./judged.ts";
import { limitCopyOf, type LimitCell, type LimitCopy } from "./limit-copy.ts";
import { ofCatalog, readFolders, runnerOf, stringify } from "./records.ts";
import { workflowsOf } from "./terms.ts";

/**
 * This function gives the copy of a study from the folders of its shards. The catalogs read the HZ of the kernel when they
 * load, thus `load` imports the catalog of the study only after the HZ of the runner is known.
 */
export const copyOfFolders = async (folders: readonly string[], load: () => Promise<readonly LimitCell[]>): Promise<LimitCopy> => {
  const runner = runnerOf(folders);
  process.env["CELLS_HZ"] = String(runner.hz);
  const study = await load();
  const { ALL } = await import("../../cells/src/all.ts");
  // a full run of the catalogs holds the cells of each catalog: this export takes its own
  const found = ofCatalog(
    readFolders<CellRecord, Summary>(folders),
    study.map(({ cell }) => cell.name),
    ALL.map((cell) => cell.name),
  );
  return limitCopyOf(study, found, runner, workflowsOf(folders));
};

/** This function operates an exporter: it reads the folders of the command line, and it writes the copy to the file of its day. */
export const exportLimits = async (script: string, load: () => Promise<readonly LimitCell[]>, fileOf: (date: string) => URL): Promise<void> => {
  const folders = process.argv.slice(2);
  if (folders.length === 0) {
    process.stderr.write(`usage: pnpm exec tsx packages/site/scripts/${script}.ts <folder>...\n`);
    process.exit(2);
  }
  const copy = await copyOfFolders(folders, load);
  const out = fileURLToPath(fileOf(copy.ranAt));
  writeFileSync(out, stringify(copy));
  const judged = copy.cells.flatMap((cell) => (cell.result === null ? [] : [cell.result]));
  process.stdout.write(`${judged.length} of ${copy.cells.length} cells, ${judged.filter((result) => result.decision === "holds").length} hold: ${out}\n`);
};
