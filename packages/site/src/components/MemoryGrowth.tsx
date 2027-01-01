/**
 * The memory of a process. Programs grow in one cgroup, next to its page cache. The page computes in the
 * browser when the kernel takes the page cache back, and when it puts a program to sleep. It also computes
 * what the pressure counts, and which task the OOM killer takes.
 *
 * The five lanes are the lenses of `../model/lenses/memory.ts`. The timeline, the player and the cards are
 * the parts of each page of lenses (`./Lens.tsx`). The chart of the memory is under the
 * lanes, on the axis of the timeline. It shows what the cgroup holds, and the sleep of each charge.
 */
import { useMemo, useState, type PointerEvent, type ReactElement } from "react";
import { format, quantity, valueIn, type Quantity } from "@mark1russell7/quantity";
import type { QueueCopy } from "../lib/cell-copy.ts";
import { say, type Lane, type LaneNames } from "../model/lens.ts";
import {
  MEMORY_DEFAULTS,
  MEMORY_PRESETS,
  OTHER_PAGES,
  headlineOf,
  memoryLenses,
  memoryModel,
  pagesText,
  sec,
  sizeText,
  usageOf,
  type MemoryLaneId,
  type MemoryModel,
  type MemoryPoint,
  type MemorySettings,
  type Program,
} from "../model/lenses/memory.ts";
import { AmountKnob, Choice, CountKnob, LensKnobs, OptionalAmountKnob, OptionalTimeKnob, hzKnob, type KnobRegistry } from "./Knobs.tsx";
import { EventsTable, LaneCard, PlayerBar, Timeline, TimelineLegend, axisOf, isLit, usePlayer, type Axis, type Scale } from "./Lens.tsx";
import { useWidth } from "./Strip.tsx";
import { MEMORY_COPY } from "./MemoryResults.tsx";
import Term from "./Term.tsx";

// the names and the knobs of a lens do not change with the copy of the cells
const LENSES = memoryLenses(null);
const ORDER: readonly MemoryLaneId[] = ["programs", "cache", "throttle", "pressure", "oom"];
const namesOf = (id: string): LaneNames => LENSES[id as MemoryLaneId].names;

const MiB = (value: number): Quantity => quantity(value, "MiB");

// ---------------------------------------------------------------------------------------------
// the knobs
// ---------------------------------------------------------------------------------------------

/** The control of the programs: a count, and the memory and the `oom_score_adj` of each program. */
function ProgramsControl(props: { readonly value: readonly Program[]; readonly onChange: (programs: Program[]) => void }): ReactElement {
  const { value, onChange } = props;
  const resize = (count: number): void => onChange(Array.from({ length: count }, (_, index) => value[index] ?? { name: `program ${index + 1}`, size: MiB(50), adj: 0 }));
  const set = (at: number, patch: Partial<Program>): void => onChange(value.map((program, index) => (index === at ? { ...program, ...patch } : program)));
  return (
    <div className="eq-train" role="group" aria-label="The programs of the cgroup">
      <CountKnob label="Programs" value={value.length} min={1} max={3} onChange={resize} />
      {value.map((program, index) => (
        <div key={index} className="eq-train sy-wide" role="group" aria-label={program.name}>
          <AmountKnob label={`Memory of ${program.name}`} value={program.size} unit="MiB" min={1} max={400} step={1} print={sizeText} onChange={(size) => set(index, { size })} />
          <CountKnob label={<Term name="oom_score_adj">{`oom_score_adj of ${program.name}`}</Term>} value={program.adj} min={-1000} max={1000} onChange={(adj) => set(index, { adj })} />
        </div>
      ))}
    </div>
  );
}

