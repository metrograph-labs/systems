import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cubicAt } from "@mark1russell7/layout-contract";
import { quantity, valueIn } from "@mark1russell7/quantity";
import { checkMarks, checkParts, checkTokens, tokenPlace } from "@mark1russell7/visuals/marks";
import { zoomPath } from "@mark1russell7/visuals/zoom";
import { CATALOG, PARTS } from "./catalog.ts";
import { GAUGE, KNOWN_GAPS, gaugeProblems, gaugeRows, gaugeTotals } from "./gauge.ts";
import { LEVEL_VISUALS, levelScenes } from "./levels.ts";
import { FIRST_VIEW, litAt, marksOf, movingAt, tokensOf, zoomOf } from "./marks.ts";
import { LEVELS, catalogProblems, type Part } from "./part.ts";
import { curveOf, layoutOf, sceneProblems, stateOf, withFault, type Scene } from "./scene.ts";
import { REQUEST_SCENE, REQUEST_STORY } from "./request.ts";
import { SCENES } from "./scenes.ts";
import { endOf, inSequence, spansOf, storyProblems, totalsOf, type Hop, type Pace, type Story } from "./story.ts";
import { WIRE_DEFAULTS, WIRE_PRESETS, wireOf } from "./wire.ts";

const part = (id: string, more: Partial<Part> = {}): Part => ({ id, level: "device", title: id, short: id, shape: "device", what: "", ports: [], states: [{ id: "up", label: "up", tone: "good" }], facts: [], ...more });

describe("the levels", () => {
  // the list `LAYERS` of @mark1russell7/netdiag/core. This repository does not have that package.
  const DIAGNOSIS = ["link", "wifi", "ip", "route", "path", "dns", "tcp", "tls", "http"];

  it("hold each layer of the network diagnosis one time, and they add no layer", () => {
    expect(LEVELS.flatMap((level) => [...level.diagnosis]).sort()).toEqual([...DIAGNOSIS].sort());
  });
});

describe("the catalog", () => {
  it("has no problem", () => {
    expect(catalogProblems(PARTS)).toEqual([]);
  });

  it("gives each fact a source", () => {
    expect(PARTS.flatMap((each) => each.facts.filter((fact) => fact.source.text === "").map(() => each.id))).toEqual([]);
  });

  it("finds a second id, a long name, no state, an unknown holder and a part inside itself", () => {
    const problems = catalogProblems([part("a", { inside: "b" }), part("b", { inside: "a" }), part("c", { inside: "x" }), part("c"), part("d", { short: "a name that is long", states: [] })]);
    expect(problems).toContain("a: the part is inside itself");
    expect(problems).toContain("c: no part has the id x");
    expect(problems.filter((problem) => problem.includes("two parts have the id c"))).toHaveLength(1);
    expect(problems.filter((problem) => problem.startsWith("d:"))).toHaveLength(2);
  });

  it("opens a part into the parts inside it, and gives the way back", () => {
    const zoom = zoomOf(CATALOG);
    expect(zoomPath(zoom, "nic").at(-1)!.children.map((each) => each.record)).toContain("tx-ring");
    expect(zoomPath(zoom, "tx-ring").map((each) => each.record)).toEqual(["nic", "tx-ring"]);
    expect(zoomPath(zoom, "no such part")).toEqual([]);
    // the zoom shows each part of the catalog
    expect(PARTS.filter((each) => zoomPath(zoom, each.id).at(-1)?.part !== each).map((each) => each.id)).toEqual([]);
  });
});

describe("each scene", () => {
  it.each(SCENES.map((scene) => [scene.id, scene] as const))("%s has parts, states and links that exist", (_, scene) => {
    expect(sceneProblems(scene, CATALOG)).toEqual([]);
  });

  it("finds an unknown part, an unknown state, a second node and a link with no end", () => {
    const scene: Scene = { id: "bad", title: "", kind: "sample", nodes: [{ id: "a", part: "nic", state: "no" }, { id: "a", part: "x" }], links: [{ from: "a", to: "b", kind: "call" }] };
    expect(sceneProblems(scene, CATALOG)).toEqual(["bad: the part nic has no state no", "bad: two nodes have the id a", "bad: no part has the id x", "bad: a link names the node b, and the scene does not have it"]);
    expect(() => layoutOf(scene, CATALOG, 400)).toThrow(RangeError);
    expect(() => stateOf(CATALOG, scene.nodes[0]!)).toThrow("the part nic has no state no");
  });

  it("cuts a link in its two directions, and sets the state of a node", () => {
    const cut = withFault(REQUEST_SCENE, { states: { cable: "cut" }, cuts: [["cable", "nic"]] });
    expect(cut.links.filter((link) => link.cut === true).map((link) => [link.from, link.to])).toEqual([["nic", "cable"]]);
    expect(stateOf(CATALOG, cut.nodes.find((node) => node.id === "cable")!).tone).toBe("critical");
    expect(REQUEST_SCENE.links.some((link) => link.cut === true)).toBe(false);
  });
});

