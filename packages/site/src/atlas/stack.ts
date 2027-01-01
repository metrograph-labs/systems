/**
 * The stacked view of a scene on the 3D stage of `@mark1russell7/visuals`. Only this module and its imports bring three.js,
 * and the page gets it with a dynamic import. The marks come from `./marks.ts`. The colors come from the color tokens
 * of the site, thus the stage follows the light theme and the dark theme.
 */
import { fitView, type StageView } from "@mark1russell7/visuals";
import { partBlock } from "@mark1russell7/visuals/capacity";
import { createCapacity, type CapacityTheme } from "@mark1russell7/visuals/capacity-stage";
import { stageTelemetry } from "@mark1russell7/visuals/charts/otel";
import { watchTheme } from "@mark1russell7/visuals/dom";
import { createLabels, type StageLabel } from "@mark1russell7/visuals/labels";
import "@mark1russell7/visuals/labels.css";
import { createArcs, createMarkers, createTokens, type MarkersTheme } from "@mark1russell7/visuals/markers";
import { createStage, stackContents, type StageContent } from "@mark1russell7/visuals/three";
import { ARCS, FIRST_VIEW, LINK_STYLES, TOKEN_COLORS, litAt, type SceneMarks, type StoryToken } from "./marks.ts";
import type { LinkKind } from "./scene.ts";
import type { TokenKind } from "./story.ts";

/** What the stacked view shows. A new value of one field changes only that part of the picture. */
export interface StackView {
  readonly marks: SceneMarks;
  readonly tokens: readonly StoryToken[];
  /** the short name of each part, by its node */
  readonly names: ReadonlyMap<string, string>;
  /** the progress of the player, from 0 to 1 */
  readonly progress: number;
  readonly selected: string | null;
  readonly label: string;
}

/** An open stacked view. */
export interface OpenStack {
  /** This function shows a new state of the page. */
  show(view: StackView): void;
  dispose(): void;
}

interface StackTheme extends CapacityTheme, MarkersTheme {
  readonly kinds: Readonly<Record<string, string>>;
}

/** This function reads the colors of the stage from the color tokens of the site, at an element of the page. */
export const themeOf = (element: Element): StackTheme => {
  const style = getComputedStyle(element);
  const color = (name: string): string => style.getPropertyValue(name).trim();
  const kinds = Object.fromEntries(Object.entries(TOKEN_COLORS).map(([kind, name]: [string, string]) => [kind as TokenKind, color(name)]));
  return {
    sky: "#ffffff",
    ground: color("--color-surface-sunken"),
    levels: { unknown: color("--chart-axis"), ok: color("--status-good"), near: color("--status-warning"), over: color("--status-critical") },
    held: color("--status-neutral"),
    free: color("--color-rule-strong"),
    track: color("--color-rule-strong"),
    accent: color("--color-accent"),
    halo: color("--color-surface"),
    field: [],
    kinds,
  };
};

type Content = StageContent<{ readonly record: string }, StackTheme>;

/**
 * This function gives the blocks of the parts their colors. As in the flat view, a part that operates has the plain face,
 * and its sign has the color of the state. A part with a problem also has a face in that color.
 */
const faced = (content: Content, box: Element): Content => ({ ...content, extent: content.extent, paint: (theme, highlight) => content.paint({ ...theme, levels: { ...theme.levels, ok: getComputedStyle(box).getPropertyValue("--color-rule").trim() } }, highlight) });

/** This function gives a content that no pointer finds, for example the plates below the parts. */
const behind = (content: Content): Content => ({ ...content, extent: content.extent, pick: () => undefined });

const labelsOf = ({ marks, names }: StackView): StageLabel[] => [
  ...marks.parts.map((part): StageLabel => ({ record: part.record, at: { ...part.frame.at, y: part.frame.at.y + part.height }, text: names.get(part.record) ?? part.record, kind: "part", rank: 1, clear: 9, sides: ["above", "below", "right", "left"] })),
  ...marks.plates.map((plate): StageLabel => ({ record: plate.record, at: { x: -plate.width / 2, y: plate.frame.at.y, z: -plate.depth / 2 }, text: plate.label, kind: "level", rank: 0, clear: 2, sides: ["right", "above", "left", "below"] })),
];