/** The control of each knob of the memory. The page of the whole path shows the same controls. */
export const MEMORY_KNOBS: KnobRegistry<MemorySettings> = {
  programs: (value, set) => <ProgramsControl value={value} onChange={set} />,
  pace: (value, set) => <AmountKnob label="How fast a program touches memory" value={value} unit="MiB/s" min={1} max={1000} onChange={set} />,
  pageCache: (value, set) => <OptionalAmountKnob label={<Term name="page cache">Page cache at the start</Term>} name="Page cache at the start" value={value} unit="MiB" min={1} max={400} onValue={60} print={sizeText} onChange={set} />,
  tmpfs: (value, set) => <OptionalAmountKnob label={<Term name="reclaim">Files of a tmpfs, which the reclaim cannot free</Term>} name="Files that the reclaim cannot free" value={value} unit="MiB" min={1} max={400} onValue={60} print={sizeText} onChange={set} />,
  memoryHigh: (value, set) => <OptionalAmountKnob label={<Term name="memory.high" />} name="memory.high" value={value} unit="MiB" min={20} max={1000} onValue={180} print={sizeText} onChange={set} />,
  memoryMax: (value, set) => <OptionalAmountKnob label={<Term name="memory.max" />} name="memory.max" value={value} unit="MiB" min={20} max={1000} onValue={200} print={sizeText} onChange={set} />,
  oomGroup: (value, set) => (
    <Choice
      label={<Term name="memory.oom.group">What the OOM killer takes</Term>}
      name="What the OOM killer takes"
      options={[
        { id: "task", label: "One task" },
        { id: "cgroup", label: "The whole cgroup" },
      ]}
      value={value ? "cgroup" : "task"}
      onChange={(next) => set(next === "cgroup")}
    />
  ),
  psiTrigger: (value, set) => <OptionalTimeKnob label={<Term name="pressure trigger">Pressure stall in 1 s that tells a monitor</Term>} name="Pressure stall that tells a monitor" value={value} unit="ms" min={10} max={1000} onValue={150} onChange={set} />,
  hz: hzKnob,
};

// ---------------------------------------------------------------------------------------------
// the chart of the memory
// ---------------------------------------------------------------------------------------------

/** This function gives the point of the growth at a time: the last one at or before it. */
const pointAt = (model: MemoryModel, t: number): MemoryPoint => {
  let low = 0;
  let high = model.points.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (model.points[mid]!.t <= t) low = mid;
    else high = mid - 1;
  }
  return model.points[low]!;
};

/**
 * This function gives the points that the chart draws: at most two for each pixel. It keeps each fall of the
 * usage, thus a kill keeps its edge.
 */
const drawn = (points: readonly MemoryPoint[], X: (t: number) => number): MemoryPoint[] => {
  const out: MemoryPoint[] = [];
  points.forEach((point, index) => {
    const next = points[index + 1];
    const last = out.at(-1);
    const falls = next !== undefined && usageOf(next) < usageOf(point);
    const fell = index > 0 && usageOf(point) < usageOf(points[index - 1]!);
    if (last === undefined || next === undefined || falls || fell || X(point.t) - X(last.t) >= 0.5) out.push(point);
  });
  return out;
};

/** One layer of the stack: its name, its class, and its pages at a point. */
interface Layer {
  readonly name: string;
  readonly kind: "other" | "program" | "cache" | "tmpfs";
  readonly pages: (point: MemoryPoint) => number;
}

const layersOf = (settings: MemorySettings): Layer[] => [
  { name: "other pages", kind: "other", pages: () => OTHER_PAGES },
  ...(valueIn(settings.tmpfs, "B") === 0 ? [] : [{ name: "tmpfs", kind: "tmpfs" as const, pages: (point: MemoryPoint) => point.tmpfs }]),
  ...settings.programs.map((program, index): Layer => ({ name: program.name, kind: "program", pages: (point) => point.rss[index]! })),
  { name: "page cache", kind: "cache", pages: (point) => point.cache },
];

const MEMORY_HEIGHT = 190;
const SLEEP_HEIGHT = 60;
const TOP = 26;

/**
 * The chart of the memory. The upper part is what the cgroup holds, as a stack: the other pages, each
 * program and the page cache, with the two limits. The lower part has one line for each sleep of the
 * throttle. A pointer on the chart reads one time. Without a pointer, the cursor is the one of the player.
 */
