/**
 * The marks of a scene of the atlas, as records of `@mark1russell7/visuals/marks`. The flat view and the stacked view read
 * these records, thus the two views show the same parts, links and tokens at each time. This module is pure, and it
 * imports no three.js. The stage of the stacked view is in `./stack.ts`.
 */
import type { PartChipColors, PartChipMark } from "@mark1russell7/visuals/capacity";
import { arcPoints, tokenHops, tokenLink, tokenPlace, ARC_SHAPES, type ArcOptions, type ArcStyle, type Level, type LinkMark, type PartMark, type PointMark, type TokenMark } from "@mark1russell7/visuals/marks";
import type { ZoomNode } from "@mark1russell7/visuals/zoom";
import type { LevelId, Part, Tone } from "./part.ts";
import { layoutOf, partOf, stateOf, type Catalog, type LinkKind, type Scene, type SceneNode } from "./scene.ts";
import { nodesOf, spansOf, type Hop, type Pace, type Story, type TokenKind } from "./story.ts";

/** The level of each tone. The sign of a level has its own shape, thus a reader needs no color. */
export const LEVEL_OF: Readonly<Record<Tone, Level>> = { good: "ok", idle: "unknown", warning: "near", critical: "over" };

/** The state of a part of each tone, for the shared marks. An idle part waits for its work. */
const STATE_OF: Readonly<Record<Tone, PartMark["state"]>> = { good: "on", idle: "waits", warning: "on", critical: "on" };

/** The colors of the flat mark of a part. Each is a color token of the site, thus light and dark come from `tokens.css`. */
export const CHIP_COLORS: PartChipColors = {
  accent: "var(--color-rule-strong)",
  levels: { ok: "var(--status-good)", unknown: "var(--status-neutral)", near: "var(--status-warning)", over: "var(--status-critical)" },
};

/** The most letters that the shared drawing shows in a box of the flat view. It shows only the start of a longer name, and its `…` takes the space of two letters. */
const NAME_LETTERS = 14;

/**
 * This function gives a name that fits in the box of a flat mark. A long name keeps its start and its end: the pods of
 * one Deployment have the same start, and only their ends are different.
 */
export const shortName = (name: string): string => (name.length <= NAME_LETTERS ? name : `${name.slice(0, 7)}…${name.slice(-5)}`);

/** This function gives the record of the flat mark of a node. Its label is the short name, which fits in the box. */
export const chipOf = (catalog: Catalog, node: SceneNode): PartChipMark => {
  const { tone } = stateOf(catalog, node);
  return { record: node.id, level: LEVEL_OF[tone], label: shortName(node.label ?? partOf(catalog, node).short), state: STATE_OF[tone] };
};

/**
 * The words of a node for a reader who does not see its mark: its name and its state. They start with the text that the mark
 * shows (WCAG 2.5.3, Label in Name). When the mark shows a short name, the full name comes after it.
 */
export const nodeLabel = (catalog: Catalog, node: SceneNode): string => {
  const part = partOf(catalog, node);
  const name = node.label ?? part.short;
  const names = [shortName(name), name, ...(node.label === undefined ? [part.title] : [])];
  return `${[...new Set(names)].join(", ")}: ${stateOf(catalog, node).label}`;
};

/** The color of each kind of token, as the name of a color token of the site. The two views read it. */
export const TOKEN_COLORS: Readonly<Record<TokenKind, string>> = { packet: "--series-1", descriptor: "--series-3", interrupt: "--series-2", symbols: "--series-7", call: "--color-ink-secondary" };

/** A part with the parts inside it, for the zoom of `@mark1russell7/visuals/zoom`. */
export interface PartNode extends ZoomNode<PartNode> {
  readonly part: Part;
}

