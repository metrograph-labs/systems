/**
 * The band of the stall cells of C, before and after SYS-48. In a stall, candidate C (GOAWAY on HTTP/2)
 * fails the requests of each session on the target until the event loop resumes. SYS-48 adds the backlog
 * term to the band of these cells. With n sessions on the target, the window closes up to
 * (n − 1) × 45 ms + 100 ms later.
 *
 * Each dataplane has two rows on one axis of failed requests. The row `before` has the grey band without the
 * term, and the counted runs of the earlier copy. The row `after` has the blue band with the term, and the
 * counted runs of SYS-48. A run out of its band is a red mark with a cross and a note, thus it does not
 * depend on color alone.
 *
 * A pointer over a dot, a tap or the focus shows the run, the cell, the count and the two bands. Each dot
 * links to the frame of its cell. The table view gives the same runs as rows.
 */
import { useState, type ReactElement } from "react";
import s2Stall from "../data/s2-stall-2026-10-26.json";
import s2StallBand from "../data/s2-stall-band-2026-10-28.json";
import s2StallCilium from "../data/s2-stall-cilium-2026-10-27.json";
import { count } from "../lib/format.ts";
import { DotsPlot, Miss, type PlotData, type PlotDot } from "./DotsPlot.tsx";
import { kindCellId } from "./RunResults.tsx";
import { VerdictIcon } from "./Verdict.tsx";

/** The dataplanes of the stall cells of C, in the sequence of the kind page. */
export const STALL_MODES = ["iptables", "ipvs", "nftables", "cilium"] as const;
type Mode = (typeof STALL_MODES)[number];

/** The CI runs of the copies: the stall of kube-proxy, the stall of Cilium, and the stall band of SYS-48. */
export const STALL_RUNS = { stall: 40406199754, cilium: 40558968382, band: 40643221421 } as const;

interface Band {
  readonly low: number;
  readonly high: number;
}

/** One counted run on the chart: its copy, its CI run, its place in the cell, its count, and the frame of its cell. */
export interface BandRun {
  readonly mode: Mode;
  /** `before`: the copy without the term. `after`: the copy of SYS-48, with the term. */
  readonly copy: "before" | "after";
  readonly run: number;
  readonly index: number;
  readonly of: number;
  readonly value: number;
  readonly cell: string;
  readonly href: string;
  /** the band that the verdict of the run used */
  readonly band: Band;
  /** the count above the band without the term, or 0 */
  readonly overOld: number;
  /** the count above the band with the term, or 0 */
  readonly overNew: number;
}

/** The two bands of one dataplane, the decisions of its two cells, and its counted runs. */
export interface ModeBands {
  readonly mode: Mode;
  readonly old: Band;
  readonly new: Band;
  readonly before: { readonly run: number; readonly decision: string };
  readonly after: { readonly run: number; readonly decision: string };
  readonly runs: readonly BandRun[];
}

type StallCell = (typeof s2Stall.cells)[number];

const cellOf = (cells: readonly StallCell[], mode: Mode): StallCell => {
  const found = cells.find((cell) => cell.id === `S2.T07.${mode}.goaway.stall`);
  if (found === undefined) throw new Error(`no stall cell of C in ${mode}`);
  return found;
};

const bandOf = (cell: StallCell): Band => {
  const expected = (cell as { readonly candidate?: { readonly expected?: Band } }).candidate?.expected;
  if (expected === undefined) throw new Error(`the stall cell ${cell.id} has no expected count`);
  return { low: expected.low, high: expected.high };
};

/** This function gives the two bands and the counted runs of each dataplane, from the three copies. */
export const stallBands = (): ModeBands[] =>
  STALL_MODES.map((mode) => {
    const earlier = mode === "cilium" ? s2StallCilium : s2Stall;
    const beforeRun = mode === "cilium" ? STALL_RUNS.cilium : STALL_RUNS.stall;
    const before = cellOf(earlier.cells as readonly StallCell[], mode);
    const after = cellOf(s2StallBand.cells as readonly StallCell[], mode);
    const old = bandOf(before);
    const now = bandOf(after);
    const over = (value: number, band: Band): number => Math.max(0, value - band.high);
    const runsOf = (cell: StallCell, copy: "before" | "after", run: number, band: Band): BandRun[] =>
      cell.values.map((value, n) => ({
        mode,
        copy,
        run,
        index: n + 1,
        of: cell.values.length,
        value,
        cell: cell.id,
        href: `#${kindCellId(cell, copy === "after" ? "sys-48" : undefined)}`,
        band,
        overOld: over(value, old),
        overNew: over(value, now),
      }));
    return {
      mode,
      old,
      new: now,
      before: { run: beforeRun, decision: before.decision },
      after: { run: STALL_RUNS.band, decision: after.decision },
      runs: [...runsOf(before, "before", beforeRun, old), ...runsOf(after, "after", STALL_RUNS.band, now)],
    };
  });

