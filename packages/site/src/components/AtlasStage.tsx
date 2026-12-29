/**
 * The stage of each page of the atlas. It shows a scene (`../atlas/scene.ts`) in a flat view or in a stacked view, and it
 * moves the tokens of a story on the links. The two views read the same marks (`../atlas/marks.ts`). The stacked view is a
 * 3D stage, and its code comes only when the reader opens it (`./AtlasStack.tsx`). A chart under the scene has one bar for
 * each hop. A card shows the record of the part that the reader selects, and the parts inside it.
 *
 * The player is the player of the lenses (`./Lens.tsx`), thus the site has one timeline.
 */
import { useMemo, useState, type ReactElement, type ReactNode } from "react";
import { cubicAt } from "@mark1russell7/layout-contract";
import { valueIn } from "@mark1russell7/quantity";
import { drawTokens } from "@mark1russell7/visuals/capacity";
import { levelShape, shapeRing, type Level } from "@mark1russell7/visuals/marks";
import { zoomPath } from "@mark1russell7/visuals/zoom";
import { CATALOG } from "../atlas/catalog.ts";
import { LEVEL_OF, LINK_STYLES, TOKEN_COLORS, litAt, marksOf, movingAt, nodeLabel, tokensOf, zoomOf, type StoryToken } from "../atlas/marks.ts";
import type { Shape } from "../atlas/part.ts";
import { curveOf, layoutOf, partOf, stateOf, type Box, type Curve, type Layout, type Scene, type SceneNode } from "../atlas/scene.ts";
import { endOf, nodesOf, spansOf, totalsOf, type Pace, type Story } from "../atlas/story.ts";
import { say } from "../model/lens.ts";
import AtlasStack from "./AtlasStack.tsx";
import AtlasTable from "./AtlasTable.tsx";
import { usePlayer, type Player } from "./Lens.tsx";
import { useWidth } from "./Strip.tsx";
import Term from "./Term.tsx";

/** The glyph of each shape, in a square of 20 by 20. */
const GLYPHS: Readonly<Record<Shape, string>> = {
  program: "M2 4h16v12H2z M5 8l3 2-3 2 M10 13h5",
  core: "M5 5h10v10H5z M8 2v3 M12 2v3 M8 15v3 M12 15v3 M2 8h3 M2 12h3 M15 8h3 M15 12h3",
  memory: "M2 6h16v8H2z M6 6v8 M10 6v8 M14 6v8",
  bus: "M2 7h16 M2 13h16 M6 4v12 M14 4v12",
  ring: "M10 2a8 8 0 1 0 0.01 0z M10 6a4 4 0 1 0 0.01 0z M10 2v4 M10 14v4 M2 10h4 M14 10h4",
  queue: "M2 5h16v10H2z M7 5v10 M11 5v10 M15 5v10",
  hook: "M10 2v9a4 4 0 1 1-6 0 M7 2h6",
  table: "M2 4h16v12H2z M2 8h16 M2 12h16 M8 4v12",
  socket: "M10 2a8 8 0 1 0 0.01 0z M7 8v3 M13 8v3",
  device: "M2 5h16v8H2z M5 13v3 M9 13v3 M13 13v3",
  chip: "M4 4h12v12H4z M7 7h6v6H7z",
  port: "M3 4h14v12H3z M7 16v-5h6v5",
  cable: "M1 10c4-8 6 8 9 0s5-8 9 0",
  switch: "M2 6h16v8H2z M5 9h7l-2-2 M15 11H8l2 2",
};

const curveText = ([a, b, c, d]: Curve): string => `M${a.x.toFixed(1)} ${a.y.toFixed(1)}C${b.x.toFixed(1)} ${b.y.toFixed(1)} ${c.x.toFixed(1)} ${c.y.toFixed(1)} ${d.x.toFixed(1)} ${d.y.toFixed(1)}`;

/** The outline of the sign of a level around a point. The shape and its size come from the shared marks. */
const signText = (level: Level, x: number, y: number, radius: number): string => `M${shapeRing(levelShape(level), radius).map(([right, up]) => `${(x + right).toFixed(1)} ${(y - up).toFixed(1)}`).join("L")}Z`;