function MemoryChart(props: { readonly settings: MemorySettings; readonly axis: Axis; readonly now: number; readonly label: string }): ReactElement {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const { settings, axis } = props;
  const model = memoryModel(settings);
  const left = 64;
  const right = 14;
  const plot = Math.max(width - left - right, 40);
  const X = (t: number): number => left + plot * Math.min(Math.max(axis.x(t), 0), 1);
  const memoryBottom = TOP + MEMORY_HEIGHT;
  const sleepTop = memoryBottom + 40;
  // with no sleep, the lower part has no height
  const sleepBottom = model.sleeps.length === 0 ? memoryBottom : sleepTop + SLEEP_HEIGHT;
  const height = sleepBottom + 26;

  const limits = [
    ...(model.high === null ? [] : [{ name: "memory.high", pages: model.high, className: "mg-limit mg-high" }]),
    ...(model.max === null ? [] : [{ name: "memory.max", pages: model.max, className: "mg-limit mg-max" }]),
  ];
  // a limit far above the growth does not flatten it: the legend then gives the limit
  const shown = limits.filter((limit) => limit.pages <= model.peak * 1.6);
  const ceiling = Math.max(model.peak, ...shown.map((limit) => limit.pages)) * 1.1;
  const Y = (pages: number): number => memoryBottom - (MEMORY_HEIGHT * pages) / ceiling;
  const layers = useMemo(() => layersOf(settings), [settings]);

  const paths = useMemo(() => {
    const points = drawn(model.points, X);
    const floors = points.map(() => 0);
    const end = X(axis.end);
    return layers.map((layer) => {
      const low = [...floors];
      points.forEach((point, index) => (floors[index]! += layer.pages(point)));
      // each value holds from its point to the next one, thus the edge of a layer is a step
      const top = points.map((point, index) => `${index === 0 ? "M" : "H"} ${X(point.t)}${index === 0 ? " " : " V "}${Y(floors[index]!)}`).join(" ");
      const back = points.map((point, index) => `V ${Y(low[index]!)} H ${X(point.t)}`).reverse().join(" ");
      // the name sits at the last time with the most pages of the layer: a killed program keeps its name
      const sizes = points.map((point) => layer.pages(point));
      const at = sizes.lastIndexOf(Math.max(...sizes));
      return { layer, d: `${top} H ${end} ${back} Z`, x: at === points.length - 1 ? end : X(points[at]!.t), low: low[at]!, high: floors[at]! };
    });
    // the scales follow from the model, the axis and the width
  }, [model, layers, axis, width]);

  const longest = Math.max(...model.sleeps.map((sleep) => sleep.length), 0);
  const SY = (length: number): number => sleepBottom - (SLEEP_HEIGHT * length) / Math.max(longest, 1e-3);
  const at = hover ?? props.now;
  const reads = Number.isFinite(at) && at <= axis.end;
  const point = reads ? pointAt(model, at) : null;
  const sleep = reads ? (model.sleeps.find((each) => each.t <= at && at < each.t + each.length) ?? null) : null;
  const move = (event: PointerEvent<SVGSVGElement>): void => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    setHover(x < left || x > left + plot ? null : axis.t((x - left) / plot));
  };
  const reading =
    point === null
      ? "Move over the chart to read one time."
      : `${say(sec(at))}: ${pagesText(usageOf(point))} in the cgroup. ${layers.map((layer) => `${layer.name} ${pagesText(layer.pages(point))}`).join(", ")}.${sleep === null ? "" : ` A sleep of ${say(sec(sleep.length))}.`}`;

  return (
    <figure className="eq-chart mg-chart">
      <div ref={ref} className="rp-timeline">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={props.label} onPointerMove={move} onPointerLeave={() => setHover(null)}>
          <text className="eq-panel" x={left} y={14}>
            What the cgroup holds
          </text>
          {axis.ticks.map((t) => (
            <line key={`g${t}`} className="rp-grid" x1={X(t)} x2={X(t)} y1={TOP} y2={sleepBottom} />
          ))}
          {[0, 0.5, 1].map((share) => (
            <text key={share} className="rp-tick" x={left - 6} y={Y(share * model.peak) + 4} textAnchor="end">
              {pagesText(share * model.peak)}
            </text>
          ))}
          {paths.map(({ layer, d }) => (
            <path key={layer.name} className={`mg-layer mg-${layer.kind}`} d={d} />
          ))}
          {paths.map(({ layer, x, low, high }) =>
            // a name needs its place in the layer and right of the axis
            Y(low) - Y(high) < 14 || x < left + 60 ? null : (
              <text key={layer.name} className="mg-name" x={x - 8} y={(Y(low) + Y(high)) / 2 + 4} textAnchor="end">
                {layer.name}
              </text>
            ),
          )}
          {shown.map((limit, index) => (
            <g key={limit.name}>
              <line className={limit.className} x1={left} x2={left + plot} y1={Y(limit.pages)} y2={Y(limit.pages)} />
              {/* two limits can sit near each other: the lower one has its label under its line */}
              <text className="mg-name" x={left + 6} y={Y(limit.pages) + (index === 0 && shown.length > 1 ? 13 : -4)}>
                {`${limit.name} ${pagesText(limit.pages)}`}
              </text>
            </g>
          ))}
          <line className="rp-lane-line" x1={left} x2={left + plot} y1={memoryBottom} y2={memoryBottom} />

          {model.sleeps.length === 0 ? null : (
            <text className="eq-panel" x={left} y={sleepTop - 14}>
              The sleep of each charge
            </text>
          )}
          {longest === 0 ? null : (
            <text className="rp-tick" x={left - 6} y={sleepTop + 4} textAnchor="end">
              {say(sec(longest))}
            </text>
          )}
          {model.sleeps.map((each) => (
            <line key={each.t} className="mg-sleep" x1={X(each.t)} x2={X(each.t)} y1={sleepBottom} y2={SY(each.length)} />
          ))}
          {model.sleeps.length === 0 ? null : <line className="rp-lane-line" x1={left} x2={left + plot} y1={sleepBottom} y2={sleepBottom} />}
          {axis.ticks
            .filter((t, index) => index === 0 || X(t) - X(axis.ticks[index - 1]!) > 44)
            .map((t) => (
              <text key={`t${t}`} className="rp-tick" x={X(t)} y={height - 8} textAnchor={t === 0 ? "start" : "middle"}>
                {say(sec(t))}
              </text>
            ))}
          {reads ? <line className="rp-cursor" x1={X(at)} x2={X(at)} y1={TOP} y2={sleepBottom} /> : null}
        </svg>
      </div>
      <p className="sy-caption mg-reading">{reading}</p>
      <ul className="rp-legend" aria-label="Legend of the chart">
        <li>
          <span className="eq-key mg-key mg-program" /> the memory of a program
        </li>
        <li>
          <span className="eq-key mg-key mg-cache" /> page cache
        </li>
        <li>
          <span className="eq-key mg-key mg-other" /> other pages
        </li>
        {layers.some((layer) => layer.kind === "tmpfs") ? (
          <li>
            <span className="eq-key mg-key mg-tmpfs" /> files of a tmpfs
          </li>
        ) : null}
        {limits.map((limit) => (
          <li key={limit.name}>
            <span className={`eq-key mg-key-limit ${limit.className}`} /> {shown.includes(limit) ? limit.name : `${limit.name}: ${pagesText(limit.pages)}, above the chart`}
          </li>
        ))}
      </ul>
    </figure>
  );
}

