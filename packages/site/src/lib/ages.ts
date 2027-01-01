// The age of each study, oldest first: the copy that a page shows, the lab that writes it again, and the last day of its
// limit. The build makes these rows from the stamps, thus no person types a date, a commit or a run.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { datedName } from "./newest-copy.ts";
import { siteDataStamps } from "./stamps.ts";

/**
 * This is the lab of each series of copies, by the name of its selection. A round `refresh-<n>` operates in the workflow
 * Cells, and the other selections are studies with a schedule of their own. A test holds this list to the plan of the cells.
 */
export const LABS: Readonly<Record<string, string>> = {
  mongodb: "refresh-0",
  faults: "refresh-0",
  calibration: "refresh-0",
  egress: "refresh-0",
  rabbitmq: "refresh-1",
  sentinel: "refresh-1",
  topologies: "refresh-1",
  http: "refresh-1",
  "port-range": "refresh-1",
  recovery: "refresh-1",
  socketio: "refresh-1",
  pg: "refresh-2",
  grpc: "refresh-3",
  memory: "refresh-3",
  r3: "refresh-r3",
  t15: "refresh-mesh",
  kind: "refresh-kind",
  "s2-pulsar": "refresh-pulsar",
};

const DAY = 86_400_000;

/** One copy on one page, with its age. */
export interface AgeRow {
  /** This is the id of the page, for example `results/pg`. The id of the home page is `index`. */
  readonly page: string;
  /** This is the name of the data file. */
  readonly copy: string;
  /** This is the day of the runs. */
  readonly day: string;
  /** This is the last day inside the limit. */
  readonly last: string;
  /** This is the selection of the lab that writes the copy again. It is undefined for a copy that no lab writes. */
  readonly lab: string | undefined;
  readonly commit: string | undefined;
  /** These are the ids of the runs of CI that made the records. */
  readonly runs: readonly string[];
}

/** This function gives the lab of a copy, or undefined. A test, and not the build, stops a copy of a page with a limit and with no lab. */
export const labOf = (copy: string): string | undefined => LABS[datedName(copy)?.series ?? ""];

/** This function gives the runs of CI of a copy. The export of the drills has the field `workflow` before its first round. */
const runsOf = (folder: string, copy: string): readonly string[] => {
  const data = JSON.parse(readFileSync(join(folder, copy), "utf8")) as { readonly workflowRuns?: readonly string[]; readonly workflow?: number };
  return data.workflowRuns ?? (data.workflow === undefined ? [] : [String(data.workflow)]);
};

/** This function gives each copy of each page with a limit. The copy that reaches its limit first is the first row. */
export function ageRows(folder: string): AgeRow[] {
  return siteDataStamps(folder)
    .pages.flatMap(({ page, runs, limit }) =>
      limit === undefined
        ? []
        : runs.map((run) => {
            const day = run.date.slice(0, 10);
            return {
              page: page.replace(/\/?index\.html$/, "") || "index",
              copy: run.id,
              day,
              last: new Date(Date.parse(day) + limit.days * DAY).toISOString().slice(0, 10),
              lab: labOf(run.id),
              commit: run.commit,
              runs: runsOf(folder, run.id),
            };
          }),
    )
    .sort((a, b) => a.last.localeCompare(b.last) || a.page.localeCompare(b.page));
}

/** This function gives the labs of a page with a limit, or an empty list for a page with none. */
export const labsOfPage = (folder: string, id: string): readonly string[] => [...new Set(ageRows(folder).flatMap((row) => (row.page === id && row.lab !== undefined ? [row.lab] : [])))];