/** Random scenes: up to 16 nodes of any part, on two hosts or on one. */
const scenes = fc.array(fc.record({ part: fc.constantFrom(...PARTS.map((each) => each.id)), side: fc.constantFrom("a" as const, "b" as const, undefined) }), { minLength: 1, maxLength: 16 }).map(
  (nodes): Scene => ({ id: "random", title: "", kind: "sample", nodes: nodes.map(({ part: name, side }, index) => ({ id: `n${index}`, part: name, ...(side === undefined ? {} : { side }) })), links: [] }),
);

describe("the places of the marks", () => {
  it("are in the drawing, and no two marks meet, at each width", () => {
    fc.assert(
      fc.property(fc.oneof(scenes, fc.constantFrom(...SCENES)), fc.integer({ min: 260, max: 1200 }), (scene, width) => {
        const layout = layoutOf(scene, CATALOG, width);
        const boxes = [...layout.boxes.values()];
        expect(boxes).toHaveLength(scene.nodes.length);
        for (const box of boxes) {
          expect(box.x).toBeGreaterThanOrEqual(-0.01);
          expect(box.x + box.w).toBeLessThanOrEqual(width + 0.01);
          expect(box.y + box.h).toBeLessThanOrEqual(layout.height);
        }
        boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => expect(a.x + a.w <= b.x + 0.01 || b.x + b.w <= a.x + 0.01 || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true)));
      }),
      { seed: 156, numRuns: 200 },
    );
  });

  it("put the levels in the sequence of the catalog of levels", () => {
    fc.assert(
      fc.property(scenes, (scene) => {
        const bands = layoutOf(scene, CATALOG, 800).bands.map((band) => LEVELS.findIndex((level) => level.id === band.level));
        expect(bands).toEqual([...bands].sort((a, b) => a - b));
      }),
      { seed: 157, numRuns: 50 },
    );
  });

  it("keep each host in its half", () => {
    const scene: Scene = { id: "two", title: "", kind: "sample", nodes: [{ id: "a", part: "nic", side: "a" }, { id: "b", part: "nic", side: "b" }, { id: "c", part: "cable" }], links: [] };
    const { boxes } = layoutOf(scene, CATALOG, 600);
    expect(boxes.get("a")!.x + boxes.get("a")!.w).toBeLessThanOrEqual(300);
    expect(boxes.get("b")!.x).toBeGreaterThanOrEqual(300);
  });

  it("start a new line for each row of a level", () => {
    const scene: Scene = { id: "rows", title: "", kind: "sample", nodes: [{ id: "low", part: "nic", row: 1 }, { id: "top", part: "nic" }, { id: "next", part: "nic", row: 1 }], links: [] };
    const { boxes } = layoutOf(scene, CATALOG, 900);
    expect(boxes.get("low")!.y).toBeGreaterThanOrEqual(boxes.get("top")!.y + boxes.get("top")!.h);
    expect(boxes.get("next")!.y).toBe(boxes.get("low")!.y);
  });

  it("are on the plates of the stacked view, and no plate hides the next one in the first view", () => {
    fc.assert(
      fc.property(fc.oneof(scenes, fc.constantFrom(...SCENES)), fc.constantFrom(360, 720), (scene, width) => {
        const { parts, plates, links, signs } = marksOf(scene, CATALOG, width);
        // the shared checks accept each record
        expect([...checkParts([...parts, ...plates]), ...checkMarks([...links, ...signs])]).toEqual([]);
        // the two views have the same parts and the same links, and each state has its sign
        expect(parts.map((each) => each.record)).toEqual(scene.nodes.map((node) => node.id));
        expect(links).toHaveLength(scene.links.length);
        expect(signs).toHaveLength(scene.nodes.length + scene.links.filter((link) => link.cut === true).length);
        for (const each of parts) {
          const plate = plates.find(({ record }) => record === `level ${CATALOG.get(scene.nodes.find((node) => node.id === each.record)!.part)!.level}`)!;
          expect(each.frame.at.y).toBeCloseTo(plate.frame.at.y + plate.height);
          expect(Math.abs(each.frame.at.x) + each.width / 2).toBeLessThanOrEqual(plate.width / 2 + 0.01);
          expect(Math.abs(each.frame.at.z) + each.depth / 2).toBeLessThanOrEqual(plate.depth / 2 + 0.01);
        }
        // the height of an edge of a plate in the picture of the first view
        const edge = ({ frame, depth }: (typeof plates)[number], side: 1 | -1): number => frame.at.y * Math.sin(FIRST_VIEW.polar) - side * (depth / 2) * Math.cos(FIRST_VIEW.polar);
        plates.slice(1).forEach((plate, index) => expect(edge(plates[index]!, 1)).toBeGreaterThan(edge(plate, -1)));
      }),
      { seed: 158, numRuns: 100 },
    );
  });

  it("join the edges of two marks: the token starts at one mark and ends at the other", () => {
    const { boxes } = layoutOf(REQUEST_SCENE, CATALOG, 640);
    for (const link of REQUEST_SCENE.links) {
      const curve = curveOf(boxes.get(link.from)!, boxes.get(link.to)!);
      expect(cubicAt(...curve, 0)).toEqual(curve[0]);
      expect(cubicAt(...curve, 1)).toEqual(curve[3]);
    }
    // two marks of one line join at their sides
    const line = curveOf({ x: 200, y: 0, w: 100, h: 48 }, { x: 0, y: 0, w: 100, h: 48 });
    expect([line[0].x, line[3].x]).toEqual([200, 100]);
  });
});

