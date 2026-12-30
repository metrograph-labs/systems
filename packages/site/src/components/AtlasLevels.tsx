/**
 * The levels of a system on one timeline. An event starts on each level at 0 s, and each lane tells when its level acts.
 * The lanes, their records and their sources are in `../atlas/levels.ts`. The timeline, the player and the cards are the
 * parts of each page of lenses (`./Lens.tsx`). Each knob has one control, on the first card that shows it.
 */
import { useMemo, useState, type ReactElement } from "react";
import { quantity, valueIn } from "@mark1russell7/quantity";
import { LEVEL_DEFAULTS, LEVEL_VIEWS, LEVEL_VISUALS, levelLanes, type LevelRecord, type LevelSettings, type LevelView, type LevelVisual } from "../atlas/levels.ts";
import type { LevelId, Source } from "../atlas/part.ts";
import { controlsOf, sayBand, type Lane, type LaneNames } from "../model/lens.ts";
import { egressKnobs } from "./EgressQueue.tsx";
import { AmountKnob, LensKnobs, TimeKnob, type KnobRegistry } from "./Knobs.tsx";
import { EventsTable, LaneCard, PlayerBar, Timeline, axisOf, isLit, usePlayer, type Scale } from "./Lens.tsx";
import { link } from "./Ledger.tsx";
import { MEMORY_KNOBS } from "./MemoryGrowth.tsx";
import { PATH_KNOBS } from "./RequestPath.tsx";
import Term from "./Term.tsx";

/** The least end of the axis: a frame on the wire takes microseconds, and the logarithmic axis starts there. */
const LEAST = quantity(100, "us");
const VISUALS = new Map(LEVEL_VISUALS.map((visual) => [visual.lens.id, visual]));
const visualOf = (id: string): LevelVisual => VISUALS.get(id as LevelId)!;
const namesOf = (id: string): LaneNames => visualOf(id).lens.names;
const CONTROLS = controlsOf(LEVEL_VISUALS.map(({ lens }) => lens));

/** This function gives the control of each knob of the levels. Most knobs come from the pages of the lab, and some are of the levels alone. */
const levelKnobs = (settings: LevelSettings): KnobRegistry<LevelSettings> => ({
  ...PATH_KNOBS,
  ...MEMORY_KNOBS,
  ...egressKnobs({ ...settings, qdisc: "pfifo" }),
  ...egressKnobs({ ...settings, qdisc: "netem" }),
  // the ring of the card has the rate of the link, and the netem of the device does not
  rate: egressKnobs({ ...settings, qdisc: "pfifo" }).rate!,
  // the cell has a time-out of 5 s, which is below the slider of the request path
  ctEstablished: (value, set) => <TimeKnob label={<Term name="conntrack">conntrack timeout</Term>} value={value} unit="s" min={1} max={432_000} onChange={set} />,
  move: (value, set) => <TimeKnob label="Time to the announce" value={value} unit="ms" min={1} max={10_000} onChange={set} />,
  metres: (value, set) => <AmountKnob label="Length of the cable" value={value} unit="m" min={1} max={100} onChange={set} />,
  hold: (value, set) => <TimeKnob label="Hold time of BGP" value={value} unit="s" min={3} max={600} onChange={set} />,
});

/** The sources of a visual. A source with a link opens its document. A link with no scheme is a path from the home page. */
export function Sources(props: { readonly sources: readonly Source[] }): ReactElement {
  return (
    <>
      {props.sources.map((source, n) => (
        <span key={source.text}>
          {n === 0 ? "" : ", "}
          {source.href === undefined ? source.text : <a href={/^https?:/.test(source.href) ? source.href : link(source.href)}>{source.text}</a>}
        </span>
      ))}
    </>
  );
}

