/**
 * The results of the recovery drills of SYS-94, from the export of `scripts/recovery.ts`. `RecoveryRungs`
 * gives the ladder: the budgets of each rung and the worst value of its drills. `RecoveryTimes` puts each
 * counted run of each drill on one axis of seconds. Thus the growth of the time with the size is clear.
 * A dot is a counted run, and the dashed line is the median, as in each chart of the site.
 *
 * A pointer over a dot, a tap or the focus shows the run. The table view gives the same runs as rows.
 */
import type { ReactElement } from "react";
import copy from "../data/recovery-2026-12-23.json";
import { count } from "../lib/format.ts";
import { RowsFigure, timeText, type ChartRow } from "./RowsChart.tsx";
import Verdict from "./Verdict.tsx";

/** One run of a drill in the copy. A void run can have no number, thus the page shows the counted runs only. */
interface RunOfCopy {
  readonly index: number;
  readonly void: unknown;
  readonly rto: { readonly value: number } | null;
  readonly lost: number | null;
  readonly afterBackup: number | null;
  readonly excess: { readonly value: number } | null;
  readonly holes: number | null;
  readonly sameData: boolean | null;
}

/** The copy of the drills. A copy of a round names each run of CI in `workflowRuns`, and an older copy has only `workflow`. */
export type DrillCopy = Omit<typeof copy, "drills"> & {
  readonly workflowRuns?: readonly string[];
  readonly drills: readonly { readonly id: string; readonly runs: readonly RunOfCopy[] }[];
};

const recovery = copy as unknown as DrillCopy;

/** The runs of CI that made the records of the drills. */
export const runsOfCopy = (from: DrillCopy): readonly string[] => from.workflowRuns ?? [String(from.workflow)];

/** A budget of a rung, in seconds, and the worst value of the drills against it. */
export interface Budgeted {
  readonly limit: number;
  /** This is the worst value, or null when no run gave a value. */
  readonly worst: number | null;
}

/** One rung of the ladder of recovery, as the page shows it. */
export interface RungRow {
  readonly rung: string;
  readonly tenants: number;
  readonly rpo: Budgeted;
  readonly rto: Budgeted;
  /** The outcome of the rung in the ladder verdict: `within`, `beyond` or `cannot decide`. */
  readonly outcome: string;
  readonly locked: boolean;
}

/** This function gives the rungs of the ladder, with the worst value of each budget in time. */
export const rungRows = (from: DrillCopy = recovery): RungRow[] =>
  from.ladder.rungs.map((rung) => {
    const record = from.records.find((each) => each.rung === rung.name)!;
    const verdict = recovery.verdict.rungs.find((each) => each.rung === rung.name)!;
    const values = (measure: string): readonly number[] => record.evidence.find((each) => each.measure === measure)?.values ?? [];
    const budgeted = (measure: string): Budgeted => ({
      limit: rung.budgets.find((each) => each.measure === measure)!.limit,
      worst: values(measure).length === 0 ? null : Math.max(...values(measure)),
    });
    return { rung: rung.name, tenants: rung.at.tenants, rpo: budgeted("rpo"), rto: budgeted("rto"), outcome: verdict.outcome, locked: rung.locked };
  });

/** One counted run of a drill. Times are in seconds. A number is null when the drill did not measure it, for example the time of a store that accepted no write again. */
export interface DrillRun {
  readonly index: number;
  readonly rto: number | null;
  readonly lost: number | null;
  /** The writes that the records show after the last backup, or null for an election. */
  readonly afterBackup: number | null;
  /** The age of the newest kept write at the fault, past the last backup, or null for an election. */
  readonly excess: number | null;
  readonly holes: number | null;
  readonly sameData: boolean | null;
}

/** One drill, as a row of the chart. */
export interface DrillRow {
  readonly id: string;
  readonly label: string;
  /** This is the median of the times, or null when no run has a time. */
  readonly median: number | null;
  readonly runs: readonly DrillRun[];
}

/** The sequence of the rows: the restores by size, then the elections by size. */
const ROWS: readonly (readonly [string, string])[] = [
  ["RD.control", "1 MB, restore, no later write"],
  ["RD.1", "1 MB, restore"],
  ["RD.10.control", "10 MB, restore, no later write"],
  ["RD.10.restore", "10 MB, restore"],
  ["RD.100.restore", "100 MB, restore"],
  ["RD.1000.restore", "1 GB, restore"],
  ["RD.8000.restore", "8 GB, restore"],
  ["RD.100.failover", "100 MB, election"],
  ["RD.1000.failover", "1 GB, election"],
];

/** This function gives the drills in the sequence of the chart, each with its counted runs. */
export const drillRows = (from: DrillCopy = recovery): DrillRow[] =>
  ROWS.map(([id, label]) => {
    const drill = from.drills.find((each) => each.id === id)!;
    const cell = from.cells.find((each) => each.name.startsWith(`${id} `))!;
    return {
      id,
      label,
      median: cell.median,
      runs: drill.runs.filter((run) => run.void === null).map((run) => ({
        index: run.index,
        rto: run.rto?.value ?? null,
        lost: run.lost,
        afterBackup: run.afterBackup,
        excess: run.excess?.value ?? null,
        holes: run.holes,
        sameData: run.sameData,
      })),
    };
  });

export { timeText };

