// The gate of the ladder of tenants (SYS-93). It exits with 1 when a locked rung is not within its budgets.
//
//   pnpm exec tsx packages/site/scripts/tenants.ts [--flip] <folder>...
//   pnpm exec tsx packages/site/scripts/tenants.ts --drills <folder> --max-age-days <n> <folder>...
//
// Each folder is the output of one shard of a night of the workflow Cells, and the folders together have
// the cell LADDER of each rung. The script reads each raw record again with the code of the harness.
//
// The first form is the gate of a night. It holds the share of failed requests of each rung, because a
// night has no drills. It also holds the p95 and the p99 of the latency of each rung. With --flip, it puts one fault
// at a time into the runs of each rung, one for each budget. It fails when a budget stays green under its own fault.
//
// It also writes the top of the p95 and of the p99 of each rung, with the processor of its runner, one line for each. The script
// tenant-limits.ts reads these lines from the logs of 5 nights and gives the limits of the latency.
//
// The second form is the gate of a release. --drills names the output of the Sunday drills, and the
// verdict is the verdict of the full ladder. A record older than --max-age-days cannot decide, thus a
// release cannot stand on an old night or on old drills.

import { parseArgs } from "node:util";
import type { LadderVerdict } from "@mark1russell7/rigor-bench";
import { loadFaults, loadFlip, loadRecords, loadVerdictOf, tenantRecords, tenantVerdict } from "../../cells/src/tenant-ladder.ts";
import { nightLatencies, nightLine } from "../../cells/src/tenant-latency.ts";
import type { CellRecord, Summary } from "./judged.ts";
import { read } from "./judged.ts";
import { only, readFolders } from "./records.ts";
import { drillEntries, drillRecords, nightOf, processorsOf, unpinnedOf } from "./tenant-records.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { flip: { type: "boolean", default: false }, drills: { type: "string" }, "max-age-days": { type: "string" } },
});
if (positionals.length === 0) throw new Error("the script needs the folder of each shard");
if (values.drills !== undefined && values["max-age-days"] === undefined) throw new Error("the gate of a release needs --max-age-days <n>");
if (values.drills !== undefined && values.flip) throw new Error("--flip is for the gate of a night");
const maxAgeDays = Number(values["max-age-days"] ?? Number.NaN);
if (values["max-age-days"] !== undefined && !(maxAgeDays > 0)) throw new Error(`--max-age-days is not a count of days: ${values["max-age-days"]}`);

const say = (line: string): void => void process.stdout.write(`${line}\n`);

const night = nightOf(readFolders<CellRecord, Summary>(positionals));
const records = loadRecords(night.runs, night.commit, night.at);

/** This function gives the verdict of the full ladder and the problems of the records of the drills. */
const releaseOf = (folder: string): { readonly verdict: LadderVerdict; readonly problems: readonly string[] } => {
  const entries = drillEntries(readFolders<CellRecord, Summary>([folder]));
  // this read stops when the harness and summary.ndjson disagree on a drill
  for (const entry of entries) read(entry);
  const commit = only("the commit of the drills", entries.map(({ record }) => record.code?.commit ?? "no commit"));
  // the clock of the gate decides the age of a record
  const options = { now: new Date().toISOString(), maxAgeDays };
  return { verdict: tenantVerdict(tenantRecords(records, drillRecords(entries, commit)), options), problems: unpinnedOf(entries) };
};

const { verdict, problems } =
  values.drills === undefined
    ? { verdict: loadVerdictOf(records, Number.isNaN(maxAgeDays) ? { now: night.at } : { now: new Date().toISOString(), maxAgeDays }), problems: [] }
    : releaseOf(values.drills);
const bad = [...night.problems, ...problems];
const faults = values.flip ? loadFaults(night.runs, night.commit, night.at) : [];
const stayed = loadFlip(faults);

for (const rung of verdict.rungs) say(`rung ${rung.rung}: ${rung.outcome}, ${rung.reason}`);
for (const reading of nightLatencies(night.runs, night.commit, night.at, processorsOf(positionals))) say(nightLine(reading));
for (const line of bad) say(line);
for (const { rung, measure, outcome } of faults) say(`the fault in "${measure}" at rung ${rung}: ${outcome ?? "the ladder has no such budget"}`);
if (values.flip) say(stayed.length === 0 ? "each fault turns its budget and the ladder red, at each rung" : `the fault left these budgets green: ${stayed.join(", ")}`);
say(`held ${verdict.held ?? "none"}, failed ${verdict.failed}: ${verdict.reason}`);
process.exitCode = verdict.failed || bad.length > 0 || stayed.length > 0 ? 1 : 0;