describe("a story", () => {
  const hop = (start: number, end: number, more: Partial<Hop> = {}): Hop => ({ token: "packet", from: "nic", to: "cable", start: quantity(start, "ns"), end: quantity(end, "ns"), label: "x", ...more });
  const story: Story = { headline: "", hops: [hop(0, 10), hop(10, 1000, { copies: 1500, cross: true }), hop(10, 20)] };

  it("has steps one after the other", () => {
    const hops = inSequence([{ token: "call", from: "a", to: "b", label: "", takes: 5 }, { token: "call", from: "b", to: "c", label: "", takes: 7 }], 100);
    expect(hops.map((each) => [valueIn(each.start, "ns"), valueIn(each.end, "ns")])).toEqual([[100, 105], [105, 112]]);
  });

  it("gives each hop the same part of the player, or the part of its time", () => {
    expect(spansOf(story, "steps")).toEqual([[0, 1 / 3], [1 / 3, 2 / 3], [2 / 3, 1]]);
    expect(spansOf(story, "time")).toEqual([[0, 0.01], [0.01, 1], [0.01, 0.02]]);
    // a story with no time has equal steps at each pace
    expect(spansOf(REQUEST_STORY, "time")).toEqual(spansOf(REQUEST_STORY, "steps"));
  });

  it("moves the tokens of the hops that operate at one time, and none at the end", () => {
    const marks = marksOf(REQUEST_SCENE, CATALOG, 720);
    const moving = (pace: Pace, progress: number): string[] => movingAt(tokensOf(marks, story, pace), progress).map(({ mark }) => mark.record);
    expect(moving("time", 0.015)).toEqual(["hop 2", "hop 3"]);
    expect(moving("steps", 0.5)).toEqual(["hop 2"]);
    expect(tokenPlace(tokensOf(marks, story, "steps")[1]!.mark, 0.5)!.part).toBeCloseTo(0.5);
    expect(moving("steps", 1)).toEqual([]);
  });

  it("goes along each link of a hop, from end to end, and lights the parts behind it", () => {
    const marks = marksOf(REQUEST_SCENE, CATALOG, 720);
    const at = new Map(marks.parts.map(({ record, frame, height }) => [record, { ...frame.at, y: frame.at.y + height }]));
    // the way goes against the direction of the links, and the last hop is work in one part
    const back = tokensOf(marks, { headline: "", hops: [hop(0, 10, { from: "switch", via: ["cable"], to: "nic" }), hop(10, 20, { from: "nic", to: "nic" })] }, "steps");
    expect(checkTokens(back.map(({ mark }) => mark))).toEqual([]);
    expect(back[0]!.mark.hops.map(({ points }) => [points[0], points.at(-1)])).toEqual([[at.get("switch"), at.get("cable")], [at.get("cable"), at.get("nic")]]);
    expect(tokenPlace(back[1]!.mark, 0.75)!.at).toEqual(at.get("nic"));
    expect([0, 0.25, 0.5].map((progress) => [...litAt(back, progress)])).toEqual([["switch"], ["switch", "cable"], ["switch", "cable", "nic"]]);
    expect(() => tokensOf(marks, { headline: "", hops: [hop(0, 1, { from: "program" })] }, "steps")).toThrow("no link joins program and cable");
  });

  it("gives tokens that the shared check accepts, at each pace", () => {
    // a story of the wire has a time, and hops that take none of it
    const wires = WIRE_PRESETS.map(({ settings }) => wireOf({ ...WIRE_DEFAULTS, ...settings }));
    expect(wires.some((wire) => endOf(wire.story) > 0 && wire.story.hops.some(({ start, end }) => valueIn(start, "ns") === valueIn(end, "ns")))).toBe(true);
    for (const { scene, story: each } of [{ scene: REQUEST_SCENE, story: REQUEST_STORY }, ...wires])
      for (const pace of ["steps", "time"] as const) {
        const tokens = tokensOf(marksOf(scene, CATALOG, 720), each, pace);
        expect(checkTokens(tokens.map(({ mark }) => mark))).toEqual([]);
        for (const progress of [0, 0.25, 0.5, 1]) for (const { mark } of movingAt(tokens, progress)) expect(Object.values(tokenPlace(mark, progress)!.at).every(Number.isFinite)).toBe(true);
      }
  });

  it("counts its copies and its crosses", () => {
    expect(totalsOf(story)).toEqual({ time: quantity(1000, "ns"), copies: 1, copied: 1500, crosses: 1 });
    expect(endOf({ headline: "", hops: [] })).toBe(0);
  });

  it("moves only on the links of its scene", () => {
    expect(storyProblems(REQUEST_STORY, REQUEST_SCENE)).toEqual([]);
    const bad: Story = { headline: "", hops: [hop(0, 1, { from: "program" }), hop(5, 1), hop(0, 1, { to: "x" }), hop(0, 1, { from: "nic", to: "nic" })] };
    expect(storyProblems(bad, REQUEST_SCENE)).toEqual(["request, hop 1: no link joins program and cable", "request, hop 2: the end is before the start", "request, hop 3: the scene does not have x"]);
  });
});

