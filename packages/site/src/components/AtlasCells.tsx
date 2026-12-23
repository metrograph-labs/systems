/** The stages of the faults, the cells and the ideas. Each one plays on the parts of the atlas (`../atlas/lab.ts`). */
import { useMemo, useState, type ReactElement } from "react";
import { CELLS, cellsOfFault, type AtlasCell } from "../atlas/cells.ts";
import { FAULTS, type FaultId } from "../atlas/faults.ts";
import { IDEAS } from "../atlas/ideas.ts";
import { FAULT_SHAPES, play } from "../atlas/lab.ts";
import { count, reading } from "../lib/format.ts";
import { Presets } from "./AtlasKernel.tsx";
import AtlasStage from "./AtlasStage.tsx";
import { axisOf } from "./CellFrame.tsx";
import { SelectKnob } from "./Knobs.tsx";
import Strip, { LANES, type StripData } from "./Strip.tsx";
import Verdict from "./Verdict.tsx";

const ms = (seconds: number): number => seconds * 1000;
const ALONE = "alone";

/** This function gives the plot of a cell with a band or with runs in seconds, or null. */
export const plotOf = (cell: AtlasCell): StripData | null => {
  const runs = cell.unit === undefined ? (cell.runs ?? []) : [];
  if (cell.band === undefined && runs.length === 0) return null;
  return {
    ...(cell.band === undefined ? {} : { band: { low: ms(cell.band[0]), high: ms(cell.band[1]) } }),
    runs: runs.map((run, index) => ({ t: ms(run), row: LANES[index % LANES.length]!, label: `Run ${index + 1}` })),
    ...(cell.median === undefined || cell.unit !== undefined ? {} : { lines: [{ t: ms(cell.median), label: "median" }] }),
  };
};

const UNITS: Readonly<Record<string, string>> = { requests: "failed requests", replicas: "replicas", sockets: "ended sockets" };

/** This function gives the measured value of a cell in words. */
export const medianText = (cell: AtlasCell): string => {
  if (cell.decision === undefined) return "no record on this site";
  if (cell.median === undefined) return "no time";
  return cell.unit === undefined ? reading(ms(cell.median)) : `${count(cell.median)} ${UNITS[cell.unit] ?? cell.unit}`;
};

/** The band of the law of a cell, with its measured runs on the same axis. */
export function CellRecord(props: { readonly cell: AtlasCell; readonly base?: string }): ReactElement {
  const { cell } = props;
  const plot = plotOf(cell);
  return (
    <section className="sy-frame rp-stage not-content" aria-label="The record of the cell">
      <header className="sy-head">
        <div className="sy-title">
          <strong>The law and the record</strong>
          {cell.decision === undefined ? null : <Verdict decision={cell.decision} />}
        </div>
      </header>
      <div className="rp-headline">
        <p>{cell.name}</p>
        <dl className="sy-readout">
          <div>
            <dt>The band of the law</dt>
            <dd>{cell.band === undefined ? "no band of time" : `${reading(ms(cell.band[0]))} to ${reading(ms(cell.band[1]))}`}</dd>
          </div>
          <div>
            <dt>The median of the runs</dt>
            <dd>{medianText(cell)}</dd>
          </div>
          {cell.timer === undefined ? null : (
            <div>
              <dt>What ends the wait</dt>
              <dd>{cell.timer}</dd>
            </div>
          )}
        </dl>
        {cell.href === undefined ? null : (
          <p>
            <a href={`${props.base ?? "../../"}${cell.href}`}>Open the results of this cell</a>
          </p>
        )}
      </div>
      {plot === null ? null : (
        <div className="sy-body">
          <Strip {...plot} {...axisOf([plot])} label={`The band and the runs of ${cell.name}`} />
        </div>
      )}
    </section>
  );
}

const FAULT_OPTIONS = (Object.keys(FAULTS) as FaultId[])
  .map((id) => ({ id, count: cellsOfFault(id).length }))
  .map(({ id, count: cells }) => ({ id, label: `${FAULTS[id].title} (${cells === 0 ? "no cell" : cells === 1 ? "1 cell" : `${count(cells)} cells`})` }));

export default function AtlasCellsStage(props: { readonly fault?: FaultId; readonly cell?: string }): ReactElement {
  const [fault, setFault] = useState<FaultId>(props.fault ?? "blackhole");
  const [name, setName] = useState(props.cell ?? ALONE);
  const cells = useMemo(() => cellsOfFault(fault), [fault]);
  const cell = cells.find((each) => each.name === name);
  const { scene, story } = useMemo(() => play(cell === undefined ? FAULT_SHAPES[fault] : CELLS.shapes[cell.shape]!), [fault, cell]);
  return (
    <>
      <AtlasStage
        question="Which parts does a fault touch?"
        scene={scene}
        story={story}
        controls={
          <div className="sy-knobs">
            <SelectKnob
              label="Fault"
              value={fault}
              options={FAULT_OPTIONS}
              onChange={(next) => {
                setFault(next);
                setName(ALONE);
              }}
            />
            <SelectKnob label="Cell" value={cell?.name ?? ALONE} options={[{ id: ALONE, label: "The fault alone" }, ...cells.map((each) => ({ id: each.name, label: each.name }))]} onChange={setName} />
          </div>
        }
      />
      {cell === undefined ? null : <CellRecord cell={cell} />}
    </>
  );
}

export function AtlasIdeas(props: { readonly start?: string }): ReactElement {
  const [id, setId] = useState(props.start ?? IDEAS[0]!.id);
  const idea = IDEAS.find((each) => each.id === id)!;
  return (
    <>
      <AtlasStage question={idea.question} scene={idea.scene} story={idea.story} presets={<Presets presets={IDEAS} now={id} choose={setId} />} />
      <p className="not-content sy-muted">What the idea needs: {idea.needs}</p>
    </>
  );
}