const VIEWS: Readonly<Record<string, StageView>> = { stacked: fitView(FIRST_VIEW), top: fitView({ polar: 0.01, azimuth: 0 }), front: fitView({ polar: 1.45, azimuth: 0 }) };

/**
 * This function opens the stacked view in an element that has a size and `position: relative`. It gives `undefined` for a
 * browser with no WebGL 2, and the page then shows the flat view of the same marks.
 */
export const openStack = (box: HTMLElement, first: StackView, select: (node: string) => void): OpenStack | undefined => {
  let view = first;
  /** This function makes the content of the marks. The tokens stay apart, because they change with each picture. */
  const contentOf = (next: StackView) => {
    const tokens = createTokens(next.tokens.map(({ mark }) => mark), { radius: 0.09, leastPixels: 6 });
    tokens.setTime(next.progress);
    const plates = createCapacity(next.marks.plates.map(partBlock));
    const arcs = createArcs(next.marks.links, { ...ARCS, width: 0.028, style: ({ kind }) => LINK_STYLES[kind as LinkKind] });
    const links = new Set(next.marks.links.map(({ record }) => record));
    const labels = createLabels(box, { labels: labelsOf(next), edge: 2 });
    const content = stackContents<{ readonly record: string }, StackTheme>([
      behind(plates),
      // An arc gets the accent only for its own record, not for the light of its two ends. The kinds of the theme are the
      // kinds of the tokens, thus an arc does not get them: a call is a kind of token and a kind of link.
      behind({ ...arcs, extent: arcs.extent, paint: (theme, highlight) => arcs.paint({ ...theme, kinds: {} }, (record) => (links.has(record) ? highlight(record) : 0)) }),
      faced(createCapacity(next.marks.parts.map(partBlock)), box),
      createMarkers(next.marks.signs, { signRadius: 5 }),
      behind(tokens),
      // a name gets the look of a chosen name only for the selected part
      { ...labels, extent: labels.extent, paint: (theme, highlight) => labels.paint(theme, (record) => (highlight(record) === 2 ? 2 : 0)) },
    ]);
    return { content, tokens };
  };
  let made = contentOf(first);
  const nodes = (marks: SceneMarks): ReadonlySet<string> => new Set(marks.parts.map(({ record }) => record));
  const stage = createStage<{ readonly record: string }, StackTheme>(box, {
    content: made.content,
    theme: themeOf(box),
    label: first.label,
    views: VIEWS,
    home: "stacked",
    keys: { t: "top", f: "front" },
    // a small angle gives the look of a drawing: the plates stay nearly parallel
    fieldOfView: 16,
    budget: {},
    telemetry: stageTelemetry("atlas"),
    onSelect: (mark) => {
      if (mark !== undefined && nodes(view.marks).has(mark.record)) select(mark.record);
      // the page always has one selected part, thus a click beside the parts keeps it
      else stage?.select(view.selected ?? undefined);
    },
  });
  if (stage === undefined) {
    made.content.dispose();
    return undefined;
  }
  let lit = "";
  const light = (next: StackView): void => {
    const now = [...litAt(next.tokens, next.progress)];
    if (now.join(" ") === lit) return;
    lit = now.join(" ");
    stage.highlight(now);
  };
  stage.select(first.selected ?? undefined);
  light(first);
  const stop = watchTheme(box.ownerDocument, () => stage.setTheme(themeOf(box)));
  return {
    show(next) {
      const before = view;
      view = next;
      if (next.marks !== before.marks || next.tokens !== before.tokens || next.names !== before.names) {
        made = contentOf(next);
        stage.setContent(made.content);
      } else if (next.progress !== before.progress) {
        made.tokens.setTime(next.progress);
        stage.refresh();
      }
      if (next.label !== before.label) stage.canvas.setAttribute("aria-label", next.label);
      if (next.selected !== before.selected) stage.select(next.selected ?? undefined);
      light(next);
    },
    dispose() {
      stop();
      stage.dispose();
    },
  };
};