/** This function tells if a run is out of the band that its verdict used. */
export const outOfBand = (run: BandRun): boolean => run.value < run.band.low || run.value > run.band.high;

const requests = (n: number): string => `${count(n)} failed ${n === 1 ? "request" : "requests"}`;
const bandText = (band: Band): string => `${count(band.low)} to ${count(band.high)}`;
const runName = (run: BandRun): string => `run ${run.index} of ${run.of} of CI run ${run.run}`;
const sideText = (over: number): string => (over === 0 ? "in" : `${count(over)} over`);

/** This function writes what a run measured against each band, for the tooltip and for the label of its link. */
export const runText = (run: BandRun, bands: ModeBands): string =>
  `${run.cell}, ${runName(run)}. Without the term, the band is ${bandText(bands.old)}: ${sideText(run.overOld)}. With the term, the band is ${bandText(bands.new)}: ${sideText(run.overNew)}.`;

/** The ranges of the axis: the whole band, or its top end, where the two bands end. */
const RANGES = { whole: { from: 0, label: "The whole band" }, top: { from: 1400, label: "The top end" } } as const;
type Range = keyof typeof RANGES;

/** This function gives the bands and the runs as the data of the dot plot. `hidden` is the count of the runs below the start of the axis. */
export const stallData = (modes: readonly ModeBands[], range: Range): PlotData & { readonly values: { readonly min: number; readonly max: number }; readonly hidden: number } => {
  const highest = Math.max(...modes.flatMap((m) => [m.old.high, m.new.high, ...m.runs.map((run) => run.value)]));
  const { from } = RANGES[range];
  const parts = modes.flatMap((bands) => (["before", "after"] as const).map((copy) => ({ bands, copy, band: copy === "before" ? bands.old : bands.new, runs: bands.runs.filter((run) => run.copy === copy) })));
  const rows = parts.map(({ bands, copy, band, runs }) => {
    const miss = runs.find(outOfBand);
    return {
      name: `${bands.mode}, ${copy}`,
      note: miss === undefined ? undefined : `${count(miss.value)}: ${count(miss.overOld)} over its band`,
      alarm: miss !== undefined,
      // The axis of the top end starts in the band, thus the band has no line at that side.
      band: { low: Math.max(band.low, from), high: band.high },
      edges: band.low >= from ? ("both" as const) : ("high" as const),
      bandClass: copy === "before" ? "sy-stall-old" : "sy-band",
    };
  });
  const dots = parts.flatMap(({ bands, runs }, row) =>
    runs
      .filter((run) => run.value >= from)
      .map((run): PlotDot => ({ key: `${run.mode} ${run.copy} ${run.index}`, row, value: run.value, title: requests(run.value), text: runText(run, bands), href: run.href, miss: outOfBand(run) })),
  );
  return { rows, dots, values: { min: from, max: Math.ceil((highest * 1.03) / 100) * 100 }, hidden: modes.flatMap((bands) => bands.runs).length - dots.length };
};

function Chart(props: { readonly modes: readonly ModeBands[]; readonly range: Range }): ReactElement {
  const { modes } = props;
  const { hidden, ...data } = stallData(modes, props.range);
  const { min, max } = data.values;
  const label = `The failed requests of the stall cells of C, against the band without the backlog term and the band with it, from ${count(min)} to ${count(max)}. ${modes
    .map((bands) => {
      const misses = bands.runs.filter(outOfBand);
      return `${bands.mode}: without the term ${bandText(bands.old)}, with the term ${bandText(bands.new)}. ${misses.length === 0 ? "Each run is in its band" : misses.map((run) => `${requests(run.value)} in ${runName(run)}, ${count(run.overOld)} over the band without the term`).join(". ")}.`;
    })
    .join(" ")}`;
  return (
    <>
      <DotsPlot {...data} format={count} label={label} className="sy-stall" hint="Select the dot to go to its cell." />
      {hidden === 0 ? null : <p className="sy-caption sy-stall-hidden">The axis starts at {count(min)}, thus it does not show the {count(hidden)} runs with fewer failed requests.</p>}
    </>
  );
}