/** A mark is the visual of one node: the glyph of its shape, its name and the sign of its state. */
function PartMark(props: { readonly node: SceneNode; readonly box: Box; readonly selected: boolean; readonly lit: boolean; readonly select: (id: string) => void }): ReactElement {
  const { node, box } = props;
  const part = partOf(CATALOG, node);
  const { tone } = stateOf(CATALOG, node);
  const label = nodeLabel(CATALOG, node);
  const choose = (): void => props.select(node.id);
  return (
    <g
      className="at-mark"
      data-tone={tone}
      data-lit={props.lit ? "true" : undefined}
      data-selected={props.selected ? "true" : undefined}
      role="button"
      tabIndex={0}
      aria-pressed={props.selected}
      aria-label={label}
      onClick={choose}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        choose();
      }}
    >
      <title>{label}</title>
      <rect className="at-face" x={box.x} y={box.y} width={box.w} height={box.h} rx={4} />
      <path className="at-glyph" d={GLYPHS[part.shape]} transform={`translate(${box.x + 8} ${box.y + 6})`} />
      <path className="at-tone" d={signText(LEVEL_OF[tone], box.x + box.w - 10, box.y + 11, 4)} />
      <text className="at-name" x={box.x + 8} y={box.y + box.h - 8}>
        {node.label ?? part.short}
      </text>
    </g>
  );
}

/** The words of the title of each kind of token. */
const TOKEN_NAMES: Readonly<Record<string, string>> = { packet: "A packet", descriptor: "A descriptor", interrupt: "An interrupt", symbols: "A run of symbols", call: "A call" };