/** This function gives the parts that no part holds, each with the parts inside it, in the sequence of the catalog. */
export const zoomOf = (catalog: Catalog): readonly PartNode[] => {
  const inside = (holder: string | undefined): readonly PartNode[] => [...catalog.values()].filter((part) => part.inside === holder).map((part) => ({ record: part.id, part, children: inside(part.id) }));
  return inside(undefined);
};

/** The line style of each kind of link. It is the same in the two views. */
export const LINK_STYLES: Readonly<Record<LinkKind, ArcStyle>> = { wire: "solid", bus: "dashed", memory: "solid", call: "solid", lookup: "dotted" };

/** The rise of the arc of a link in space. */
export const ARCS: ArcOptions = { rise: 0.16, mostRise: 0.6 };

/** One unit of the space has this length in the flat layout, in CSS pixels. */
const UNIT = 100;
const PART_HEIGHT = 0.16;
const PLATE_HEIGHT = 0.03;
const SIGN_INSET = 0.11;
/** the space between two plates, and the share of their depth that it gets. No plate then hides the next one in the first view */
const PLATE_SPACE = 0.42;
const PLATE_SHARE = 0.66;

/** The direction of the camera in the first view of the stacked view, in radians. */
export const FIRST_VIEW = { polar: 1.02, azimuth: 0.2 } as const;

const UP = { x: 0, y: 1, z: 0 };
const ACROSS = { x: 1, y: 0, z: 0 };

/** The record of a link: the names of its two nodes. */
export const linkRecord = (link: { readonly from: string; readonly to: string }): string => `${link.from} ${link.to}`;

/** The marks of a scene in space. */
export interface SceneMarks {
  readonly parts: readonly PartMark[];
  /** one plate for each level, in the sequence of the levels. The record is not the id of a node: a node can have the name of a level */
  readonly plates: ReadonlyArray<PartMark & { readonly record: `level ${LevelId}` }>;
  readonly links: readonly LinkMark[];
  /** the sign of the state of each part, in the corner that it has in the flat view, and the sign of each cut link */
  readonly signs: readonly PointMark[];
}

/**
 * This function gives the marks of a scene. Each level is a plate, and the plates are one below the other. The places on a
 * plate come from the flat layout at the width `width`, thus a part has the same neighbours in the two views.
 */
export const marksOf = (scene: Scene, catalog: Catalog, width: number): SceneMarks => {
  const layout = layoutOf(scene, catalog, width);
  let floor = 0;
  let before = 0;
  const plates = layout.bands.map((band, index) => {
    const depth = band.h / UNIT;
    floor -= index === 0 ? 0 : PLATE_SPACE + ((before + depth) / 2) * PLATE_SHARE;
    before = depth;
    return { type: "part", record: `level ${band.level}`, kind: "level", level: "unknown", label: band.title, frame: { at: { x: 0, y: floor, z: 0 }, out: UP }, across: ACROSS, width: layout.width / UNIT, depth, height: PLATE_HEIGHT, state: "off", ports: [] } as const;
  });
  const parts = scene.nodes.map((node): PartMark => {
    const box = layout.boxes.get(node.id)!;
    const at = layout.bands.findIndex((band) => band.level === partOf(catalog, node).level);
    const band = layout.bands[at]!;
    const { tone } = stateOf(catalog, node);
    return {
      type: "part",
      record: node.id,
      kind: partOf(catalog, node).shape,
      level: LEVEL_OF[tone],
      label: nodeLabel(catalog, node),
      frame: { at: { x: (box.x + box.w / 2 - layout.width / 2) / UNIT, y: plates[at]!.frame.at.y + PLATE_HEIGHT, z: (box.y + box.h / 2 - band.y - band.h / 2) / UNIT }, out: UP },
      across: ACROSS,
      width: box.w / UNIT,
      depth: box.h / UNIT,
      height: PART_HEIGHT,
      state: STATE_OF[tone],
      ports: [],
    };
  });
  // a link joins the middles of the top faces, thus the hops of a token join too
  const tops = new Map(parts.map(({ record, frame }) => [record, { record, at: { ...frame.at, y: frame.at.y + PART_HEIGHT } }]));
  const links = scene.links.map((link): LinkMark => {
    const [from, to] = [tops.get(link.from)!, tops.get(link.to)!];
    return { type: "link", record: linkRecord(link), kind: link.kind, level: link.cut === true ? "over" : "unknown", label: `${link.from} to ${link.to}${link.cut === true ? ": cut" : ""}`, from, to };
  });
  const signs = [
    ...parts.map(({ record, kind, level, label, width: wide, depth }): PointMark => {
      const { x, y, z } = tops.get(record)!.at;
      return { type: "point", record, kind, level, label, frame: { at: { x: x + wide / 2 - SIGN_INSET, y, z: z - depth / 2 + SIGN_INSET }, out: UP } };
    }),
    ...links.filter(({ level }) => level === "over").map(({ record, kind, level, label, from, to }): PointMark => {
      const way = arcPoints(from.at, to.at, ARCS, ARC_SHAPES[LINK_STYLES[kind as LinkKind]].lift);
      return { type: "point", record, kind: "cut", level, label, frame: { at: way[Math.floor(way.length / 2)]!, out: UP } };
    }),
  ];
  return { parts, plates, links, signs };
};

