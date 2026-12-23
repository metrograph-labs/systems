/**
 * A story of the atlas is the motion of tokens on the links of a scene. A token is a packet, a descriptor, an interrupt
 * or a run of symbols. A hop is one move of a token from one node to the next one, with its times. The times come from
 * the laws of `@mark1russell7/automata`, and they are quantities, as on each lens (`../model/lens.ts`). The player of the
 * lenses moves the stories too, thus the site has one timeline.
 */
import { quantity, valueIn, type Quantity } from "@mark1russell7/quantity";
import type { Scene } from "./scene.ts";

export type TokenKind = "packet" | "descriptor" | "interrupt" | "symbols" | "call";

/** A hop is one step of a story. A hop with the same `from` and `to` is work in one part. */
export interface Hop {
  readonly token: TokenKind;
  readonly from: string;
  readonly to: string;
  /** the nodes between the two, when the move has one time and more than one link */
  readonly via?: readonly string[];
  readonly start: Quantity;
  readonly end: Quantity;
  /** one short sentence: what occurs */
  readonly label: string;
  /** the verdict of a rule or a table, for example "accept" or "drop" */
  readonly verdict?: string;
  /** the bytes that this hop copies */
  readonly copies?: number;
  /** a hop between two NUMA nodes */
  readonly cross?: boolean;
}

export interface Story {
  readonly headline: string;
  readonly hops: readonly Hop[];
}

const ns = (value: number): Quantity => quantity(value, "ns");
const nanos = (time: Quantity): number => valueIn(time, "ns");

/** A step of a story before it has times: the hop, and how long it takes in nanoseconds. */
export type Step = Omit<Hop, "start" | "end"> & { readonly takes: number };

/** This function puts steps one after the other, from a start in nanoseconds. */
export const inSequence = (steps: readonly Step[], from = 0): Hop[] => {
  let at = from;
  return steps.map(({ takes, ...hop }) => {
    const start = at;
    at += takes;
    return { ...hop, start: ns(start), end: ns(at) };
  });
};

/** This function gives the nodes of a hop in their sequence. Work in one part has one node two times. */
export const nodesOf = (hop: Pick<Hop, "from" | "to" | "via">): string[] => [hop.from, ...(hop.via ?? []), hop.to];

/** This function gives the problems of a story, as text. A problem is an unknown node, a move with no link, or a hop that goes back in time. */
export const storyProblems = (story: Story, scene: Scene): string[] => {
  const nodes = new Set(scene.nodes.map((node) => node.id));
  const links = new Set(scene.links.flatMap((link) => [`${link.from} ${link.to}`, `${link.to} ${link.from}`]));
  return story.hops.flatMap((hop, index) => {
    const at = `${scene.id}, hop ${index + 1}`;
    const way = nodesOf(hop);
    const unknown = way.find((node) => !nodes.has(node));
    if (unknown !== undefined) return [`${at}: the scene does not have ${unknown}`];
    const gap = way.slice(1).findIndex((node, step) => way[step] !== node && !links.has(`${way[step]} ${node}`));
    if (gap >= 0) return [`${at}: no link joins ${way[gap]} and ${way[gap + 1]}`];
    return nanos(hop.end) < nanos(hop.start) ? [`${at}: the end is before the start`] : [];
  });
};

/**
 * The pace of the player. With `steps`, each hop takes the same part of the player, thus a reader sees a hop of 10 ns and
 * a hop of 10 ms. With `time`, the player follows the time of the story.
 */
export type Pace = "steps" | "time";

/** This function gives the end of a story, in nanoseconds. */
export const endOf = (story: Story): number => Math.max(0, ...story.hops.map((hop) => nanos(hop.end)));

/** This function gives the part of the player that each hop takes, from 0 to 1, in the sequence of the hops. */
export const spansOf = (story: Story, pace: Pace): ReadonlyArray<readonly [number, number]> => {
  const end = endOf(story);
  if (pace === "time" && end > 0) return story.hops.map((hop) => [nanos(hop.start) / end, nanos(hop.end) / end]);
  const sequence = story.hops.map((hop, index) => ({ index, start: nanos(hop.start) })).sort((a, b) => a.start - b.start || a.index - b.index);
  const place = new Map(sequence.map(({ index }, at) => [index, at]));
  return story.hops.map((_, index) => [place.get(index)! / story.hops.length, (place.get(index)! + 1) / story.hops.length]);
};

/** A token on its hop: the hop, and the share of the hop that is done. */
export interface TokenAt {
  readonly hop: Hop;
  readonly index: number;
  readonly share: number;
}

/** This function gives the tokens that move at a progress of the player. At the end, no token moves. */
export const tokensAt = (story: Story, pace: Pace, progress: number): TokenAt[] => {
  if (progress >= 1) return [];
  return spansOf(story, pace).flatMap(([start, end], index) => (progress >= start && progress < end ? [{ hop: story.hops[index]!, index, share: (progress - start) / (end - start) }] : []));
};

/** The totals of a story: its time, the bytes that it copies, and its moves between two NUMA nodes. */
export const totalsOf = (story: Story): { readonly time: Quantity; readonly copies: number; readonly copied: number; readonly crosses: number } => ({
  time: ns(endOf(story)),
  copies: story.hops.filter((hop) => (hop.copies ?? 0) > 0).length,
  copied: story.hops.reduce((sum, hop) => sum + (hop.copies ?? 0), 0),
  crosses: story.hops.filter((hop) => hop.cross === true).length,
});
