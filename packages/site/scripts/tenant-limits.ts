// The latency limits of the ladder of tenants, from the logs of the nights (SYS-93).
//
//   pnpm exec tsx packages/site/scripts/tenant-limits.ts <log>...
//
// Each log is the text of the job `tenants` of one night of the workflow Cells. The job writes one line for
// each rung, thus this script needs no artifact. It gives the limits of each rung with 5 nights or more, as
// the entries of LATENCY_LIMITS in packages/cells/src/tenant-latency.ts. It exits with 1 when a rung has no limit.

import { readFileSync } from "node:fs";
import { latencyLimits, limitsText, readNights } from "../../cells/src/tenant-latency.ts";

const say = (line: string): void => void process.stdout.write(`${line}\n`);

const logs = process.argv.slice(2);
if (logs.length === 0) throw new Error("the script needs the log of each night");
const proposals = latencyLimits(readNights(logs.map((log) => readFileSync(log, "utf8")).join("\n")));
for (const { tenants, limit, why } of proposals) say(`rung ${tenants}: ${limit === null ? "no limit" : `p95 ${limit.p95} ms, p99 ${limit.p99} ms`}, ${why}`);
const text = limitsText(proposals);
if (text !== "") say(text);
process.exitCode = proposals.some(({ limit }) => limit === null) ? 1 : 0;