describe("the gauge", () => {
  it("has no gap that the list does not name, and no name that is not a gap", () => {
    expect(gaugeProblems(gaugeRows(GAUGE), KNOWN_GAPS)).toEqual([]);
  });

  it.each(LEVELS.map(({ id }) => id))("finds the level %s when its visual goes", (id) => {
    const rows = gaugeRows({ ...GAUGE, levels: levelScenes(LEVEL_VISUALS.filter(({ lens }) => lens.id !== id)) });
    expect(gaugeProblems(rows, KNOWN_GAPS)).toEqual([`level ${id} has no visual`]);
  });

  it("does not count a level whose scene has no part of it, or whose visual has no source", () => {
    const changed = LEVEL_VISUALS.map((visual) => (visual.lens.id === "guest" ? { ...visual, view: "request" as const } : visual.lens.id === "wire" ? { ...visual, sources: [] } : visual));
    expect(gaugeProblems(gaugeRows({ ...GAUGE, levels: levelScenes(changed) }), KNOWN_GAPS)).toEqual(["level guest has no visual", "level wire has no visual"]);
  });

  it("finds a new concept, a part in no scene, and a gap that is closed", () => {
    const rows = gaugeRows({ levels: new Map([["wire", ["request"]], ["guest", []]]), parts: [part("a", { terms: ["RTO"] })], scenes: [], concepts: ["RTO", "MTU"], faults: new Map([["cut", []]]), cells: new Map([["C1", ["a"]]]) });
    expect(gaugeProblems(rows, { "fault cut": "a reason", "concept RTO": "an old reason" })).toEqual(["level guest has no visual", "concept MTU has no visual", "part a has no visual", "concept RTO is not a gap now: remove it from KNOWN_GAPS"]);
    expect(gaugeTotals(rows)).toEqual([{ group: "level", shown: 1, all: 2 }, { group: "concept", shown: 1, all: 2 }, { group: "fault", shown: 0, all: 1 }, { group: "cell", shown: 1, all: 1 }, { group: "part", shown: 0, all: 1 }]);
  });
});