function Table(props: { readonly modes: readonly ModeBands[] }): ReactElement {
  const { modes } = props;
  const first = modes[0]!;
  return (
    <div className="sy-scroll">
      <table className="sy-table sy-stall-table">
        <thead>
          <tr>
            <th>Mode</th>
            <th>CI run</th>
            <th className="num">Run</th>
            <th className="num">
              <span>Failed</span>
              <span>requests</span>
            </th>
            <th className="num">
              <span>Without the term</span>
              <span>{bandText(first.old)}</span>
            </th>
            <th className="num">
              <span>With the term</span>
              <span>{bandText(first.new)}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {modes.flatMap((bands) =>
            bands.runs.map((run) => (
              <tr key={`${run.mode} ${run.copy} ${run.index}`}>
                <td>
                  <a href={run.href}>
                    <code>{run.mode}</code>
                  </a>
                </td>
                <td>
                  <a href={`https://github.com/mark1russell7/systems/actions/runs/${run.run}`}>{`${run.run}`}</a>
                </td>
                <td className="num">{`${run.index} of ${run.of}`}</td>
                <td className="num">{count(run.value)}</td>
                {[run.overOld, run.overNew].map((over, side) => (
                  <td key={side} className="num">
                    {over === 0 ? (
                      "in"
                    ) : (
                      <span className="sy-note" data-status="critical">
                        <VerdictIcon decision="fails" />
                        {sideText(over)}
                      </span>
                    )}
                  </td>
                ))}
              </tr>
            )),
          )}
        </tbody>
      </table>
    </div>
  );
}

/** The chart of the stall band of SYS-48, with a switch to its table and a switch of the range of its axis. */
export default function StallBand(): ReactElement {
  const modes = stallBands();
  const [view, setView] = useState<"chart" | "table">("chart");
  const [range, setRange] = useState<Range>("whole");
  const misses = modes.flatMap((bands) => bands.runs).filter(outOfBand);
  const first = modes[0]!;
  return (
    <figure className="sy-stall-figure not-content">
      <div className="sy-row sy-stall-controls">
        <span className="sy-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={view === "chart"} onClick={() => setView("chart")}>
            Chart
          </button>
          <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}>
            Table
          </button>
        </span>
        {view === "chart" ? (
          <span className="sy-switch" role="group" aria-label="The range of the axis">
            {(Object.keys(RANGES) as Range[]).map((each) => (
              <button key={each} type="button" aria-pressed={range === each} onClick={() => setRange(each)}>
                {RANGES[each].label}
              </button>
            ))}
          </span>
        ) : null}
      </div>
      {view === "chart" ? (
        <>
          <ul className="sy-legend" aria-label="Legend">
            <li>
              <svg width="18" height="12" aria-hidden="true">
                <rect className="sy-stall-old-fill" x="1" y="0" width="16" height="12" />
                <path className="sy-stall-old-edge" d="M17 0v12" />
              </svg>
              {`Without the backlog term, ${bandText(first.old)}, and its runs`}
            </li>
            <li>
              <svg width="18" height="12" aria-hidden="true">
                <rect className="sy-band-fill" x="1" y="0" width="16" height="12" />
                <path className="sy-band-edge" d="M17 0v12" />
              </svg>
              {`With the term (SYS-48), ${bandText(first.new)}, and its runs`}
            </li>
            <li>
              <svg width="12" height="12" aria-hidden="true">
                <circle className="sy-run" cx="6" cy="6" r="4" />
              </svg>
              Counted run in its band
            </li>
            {misses.length === 0 ? null : (
              <li>
                <svg width="14" height="14" aria-hidden="true">
                  <Miss x={7} y={7} />
                </svg>
                Counted run out of its band
              </li>
            )}
          </ul>
          <Chart modes={modes} range={range} />
        </>
      ) : (
        <Table modes={modes} />
      )}
      <figcaption>
        The failed requests of each counted run of the stall cells of C, on one axis. The bands are at the setting of 20 ms. The earlier copies are from the CI runs {STALL_RUNS.stall} and {STALL_RUNS.cilium}, and SYS-48 is from {STALL_RUNS.band}.
      </figcaption>
    </figure>
  );
}