/** The drawing of a scene at one width, with the tokens of its story at a progress of the player. */
export function SceneDrawing(props: {
  readonly scene: Scene;
  readonly tokens: readonly StoryToken[];
  readonly progress: number;
  readonly width: number;
  readonly selected: string | null;
  readonly select: (id: string) => void;
  readonly label: string;
}): ReactElement {
  const { scene, tokens, progress, width } = props;
  const layout: Layout = useMemo(() => layoutOf(scene, CATALOG, width), [scene, width]);
  const curve = (from: string, to: string): Curve => curveOf(layout.boxes.get(from)!, layout.boxes.get(to)!);
  // a mark lights when a token was at it
  const lit = litAt(tokens, progress);
  const moving = movingAt(tokens, progress).map(({ hop, mark }) => {
    const way = nodesOf(hop);
    const color = `var(${TOKEN_COLORS[hop.token]})`;
    return drawTokens([mark], progress, {
      // the color tells the kind of the token, and the title says it
      colors: { levels: { unknown: color, ok: color, near: color, over: color } },
      radius: 7,
      words: { levels: { unknown: "", ok: TOKEN_NAMES[hop.token]!, near: "", over: "" }, moves: (_, part) => `${Math.round(part * 100)}%` },
      to: (_, { hop: step, part }) => {
        const [from, to] = [way[step]!, way[step + 1]!];
        const box = layout.boxes.get(from)!;
        return from === to ? { x: box.x + box.w / 2, y: box.y + box.h / 2 } : cubicAt(...curve(from, to), part);
      },
    });
  });
  return (
    <svg className="at-scene" width={width} height={layout.height} viewBox={`0 0 ${width} ${layout.height}`} role="group" aria-label={props.label}>
      {layout.bands.map((band, index) => (
        <g key={band.level}>
          <rect className="at-band" data-odd={index % 2 === 1 ? "true" : undefined} x={0} y={band.y} width={width} height={band.h} />
          <text className="at-level" x={8} y={band.y + 14}>
            {band.title}
          </text>
        </g>
      ))}
      {scene.links.map((link) => (
        <path key={`${link.from} ${link.to}`} className="at-link" data-kind={link.kind} data-style={LINK_STYLES[link.kind]} data-cut={link.cut === true ? "true" : undefined} d={curveText(curve(link.from, link.to))} />
      ))}
      {scene.nodes.map((node) => (
        <PartMark key={node.id} node={node} box={layout.boxes.get(node.id)!} selected={props.selected === node.id} lit={lit.has(node.id)} select={props.select} />
      ))}
      {scene.links.map((link) => {
        if (link.cut !== true) return null;
        const { x, y } = cubicAt(...curve(link.from, link.to), 0.5);
        return <path key={`cut ${link.from} ${link.to}`} className="at-cut" d={`M${x - 6} ${y - 6}l12 12M${x + 6} ${y - 6}l-12 12`} />;
      })}
      {/* the shared drawing gives text of an SVG: it escapes each label, and it accepts only a safe color */}
      <g className="at-tokens" dangerouslySetInnerHTML={{ __html: moving.join("") }} />
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
// the hops
// ---------------------------------------------------------------------------------------------

const ROW = 22;
/** the width of one character of a text at 11.5 px */
const CHARACTER = 6.1;

/** The chart of the hops: one row for each hop, on the time of the story or with equal steps. */
export function HopChart(props: { readonly story: Story; readonly pace: Pace; readonly progress: number; readonly width: number }): ReactElement {
  const { story, width } = props;
  const spans = spansOf(story, props.pace);
  const timed = endOf(story) > 0;
  const height = ROW * story.hops.length + 4;
  return (
    <svg className="at-hops" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`The ${story.hops.length} steps of the story, in their sequence`}>
      {story.hops.map((hop, index) => {
        const [start, end] = spans[index]!;
        const left = start * width;
        const long = Math.max((end - start) * width, 2);
        const right = left > width * 0.5;
        const room = right ? left - 6 : width - left - long - 6;
        // a text that has no room gives way to its short form: the time and the verdict, or the number of the step
        const time = timed ? say(quantityOf(hop.end, hop.start)) : `${index + 1}`;
        const full = [time, hop.label, ...(hop.verdict === undefined ? [] : [hop.verdict])].join(" · ");
        const text = full.length * CHARACTER <= room ? full : [time, ...(hop.verdict === undefined ? [] : [hop.verdict])].join(" · ");
        return (
          <g key={index} className="at-hop" data-seen={props.progress >= start ? "true" : undefined} data-copy={(hop.copies ?? 0) > 0 ? "true" : undefined} data-cross={hop.cross === true ? "true" : undefined}>
            <rect className="at-hop-bar" data-token={hop.token} x={left} y={index * ROW + 3} width={long} height={ROW - 8} rx={2} />
            <text x={right ? left - 6 : left + long + 6} y={index * ROW + 14} textAnchor={right ? "end" : "start"}>
              {text}
            </text>
          </g>
        );
      })}
      <line className="at-cursor" x1={props.progress * width} x2={props.progress * width} y1={0} y2={height} />
    </svg>
  );
}

const quantityOf = (end: Story["hops"][number]["end"], start: Story["hops"][number]["start"]): Story["hops"][number]["end"] => ({ value: valueIn(end, "ns") - valueIn(start, "ns"), unit: "ns" });

/** The table of the hops: the same story, for a reader who does not see the drawing. */
export function HopTable(props: { readonly story: Story; readonly scene: Scene }): ReactElement {
  const names = new Map(props.scene.nodes.map((node) => [node.id, node.label ?? partOf(CATALOG, node).short]));
  const timed = endOf(props.story) > 0;
  return (
    <AtlasTable label="Each step of the story">
      <table className="sy-table">
        <caption>Each step of the story</caption>
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">From</th>
            <th scope="col">To</th>
            <th scope="col">What occurs</th>
            {timed ? (
              <>
                <th scope="col">Starts</th>
                <th scope="col">Takes</th>
              </>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {props.story.hops.map((hop, index) => (
            <tr key={index}>
              <td>{index + 1}</td>
              <td>{names.get(hop.from)}</td>
              <td>{names.get(hop.to)}</td>
              <td>
                {hop.label}
                {hop.verdict === undefined ? "" : ` Verdict: ${hop.verdict}.`}
              </td>
              {timed ? (
                <>
                  <td className="num">{say(hop.start)}</td>
                  <td className="num">{say(quantityOf(hop.end, hop.start))}</td>
                </>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </AtlasTable>
  );
}

// ---------------------------------------------------------------------------------------------
// the card of a part
// ---------------------------------------------------------------------------------------------

/** the parts of the catalog, each with the parts inside it */
const ZOOM = zoomOf(CATALOG);

/** The card of one part: its record, its state in the scene, and the parts inside it. A reader opens a part inside, and goes back on the trail. */
export function PartCard(props: { readonly id: string; readonly node: SceneNode | null; readonly open: (id: string) => void }): ReactElement {
  const trail = zoomPath(ZOOM, props.id).map((holder) => holder.part);
  const part = trail.at(-1);
  if (part === undefined) throw new RangeError(`the catalog has no part ${props.id}`);
  const node = props.node?.part === part.id ? props.node : null;
  const inside = zoomPath(ZOOM, props.id).at(-1)!.children;
  const facts = [...(node?.facts ?? []), ...part.facts];
  return (
    <section className="rp-card at-card" aria-label={part.title}>
      <header className="rp-card-head">
        <h3>{node?.label === undefined ? part.title : `${part.title}: ${node.label}`}</h3>
        {node === null ? null : (
          <span className="rp-chip at-chip" data-tone={stateOf(CATALOG, node).tone}>
            {stateOf(CATALOG, node).label}
          </span>
        )}
      </header>
      {trail.length < 2 ? null : (
        <nav className="at-trail" aria-label="The parts that hold this part">
          {trail.slice(0, -1).map((holder) => (
            <button key={holder.id} type="button" className="sy-button" onClick={() => props.open(holder.id)}>
              {holder.short}
            </button>
          ))}
          <span aria-current="true">{part.short}</span>
        </nav>
      )}
      <p className="rp-summary">{part.what}</p>
      {facts.length === 0 ? null : (
        <dl className="rp-facts">
          {facts.map((fact) => (
            <div key={`${fact.label} ${fact.value}`}>
              <dt>{fact.label}</dt>
              <dd>
                {fact.value}
                <span className="at-source">{fact.source.href === undefined ? fact.source.text : <a href={fact.source.href}>{fact.source.text}</a>}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
      <p className="sy-muted">
        Between {part.ports.join(", ")}. States: {part.states.map((state) => state.label).join(", ")}.
      </p>
      {part.terms === undefined ? null : (
        <p className="at-terms">
          {part.terms.map((term) => (
            <Term key={term} name={term} />
          ))}
        </p>
      )}
      {inside.length === 0 ? null : (
        <div className="at-inside" role="group" aria-label={`The parts inside: ${part.title}`}>
          <span>Inside:</span>
          {inside.map((each) => (
            <button key={each.record} type="button" className="sy-button" onClick={() => props.open(each.record)}>
              {each.part.short}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// the stage
// ---------------------------------------------------------------------------------------------

function StageBar(props: { readonly player: Player; readonly story: Story; readonly pace: Pace; readonly setPace: (pace: Pace) => void; readonly table: boolean; readonly setTable: (table: boolean) => void; readonly stacked: boolean; readonly setStacked: (stacked: boolean) => void }): ReactElement {
  const { player, pace, setPace } = props;
  return (
    <div className="rp-player">
      <button type="button" className="sy-button" onClick={player.playing ? player.pause : player.progress >= 1 ? player.restart : player.play}>
        {player.playing ? "Pause" : player.progress >= 1 ? "Play again" : "Play"}
      </button>
      <input type="range" aria-label="The place in the story" min={0} max={1000} step={1} value={Math.round(player.progress * 1000)} onChange={(event) => player.seek(Number(event.target.value) / 1000)} />
      <span className="sy-switch" role="group" aria-label="The view">
        <button type="button" aria-pressed={!props.stacked} onClick={() => props.setStacked(false)}>
          Flat
        </button>
        <button type="button" aria-pressed={props.stacked} onClick={() => props.setStacked(true)}>
          Stacked
        </button>
      </span>
      {endOf(props.story) === 0 ? null : (
        <span className="sy-switch" role="group" aria-label="The pace">
          <button type="button" aria-pressed={pace === "steps"} onClick={() => setPace("steps")}>
            Equal steps
          </button>
          <button type="button" aria-pressed={pace === "time"} onClick={() => setPace("time")}>
            True time
          </button>
        </span>
      )}
      <span className="sy-switch">
        <button type="button" aria-pressed={props.table} onClick={() => props.setTable(!props.table)}>
          Table
        </button>
      </span>
    </div>
  );
}

/** a stage with a smaller width than this one has the narrow plates */
const NARROW = 560;

/** The stage of one scene and its story. `controls` are the presets and the knobs of the page. */
export default function AtlasStage(props: { readonly question: string; readonly scene: Scene; readonly story: Story; readonly presets?: ReactNode; readonly controls?: ReactNode; readonly first?: string }): ReactElement {
  const { scene, story } = props;
  const [ref, width] = useWidth();
  const [stacked, setStacked] = useState(false);
  const [pace, setPace] = useState<Pace>("steps");
  const [table, setTable] = useState(false);
  const [selected, setSelected] = useState<string | null>(props.first ?? scene.nodes[0]?.id ?? null);
  const [opened, setOpened] = useState<string | null>(null);
  const player = usePlayer();
  const node = scene.nodes.find((each) => each.id === selected) ?? scene.nodes[0] ?? null;
  const shown = opened ?? node?.part ?? null;
  const totals = totalsOf(story);
  const select = (id: string): void => {
    setSelected(id);
    setOpened(null);
  };
  const marks = useMemo(() => marksOf(scene, CATALOG, width < NARROW ? 360 : 720), [scene, width < NARROW]);
  const tokens = useMemo(() => tokensOf(marks, story, pace), [marks, story, pace]);
  const now = movingAt(tokens, player.progress).at(-1)?.hop ?? null;
  const label = `${scene.title}. ${story.headline}`;
  const flat = <SceneDrawing scene={scene} tokens={tokens} progress={player.progress} width={width} selected={node?.id ?? null} select={select} label={label} />;
  return (
    <div className="rp at not-content">
      <section className="sy-frame rp-stage" aria-label={scene.title}>
        <header className="sy-head">
          <div className="sy-title">
            <strong>{props.question}</strong>
            {scene.kind === "sketch" ? <span className="rp-chip at-chip">Sketch, with no law</span> : null}
          </div>
          {props.presets === undefined ? null : (
            <div className="sy-row" role="group" aria-label="Presets">
              {props.presets}
            </div>
          )}
        </header>
        <div className="rp-headline">
          <p aria-live="polite">{story.headline}</p>
          <p className="sy-muted">
            {now === null
              ? [`Steps: ${story.hops.length}.`, ...(endOf(story) === 0 ? [] : [`Time: ${say(totals.time)}.`]), ...(totals.copies === 0 ? [] : [`Copies of the data: ${totals.copies}.`]), ...(totals.crosses === 0 ? [] : [`Crosses between two NUMA nodes: ${totals.crosses}.`])].join(" ")
              : `${now.label}${now.verdict === undefined ? "" : ` ${now.verdict}.`}`}
          </p>
        </div>
        <StageBar player={player} story={story} pace={pace} setPace={setPace} table={table} setTable={setTable} stacked={stacked} setStacked={setStacked} />
        <div className="sy-body" ref={ref}>
          {stacked ? <AtlasStack scene={scene} marks={marks} tokens={tokens} progress={player.progress} selected={node?.id ?? null} select={select} label={label} flat={flat} /> : flat}
          {story.hops.length === 0 ? null : <HopChart story={story} pace={pace} progress={player.progress} width={width} />}
          {table ? <HopTable story={story} scene={scene} /> : null}
        </div>
        {props.controls === undefined ? null : <div className="rp-controls">{props.controls}</div>}
      </section>
      {shown === null ? null : <PartCard id={shown} node={node} open={setOpened} />}
    </div>
  );
}