/** the most rows of the table of the growth */
const ROWS = 12;

/** The tables of the growth: the view of the chart for a reader who does not see it. */
function GrowthTables(props: { readonly settings: MemorySettings; readonly model: MemoryModel }): ReactElement {
  const { settings, model } = props;
  const last = model.points.length - 1;
  const rows = Array.from({ length: ROWS }, (_, n) => model.points[Math.round((n * last) / (ROWS - 1))]!);
  return (
    <>
      <div className="sy-scroll">
        <table className="sy-table">
          <caption>The programs</caption>
          <thead>
            <tr>
              <th scope="col">Program</th>
              <th scope="col">Memory</th>
              <th scope="col">oom_score_adj</th>
              <th scope="col">Outcome</th>
            </tr>
          </thead>
          <tbody>
            {settings.programs.map((program, index) => (
              <tr key={program.name}>
                <td>{program.name}</td>
                <td>{sizeText(program.size)}</td>
                <td>{format(quantity(program.adj, "count"))}</td>
                <td>{model.outcomes[index]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="sy-scroll">
        <table className="sy-table">
          <caption>What the cgroup holds, at {ROWS} times of the growth</caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">In the cgroup</th>
              {settings.programs.map((program) => (
                <th key={program.name} scope="col">
                  {program.name}
                </th>
              ))}
              <th scope="col">Page cache</th>
              <th scope="col">tmpfs</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((point, n) => (
              <tr key={n}>
                <td>{say(sec(point.t))}</td>
                <td>{pagesText(usageOf(point))}</td>
                {point.rss.map((pages, index) => (
                  <td key={index}>{pagesText(pages)}</td>
                ))}
                <td>{pagesText(point.cache)}</td>
                <td>{pagesText(point.tmpfs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// the page
// ---------------------------------------------------------------------------------------------

/** The page of the memory. `copy` gives the medians of the cells, and `start` is the preset that the page opens with. */
export default function MemoryGrowth(props: { readonly copy?: QueueCopy | null; readonly start?: string }): ReactElement {
  const { copy = MEMORY_COPY, start = "defaults" } = props;
  const [settings, setSettings] = useState<MemorySettings>(() => MEMORY_PRESETS.find((each) => each.id === start)?.settings ?? MEMORY_DEFAULTS);
  const [preset, setPreset] = useState<string | null>(start);
  const [scale, setScale] = useState<Scale>("linear");
  const [table, setTable] = useState(false);
  const lenses = useMemo(() => memoryLenses(copy), [copy]);
  const lanes = useMemo(() => ORDER.flatMap((id): Array<Lane<MemoryLaneId>> => lenses[id].lanes(settings)), [lenses, settings]);
  const model = memoryModel(settings);
  // the axis holds the whole growth: a throttled growth is long after its first sleep
  const least = useMemo(() => sec(Math.max(model.end, 1e-3)), [model.end]);
  const player = usePlayer();
  const axis = useMemo(() => axisOf(lanes, null, scale, least), [lanes, scale, least]);

  const change = (next: Partial<MemorySettings>): void => {
    setSettings((now) => ({ ...now, ...next }));
    setPreset(null);
  };
  const load = (id: string): void => {
    const found = MEMORY_PRESETS.find((p) => p.id === id);
    if (found === undefined) return;
    setSettings(found.settings);
    setPreset(id);
    player.restart();
  };

  const headline = headlineOf(settings);
  const note = MEMORY_PRESETS.find((p) => p.id === preset)?.note ?? null;
  const first = lanes.find((lane) => lane.verdict === "detects")?.id ?? null;
  const now = player.progress >= 1 ? Number.POSITIVE_INFINITY : axis.t(player.progress);
  const total = settings.programs.reduce((sum, program) => sum + valueIn(program.size, "MiB"), 0);

  return (
    <div className="rp not-content">
      <section className="sy-frame rp-stage" aria-label="The memory of a process">
        <header className="sy-head">
          <div className="sy-title">
            <strong>What stops a growth, and who knows of it before?</strong>
          </div>
          <div className="sy-row" role="group" aria-label="Presets">
            {MEMORY_PRESETS.map((p) => (
              <button key={p.id} type="button" className="sy-button" aria-pressed={preset === p.id} onClick={() => load(p.id)}>
                {p.label}
              </button>
            ))}
          </div>
        </header>

        <div className="rp-headline" aria-live="polite">
          <p>{headline}</p>
          {note === null ? null : <p className="sy-muted">{note}</p>}
        </div>

        <PlayerBar player={player} scale={scale} setScale={setScale} table={table} setTable={setTable} />

        <div className="sy-body">
          <Timeline
            lanes={lanes}
            names={namesOf}
            fault={{ label: `a growth of ${sizeText(MiB(total))}`, start: sec(0), end: least }}
            scale={scale}
            progress={player.progress}
            least={least}
            label={`${headline} The timeline shows the programs, the page cache, the throttle, the pressure and the OOM killer.`}
          />
          <TimelineLegend band="the lane acts, or a monitor can read it" />
          <p className="sy-caption">{scale === "log" ? "The axis is logarithmic, thus the start of the growth and its last sleep both fit." : "The axis is linear, up to the end of the growth."}</p>
          <MemoryChart settings={settings} axis={axis} now={now} label={`The chart of the memory. ${headline}`} />
          {table ? (
            <>
              <EventsTable lanes={lanes} names={namesOf} heading="Lane" />
              <GrowthTables settings={settings} model={model} />
            </>
          ) : null}
        </div>
      </section>

      <ol className="rp-stack" aria-label="The programs, the page cache, the throttle, the pressure and the OOM killer">
        {lanes.map((lane) => (
          <li key={lane.id}>
            <LaneCard lane={lane} names={namesOf(lane.id)} lit={isLit(lane, axis, player.progress)} first={first === lane.id}>
              <LensKnobs registry={MEMORY_KNOBS} knobs={LENSES[lane.id].knobs} settings={settings} change={change} />
            </LaneCard>
          </li>
        ))}
      </ol>
    </div>
  );
}