/** This function writes one value of a run, or a dash for a value that the drill did not measure. */
const orDash = (value: number | null, text: (value: number) => string): string => (value === null ? "–" : text(value));

/** This function writes the part of a budget that a value uses, in two digits. */
export const shareText = (each: { readonly limit: number; readonly worst: number }): string => `${Number(((each.worst / each.limit) * 100).toPrecision(2))} %`;

const writes = (n: number): string => `${count(n)} ${n === 1 ? "write" : "writes"}`;

/** This function writes what one run did, for the tooltip and for the label of its dot. */
export const runText = (row: DrillRow, run: DrillRun): string => {
  if (run.rto === null || run.lost === null) return `${row.id}, run ${run.index} of ${row.runs.length}. The drill did not measure each number of this run.`;
  const loss = run.afterBackup === null ? "No accepted write lost." : run.lost === 0 ? "No write lost: none came after the backup." : `${writes(run.lost)} lost, each one after the last backup, and no hole.`;
  return `${row.id}, run ${run.index} of ${row.runs.length}. ${loss}`;
};

/** This component gives the worst value on one line, and its budget and share on the next. Thus the 4 columns fit a phone. */
function Against({ value }: { readonly value: Budgeted }): ReactElement {
  return (
    <>
      {orDash(value.worst, timeText)}
      <span className="sy-recovery-budget">
        <span>of {timeText(value.limit)}</span> {value.worst === null ? null : <span>({shareText({ limit: value.limit, worst: value.worst })})</span>}
      </span>
    </>
  );
}

/** This component gives the ladder of recovery: a row for each rung. */
export function RecoveryRungs({ from = recovery }: { readonly from?: DrillCopy }): ReactElement {
  return (
    <figure className="sy-rows-figure not-content">
      <div className="sy-scroll">
        <table className="sy-table">
          <thead>
            <tr>
              <th>Rung</th>
              <th className="num">Worst RPO</th>
              <th className="num">Worst RTO</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {rungRows(from).map((row) => (
              <tr key={row.rung}>
                <th scope="row">{count(row.tenants)}</th>
                <td className="num">
                  <Against value={row.rpo} />
                </td>
                <td className="num">
                  <Against value={row.rto} />
                </td>
                <td>
                  <Verdict decision={row.outcome === "within" ? "holds" : "fails"} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <figcaption>
        The worst value of the counted runs of each drill, and the part of the budget that it uses. The RPO is the backup schedule of the rung plus the excess that the drill measured, thus the schedule gives most of it. Each RTO starts at the fault, thus it has no detection time and no human time. The records of the rungs are from CI, run{" "}
        {runsOfCopy(from).map((run, at) => (
          <span key={run}>
            {at === 0 ? "" : ", "}
            <a href={`https://github.com/metrograph-labs/systems/actions/runs/${run}`}>{run}</a>
          </span>
        ))}
        .
      </figcaption>
    </figure>
  );
}

function Table(props: { readonly rows: readonly DrillRow[] }): ReactElement {
  return (
    <div className="sy-scroll">
      <table className="sy-table">
        <thead>
          <tr>
            <th>Drill</th>
            <th className="num">Run</th>
            <th className="num">RTO</th>
            <th className="num">Lost</th>
            <th className="num">After the backup</th>
            <th className="num">Excess</th>
            <th className="num">Holes</th>
            <th>Same data</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.flatMap((row) =>
            row.runs.map((run) => (
              <tr key={`${row.id} ${run.index}`}>
                <th scope="row">{row.label}</th>
                <td className="num">{run.index}</td>
                <td className="num">{orDash(run.rto, timeText)}</td>
                <td className="num">{orDash(run.lost, count)}</td>
                <td className="num">{orDash(run.afterBackup, count)}</td>
                <td className="num">{orDash(run.excess, timeText)}</td>
                <td className="num">{orDash(run.holes, count)}</td>
                <td>{run.sameData === null ? "–" : run.sameData ? "yes" : "no"}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </div>
  );
}

/** This function gives a drill as a row of the chart. */
const chartRow = (row: DrillRow): ChartRow => ({
  id: row.id,
  label: row.label,
  right: orDash(row.median, timeText),
  ...(row.median === null ? {} : { median: row.median }),
  dots: row.runs.flatMap((run) => (run.rto === null ? [] : [{ key: `${run.index}`, at: run.rto, value: timeText(run.rto), text: runText(row, run) }])),
});

/** This component puts each run of each drill on one axis of seconds, with a table view. */
export function RecoveryTimes({ from }: { readonly from?: DrillCopy }): ReactElement {
  const rows = drillRows(from);
  const highest = Math.max(1, ...rows.flatMap((row) => row.runs.map((run) => run.rto ?? 0)));
  const to = Math.ceil((highest * 1.03) / 5) * 5;
  return (
    <RowsFigure
      rows={rows.map(chartRow)}
      to={to}
      label={`The time from the fault to the first accepted write, for each run of each drill, from 0 to ${to} s. ${rows.map((row) => `${row.label}: the median is ${orDash(row.median, timeText)}.`).join(" ")}`}
      table={<Table rows={rows} />}
      caption="The time from the fault to the first accepted write. A dot is a counted run, and the dashed line and the number at the right are the median. The time has no detection time and no human time."
    />
  );
}