/** A hop of a story with its token. The unit of the times of the token is the progress of the player, from 0 to 1. */
export interface StoryToken {
  readonly hop: Hop;
  readonly mark: TokenMark;
}

/** This function gives one token for each hop of a story. A hop with nodes between its ends goes along each link, with an equal part of its time. */
export const tokensOf = (marks: Pick<SceneMarks, "parts" | "links">, story: Story, pace: Pace): StoryToken[] => {
  const links = new Map(marks.links.map((link) => [link.record, link]));
  const spans = spansOf(story, pace);
  return story.hops.map((hop, index) => {
    const way = nodesOf(hop);
    const steps = way.slice(1).map((to, step) => {
      const from = way[step]!;
      // the styles of the links are the styles of the arcs of the stage, thus a token stays on its arc
      const on = (link: LinkMark | undefined, back: boolean) => (link === undefined ? undefined : tokenLink(link, { back, arc: LINK_STYLES[link.kind as LinkKind], arcs: ARCS }));
      const found = on(links.get(linkRecord({ from, to })), false) ?? on(links.get(linkRecord({ from: to, to: from })), true);
      if (found !== undefined) return found;
      // work in one part has no link: the token stays on the part
      const part = marks.parts.find(({ record }) => record === from);
      if (part === undefined || from !== to) throw new RangeError(`no link joins ${from} and ${to}`);
      const at = { ...part.frame.at, y: part.frame.at.y + part.height };
      return { link: from, points: [at, at] };
    });
    const [start, end] = spans[index]!;
    const time = (step: number): number => (step === steps.length ? end : start + ((end - start) * step) / steps.length);
    return { hop, mark: { type: "token", record: `hop ${index + 1}`, kind: hop.token, level: "ok", label: hop.label.replace(/\.$/, ""), hops: tokenHops(steps, { times: steps.map((_, step) => ({ leave: time(step), arrive: time(step + 1) })) }) } };
  });
};

/** This function gives the tokens that move at a progress of the player. At the end, no token moves. */
export const movingAt = (tokens: readonly StoryToken[], progress: number): StoryToken[] => tokens.filter(({ mark }) => tokenPlace(mark, progress) !== undefined);

/** This function gives the nodes that a token was at. The nodes of a hop come one after the other. */
export const litAt = (tokens: readonly StoryToken[], progress: number): ReadonlySet<string> =>
  new Set(tokens.flatMap(({ hop, mark }) => nodesOf(hop).filter((_, place) => progress >= (place === 0 ? mark.hops[0]!.leave : mark.hops[place - 1]!.arrive))));
