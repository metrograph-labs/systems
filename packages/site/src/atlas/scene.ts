/**
 * A scene of the atlas is a composition of parts: its nodes, and the links between them. A sample, a cell, an idea and a
 * real host all have this one form. This module is pure. It gives the places of the marks in the flat view. The marks of
 * the two views are in `./marks.ts`.
 */
import { LEVELS, levelRank, type LevelId, type Part, type PartFact, type PartState } from "./part.ts";

/** The kind of a link: a medium, a bus, a move in memory, a call of the kernel, or a lookup in a table. */
export type LinkKind = "wire" | "bus" | "memory" | "call" | "lookup";

/** A node is one part in a scene. */
export interface SceneNode {
  readonly id: string;
  /** the id of the part record */
  readonly part: string;
  /** the name on the mark, or the short name of the part */
  readonly label?: string;
  /** the id of a state of the part. The default is the first state */
  readonly state?: string;
  /** the values of this one part, for example the count of its queues */
  readonly facts?: readonly PartFact[];
  /** the end of a scene with two hosts: `a` is on the left, and `b` is on the right */
  readonly side?: "a" | "b";
  /** the line of the mark in its level, from 0 at the top. Without it, the mark is on the first line that has room */
  readonly row?: number;
}

/** A link joins two nodes. A fault can cut it. */
export interface SceneLink {
  readonly from: string;
  readonly to: string;
  readonly kind: LinkKind;
  readonly cut?: boolean;
}

/** A sketch is an idea with no law. The page marks it. */
export type SceneKind = "sample" | "sketch" | "cell" | "host";

export interface Scene {
  readonly id: string;
  readonly title: string;
  readonly kind: SceneKind;
  readonly nodes: readonly SceneNode[];
  readonly links: readonly SceneLink[];
}

/** A catalog gives a part by its id. */
export type Catalog = ReadonlyMap<string, Part>;

/** This function gives the part of a node. It throws a `RangeError` for a part that the catalog does not have. */
export const partOf = (catalog: Catalog, node: Pick<SceneNode, "id" | "part">): Part => {
  const part = catalog.get(node.part);
  if (part === undefined) throw new RangeError(`the node ${node.id} names the part ${node.part}, and the catalog does not have it`);
  return part;
};

/** This function gives the state of a node: the state that it names, or the first state of its part. */
export const stateOf = (catalog: Catalog, node: SceneNode): PartState => {
  const part = partOf(catalog, node);
  const state = node.state === undefined ? part.states[0] : part.states.find((each) => each.id === node.state);
  if (state === undefined) throw new RangeError(`the part ${part.id} has no state ${node.state ?? ""}`);
  return state;
};

/** This function gives the problems of a scene, as text. A problem is an unknown part or state, a double id, or a link with no end. */
export const sceneProblems = (scene: Scene, catalog: Catalog): string[] => {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const node of scene.nodes) {
    if (ids.has(node.id)) problems.push(`${scene.id}: two nodes have the id ${node.id}`);
    ids.add(node.id);
    const part = catalog.get(node.part);
    if (part === undefined) problems.push(`${scene.id}: no part has the id ${node.part}`);
    else if (node.state !== undefined && !part.states.some((state) => state.id === node.state)) problems.push(`${scene.id}: the part ${node.part} has no state ${node.state}`);
  }
  for (const link of scene.links) for (const end of [link.from, link.to]) if (!ids.has(end)) problems.push(`${scene.id}: a link names the node ${end}, and the scene does not have it`);
  return problems;
};

/** This function gives the scene with a fault: the nodes in their new states, and the links that the fault cuts. */
export const withFault = (scene: Scene, fault: { readonly states?: Readonly<Record<string, string>>; readonly cuts?: ReadonlyArray<readonly [string, string]> }): Scene => ({
  ...scene,
  nodes: scene.nodes.map((node) => (fault.states?.[node.id] === undefined ? node : { ...node, state: fault.states[node.id]! })),
  links: scene.links.map((link) => (fault.cuts?.some(([from, to]) => (link.from === from && link.to === to) || (link.from === to && link.to === from)) === true ? { ...link, cut: true } : link)),
});

// ---------------------------------------------------------------------------------------------
// the places
// ---------------------------------------------------------------------------------------------

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** A band is the row of one level. */
export interface LevelBand {
  readonly level: LevelId;
  readonly title: string;
  readonly y: number;
  readonly h: number;
}

