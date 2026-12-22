/**
 * The calibration of the harness: the two reference cells at 1, 4 and 8 environments at the same time.
 * One chart shows each reset (the noise of the pipeline itself), and one shows each scaled keepalive
 * against its band. Each row is one level of concurrency. The page gives the study (`lib/stage0.ts`), thus the script of
 * the page does not load a data file.
 */
import type { ReactElement, ReactNode } from "react";
import { duration, reading } from "../lib/format.ts";
import type { Stage0, Stage0Cell } from "../lib/stage0.ts";
import { axisOf } from "./CellFrame.tsx";
import Frame from "./Frame.tsx";
import Legend from "./Legend.tsx";
import Strip from "./Strip.tsx";
import Verdict from "./Verdict.tsx";

type Cell = Stage0Cell;

/** This function gives the cells of one reference cell, in the sequence of the levels. */
const cellsOf = (study: Stage0, reference: string): Cell[] => study.cells.filter((cell) => cell.name.startsWith(`${reference} ×`));
/** This function gives the level of a cell from its name: "×4". */
const levelOf = (cell: Cell): string => cell.name.slice(cell.name.lastIndexOf("×"));

/** each counted run of the cells, on the row of its level of concurrency */
const runsOf = (cells: readonly Cell[]) =>
  cells.flatMap((cell, row) =>
    cell.runs.flatMap((run, n) =>
      run.void !== null || run.elapsed === null ? [] : [{ t: run.elapsed * 1000, row, label: `${levelOf(cell)}, run ${n + 1}` }],
    ),
  );

function Table(props: { readonly cells: readonly Cell[] }): ReactElement {
  return (
    <div className="sy-scroll">
      <table className="sy-table">
        <thead>
          <tr>
            <th>Environments at the same time</th>
            <th className="num">Counted</th>
            <th className="num">Void</th>
            <th className="num">Fastest</th>
            <th className="num">Median</th>
            <th className="num">Slowest</th>
            <th>Verdict</th>
          </tr>
        </thead>
        <tbody>
          {props.cells.map((cell) => {
            const times = cell.runs.flatMap((run) => (run.void === null && run.elapsed !== null ? [run.elapsed * 1000] : []));
            return (
              <tr key={cell.name}>
                <td>{levelOf(cell)}</td>
                <td className="num">{cell.verdict.counted}</td>
                <td className="num">{cell.verdict.voided}</td>
                <td className="num">{duration(Math.min(...times))}</td>
                <td className="num">{cell.verdict.median === null ? "" : duration(cell.verdict.median * 1000)}</td>
                <td className="num">{duration(Math.max(...times))}</td>
                <td>
                  <Verdict decision={cell.verdict.decision} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Level(props: { readonly title: string; readonly cells: readonly Cell[]; readonly prediction: string; readonly chart: ReactNode; readonly children: ReactNode }): ReactElement {
  const holds = props.cells.every((cell) => cell.verdict.decision === "holds");
  const counted = props.cells.reduce((sum, cell) => sum + cell.verdict.counted, 0);
  return (
    <Frame
      name={props.title}
      label={props.title}
      decision={holds ? "holds" : "fails"}
      verdicts={<Verdict decision={holds ? "holds" : "fails"} text={holds ? "at each level" : "at a level"} />}
      readout={[
        { label: "Prediction", value: props.prediction },
        { label: "Levels", value: props.cells.map(levelOf).join(" · ") },
        { label: "Runs", value: `${counted} counted` },
      ]}
      views={["chart", "table"]}
      render={(view) => (view === "table" ? <Table cells={props.cells} /> : props.chart)}
    >
      {props.children}
    </Frame>
  );
}

export default function Calibration({ study }: { readonly study: Stage0 }): ReactElement {
  const resets = cellsOf(study, "reset on the next send");
  const keepalives = cellsOf(study, "scaled keepalive");
  const rows = resets.map(levelOf);
  const { jiffy, delta } = study.floor;
  const resetRuns = runsOf(resets);
  const worst = Math.max(...resetRuns.map((run) => run.t));
  const band = keepalives[0]!.prediction;
  const low = band.low * 1000;
  const high = band.high * 1000;
  const keepaliveRuns = runsOf(keepalives);
  const axis = axisOf([{ band: { low, high }, runs: keepaliveRuns }]);
  const reset = resets[0]!.prediction;
  return (
    <div className="not-content sy-cells">
      <Level
        title="Reset on the next send: the noise of the harness"
        cells={resets}
        prediction={`${reading(reset.low * 1000)} to ${reading(reset.high * 1000)}`}
        chart={
          <>
            <Strip from={0} to={worst * 1.15} runs={resetRuns} rows={rows} label={`Each reset at 1, 4 and 8 environments at the same time. The slowest of ${resetRuns.length} took ${duration(worst)}.`} />
            <Legend runs />
          </>
        }
      >
        <p className="sy-muted">The slowest of {resetRuns.length} resets took {duration(worst)}. The noise of the pipeline, δ_abs, has one jiffy ({duration(jiffy * 1000)}) as its minimum, and δ_abs is {duration(delta * 1000)}.</p>
      </Level>
      <Level
        title="Scaled keepalive: the spread of a timer"
        cells={keepalives}
        prediction={`${reading(low)} to ${reading(high)}`}
        chart={
          <>
            <Strip from={axis.from} to={axis.to} band={{ low, high }} runs={keepaliveRuns} rows={rows} label={`Each scaled keepalive at 1, 4 and 8 environments at the same time, against the prediction of ${duration(low)} to ${duration(high)}.`} />
            <Legend band runs />
          </>
        }
      >
        <p className="sy-muted">The prediction is {duration(low)} to {duration(high)}, for an idle time of 5 s and 3 probes 2 s apart.</p>
      </Level>
    </div>
  );
}