/** The levels as a table: the event, the band, the measured value and the record of each lane. It has the data of the timeline. */
export function LevelsTable(props: { readonly lanes: ReadonlyArray<Lane<LevelId>> }): ReactElement {
  return (
    <div className="sy-scroll">
      <table className="sy-table">
        <thead>
          <tr>
            <th>Level</th>
            <th>At 0 s</th>
            <th className="num">The level acts</th>
            <th className="num">Measured</th>
            <th>Record</th>
          </tr>
        </thead>
        <tbody>
          {props.lanes.map((lane) => (
            <tr key={lane.id}>
              <td>{namesOf(lane.id).title}</td>
              <td>{visualOf(lane.id).event}</td>
              <td className="num">{lane.band === null ? "never" : sayBand(lane.band)}</td>
              <td className="num">{lane.measured.length === 0 ? "none" : lane.measured.map((m) => m.measured).join(", ")}</td>
              <td>{visualOf(lane.id).record}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The timeline of the levels and the card of each level. `open` shows the scene with the parts of a level. */
export default function AtlasLevels(props: { readonly records: readonly LevelRecord[]; readonly open: (view: LevelView["id"]) => void }): ReactElement {
  const [settings, setSettings] = useState<LevelSettings>(LEVEL_DEFAULTS);
  const [scale, setScale] = useState<Scale>("log");
  const [table, setTable] = useState(false);
  const lanes = useMemo(() => levelLanes(settings, props.records), [settings, props.records]);
  const axis = useMemo(() => axisOf(lanes, null, scale, LEAST), [lanes, scale]);
  const player = usePlayer();
  const registry = levelKnobs(settings);
  const change = (next: Partial<LevelSettings>): void => setSettings((now) => ({ ...now, ...next }));
  const reset = (): void => {
    setSettings(LEVEL_DEFAULTS);
    player.restart();
  };
  const known = lanes.filter((lane) => lane.band !== null).sort((a, b) => valueIn(a.band!.low, "s") - valueIn(b.band!.low, "s"));
  const [first, last] = [known[0], known.at(-1)];
  const headline =
    first === undefined || last === undefined
      ? "No level acts."
      : `${namesOf(first.id).title} acts first, at ${sayBand(first.band!)}. ${namesOf(last.id).title} acts last, at ${sayBand(last.band!)}.`;
  return (
    <div className="rp not-content">
      <section className="sy-frame rp-stage" aria-label="The time of each level">
        <header className="sy-head">
          <div className="sy-title">
            <strong>How fast does each level act?</strong>
          </div>
          <div className="sy-row">
            <button type="button" className="sy-button" aria-pressed={settings === LEVEL_DEFAULTS} onClick={reset}>
              The records
            </button>
          </div>
        </header>
        <div className="rp-headline" aria-live="polite">
          <p>{headline}</p>
          <p className="sy-muted">Each lane has its own event at 0 s. The lanes are not one story.</p>
        </div>
        <PlayerBar player={player} scale={scale} setScale={setScale} table={table} setTable={setTable} />
        <div className="sy-body">
          <Timeline lanes={lanes} names={namesOf} fault={null} scale={scale} progress={player.progress} least={LEAST} label={`${headline} The timeline has one lane for each level, from the guest to the path.`} />
          <ul className="rp-legend" aria-label="Legend">
            <li>
              <span className="rp-key rp-key-band" /> the level acts, in this band
            </li>
            <li>
              <span className="rp-key rp-key-recover" /> the level operates again
            </li>
            <li>
              <span className="rp-key rp-key-fire" /> a timer or an interrupt
            </li>
            <li>
              <span className="rp-key rp-key-measured" /> measured median of a cell
            </li>
          </ul>
          <p className="sy-caption">{scale === "log" ? "The axis is logarithmic, thus microseconds and minutes both fit." : "The axis is linear, up to the first answer. An arrow at the right edge shows a later event."}</p>
          {table ? (
            <>
              <LevelsTable lanes={lanes} />
              <EventsTable lanes={lanes} names={namesOf} heading="Level" />
            </>
          ) : null}
        </div>
      </section>
      <ol className="rp-stack" aria-label="The levels">
        {lanes.map((lane) => {
          const visual = visualOf(lane.id);
          const view = LEVEL_VIEWS.find(({ id }) => id === visual.view)!;
          return (
            <li key={lane.id}>
              <LaneCard lane={lane} names={visual.lens.names} lit={isLit(lane, axis, player.progress)} first={first?.id === lane.id}>
                <LensKnobs registry={registry} knobs={CONTROLS.get(lane.id) ?? []} settings={settings} change={change} />
                <div className="rp-source">
                  <p>At 0 s: {visual.event}</p>
                  <p>Record: {visual.record}</p>
                  <p>
                    Sources: <Sources sources={visual.sources} />. More: <a href={link(visual.page.href)}>{visual.page.text}</a>.
                  </p>
                  <button type="button" className="sy-button" onClick={() => props.open(visual.view)}>
                    Show the parts: {view.label.toLowerCase()}
                  </button>
                </div>
              </LaneCard>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