/** The places of the marks of a scene, for one width. */
export interface Layout {
  readonly width: number;
  readonly height: number;
  readonly bands: readonly LevelBand[];
  readonly boxes: ReadonlyMap<string, Box>;
}

const GAP = 12;
/** each short name of the catalog fits in this width. `shortName` of `./marks.ts` makes a longer name of a record fit */
const MARK_WIDTH = 124;
const MARK_HEIGHT = 48;
const BAND_HEAD = 22;
/** the space between two lines of marks, where the links go */
const LINE_GAP = 20;

/**
 * This function gives the places of the marks of a scene. Each level is a row, in the sequence of `LEVELS`, and a level
 * with no node gets no row. The marks of a level go to a second line when the width is too small for one line. With two
 * hosts, the marks of each host stay in their half, and a mark with no side is below them. A node with a `row` starts a
 * new line for its row.
 */
export const layoutOf = (scene: Scene, catalog: Catalog, width: number): Layout => {
  const mark = Math.min(MARK_WIDTH, width);
  const twoSides = scene.nodes.some((node) => node.side !== undefined);
  const levels = [...new Set(scene.nodes.map((node) => partOf(catalog, node).level))].sort((a, b) => levelRank(a) - levelRank(b));
  const boxes = new Map<string, Box>();
  const bands: LevelBand[] = [];
  /** This function puts nodes in lines between two edges, from the height `top`. It gives the count of the lines. */
  const lines = (nodes: readonly SceneNode[], left: number, right: number, top: number): number => {
    const across = Math.max(1, Math.floor((right - left + GAP) / (mark + GAP)));
    nodes.forEach((node, index) => {
      const line = Math.floor(index / across);
      const inLine = Math.min(across, nodes.length - line * across);
      const slot = (right - left) / inLine;
      boxes.set(node.id, { x: left + slot * ((index % across) + 0.5) - mark / 2, y: top + line * (MARK_HEIGHT + LINE_GAP), w: mark, h: MARK_HEIGHT });
    });
    return Math.ceil(nodes.length / across);
  };
  let y = 0;
  for (const level of levels) {
    const nodes = scene.nodes.filter((node) => partOf(catalog, node).level === level);
    const top = y + BAND_HEAD;
    let count = 0;
    for (const row of [...new Set(nodes.map((node) => node.row ?? 0))].sort((a, b) => a - b)) {
      const inRow = nodes.filter((node) => (node.row ?? 0) === row);
      const start = top + count * (MARK_HEIGHT + LINE_GAP);
      if (twoSides) {
        const halves = Math.max(lines(inRow.filter((node) => node.side === "a"), 0, width / 2, start), lines(inRow.filter((node) => node.side === "b"), width / 2, width, start));
        count += halves + lines(inRow.filter((node) => node.side === undefined), 0, width, start + halves * (MARK_HEIGHT + LINE_GAP));
      } else count += lines(inRow, 0, width, start);
    }
    const h = BAND_HEAD + count * (MARK_HEIGHT + LINE_GAP);
    bands.push({ level, title: LEVELS[levelRank(level)]!.title, y, h });
    y += h;
  }
  return { width, height: y, bands, boxes };
};

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** A curve of four points: the start, two handles and the end. */
export type Curve = readonly [Point, Point, Point, Point];

/** This function gives the curve of a link between two marks. Two marks of one line join at their sides, and other marks join at their edges. */
export const curveOf = (from: Box, to: Box): Curve => {
  const middle = (box: Box): Point => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
  const [a, b] = [middle(from), middle(to)];
  if (Math.abs(a.y - b.y) < 1) {
    const right = b.x >= a.x;
    const start = { x: right ? from.x + from.w : from.x, y: a.y };
    const end = { x: right ? to.x : to.x + to.w, y: b.y };
    // a link that passes a mark of the line goes over it
    const bend = Math.abs(end.x - start.x) > from.w * 0.6 ? from.h * 0.95 : 0;
    return [start, { x: start.x + (end.x - start.x) * 0.25, y: a.y - bend }, { x: start.x + (end.x - start.x) * 0.75, y: b.y - bend }, end];
  }
  const down = b.y > a.y;
  const start = { x: a.x, y: down ? from.y + from.h : from.y };
  const end = { x: b.x, y: down ? to.y : to.y + to.h };
  const reach = (end.y - start.y) / 2;
  return [start, { x: start.x, y: start.y + reach }, { x: end.x, y: end.y - reach }, end];
};
