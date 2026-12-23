/**
 * A chart of rows on one axis of seconds, and its figure with a table view. Each row has a name, a number at
 * the right and a dot for each counted run. A row can also have a dashed median, a shaded band and a mark.
 *
 * A pointer over a dot, a tap or the focus shows the run. The table view gives the same runs as rows.
 */
import { useState, type ReactElement, type ReactNode } from "react";
import { count, duration } from "../lib/format.ts";
import { DotsPlot, type PlotData } from "./DotsPlot.tsx";

/** One counted run on a row. */
export interface RowDot {
  readonly key: string;
  /** The place of the dot on the axis, in seconds. */
  readonly at: number;
  /** A hollow dot is a run in which the event of the chart did not occur. */
  readonly hollow?: boolean;
  /** The line of the dot on a row with `tracks`. */
  readonly track?: number;
  /** The first line of the tooltip. */
  readonly value: string;
  /** The second line of the tooltip. */
  readonly text: string;
}

/** One row of the chart. */
export interface ChartRow {
  readonly id: string;
  readonly label: string;
  /** The number at the right of the row. */
  readonly right: string;
  readonly median?: number;
  readonly band?: { readonly low: number; readonly high: number };
  /** A solid line at this place on the axis, in seconds. */
  readonly mark?: number;
  /** With this count, each dot goes on its `track`, thus each run has a line of its own. */
  readonly tracks?: number;
  readonly dots: readonly RowDot[];
}

/** This function writes a time in seconds, to the hundredth. */
export const timeText = (seconds: number): string => duration(Math.round(seconds * 100) * 10);

/** This function gives the rows as the data of the dot plot. `to` is the end of the axis in seconds. */
export const rowsData = (rows: readonly ChartRow[], to?: number): PlotData => ({
  rows: rows.map((row) => ({ name: row.label, note: row.right, median: row.median, band: row.band, mark: row.mark, tracks: row.tracks })),
  dots: rows.flatMap((row, n) => row.dots.map((dot) => ({ key: `${row.id} ${dot.key}`, row: n, value: dot.at, open: dot.hollow, track: dot.track, title: dot.value, text: dot.text }))),
  values: { min: 0, max: to },
});

/** This component draws the rows. `to` is the end of the axis in seconds, and `label` tells a screen reader what the chart holds. */
export function RowsChart(props: { readonly rows: readonly ChartRow[]; readonly to: number; readonly label: string }): ReactElement {
  return <DotsPlot {...rowsData(props.rows, props.to)} format={(seconds) => `${count(seconds)} s`} label={props.label} />;
}

/** This component gives the chart of the rows and a table view of the same runs, with a caption. */
export function RowsFigure(props: { readonly rows: readonly ChartRow[]; readonly to: number; readonly label: string; readonly legend?: ReactNode; readonly table: ReactElement; readonly caption: ReactNode }): ReactElement {
  const [view, setView] = useState<"chart" | "table">("chart");
  return (
    <figure className="sy-rows-figure not-content">
      <div className="sy-row">
        <span className="sy-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={view === "chart"} onClick={() => setView("chart")}>
            Chart
          </button>
          <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}>
            Table
          </button>
        </span>
      </div>
      {view === "chart" ? <RowsChart rows={props.rows} to={props.to} label={props.label} /> : props.table}
      {view === "chart" ? props.legend : null}
      <figcaption>{props.caption}</figcaption>
    </figure>
  );
}
