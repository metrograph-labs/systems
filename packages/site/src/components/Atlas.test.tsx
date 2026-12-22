import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CATALOG } from "../atlas/catalog.ts";
import { REQUEST_SCENE, REQUEST_STORY } from "../atlas/scenes.ts";
import { withFault } from "../atlas/scene.ts";
import AtlasCatalog from "./AtlasCatalog.tsx";
import AtlasGauge from "./AtlasGauge.tsx";
import AtlasIndex from "./AtlasIndex.tsx";
import AtlasNics from "./AtlasNics.tsx";
import AtlasStage, { HopTable, PartCard, SceneDrawing } from "./AtlasStage.tsx";
import AtlasWire from "./AtlasWire.tsx";

const count = (html: string, text: string): number => html.split(text).length - 1;
const drawing = (stacked: boolean, progress: number, scene = REQUEST_SCENE): string =>
  renderToStaticMarkup(<SceneDrawing scene={scene} story={REQUEST_STORY} pace="steps" progress={progress} stacked={stacked} width={640} selected="nic" select={() => undefined} label="the scene" />);

describe("the drawing of a scene", () => {
  it("has the same marks and the same links in the two views", () => {
    for (const html of [drawing(false, 1), drawing(true, 1)]) {
      expect(count(html, 'class="at-mark"')).toBe(REQUEST_SCENE.nodes.length);
      expect(count(html, 'class="at-link"')).toBe(REQUEST_SCENE.links.length);
      expect(html.match(/aria-label="[^"]+: [^"]+"/g)?.length).toBeGreaterThanOrEqual(REQUEST_SCENE.nodes.length);
    }
    expect(count(drawing(true, 1), 'class="at-plate"')).toBe(new Set(REQUEST_SCENE.nodes.map((node) => CATALOG.get(node.part)?.level)).size);
  });

  it("shows the token on its hop, and lights the parts behind it", () => {
    const html = drawing(false, 0.3);
    expect(count(html, 'class="at-token"')).toBe(1);
    expect(html).toContain("The kernel looks for the route of the destination.");
    // the program, the socket and TCP
    expect(count(html, 'data-lit="true"')).toBe(3);
    expect(count(drawing(false, 1), 'class="at-token"')).toBe(0);
    expect(count(drawing(false, 1), 'data-lit="true"')).toBe(9);
  });

  it("marks a cut link and the state of a part", () => {
    const html = drawing(false, 1, withFault(REQUEST_SCENE, { states: { cable: "cut" }, cuts: [["nic", "cable"]] }));
    expect(count(html, 'data-cut="true"')).toBe(1);
    expect(count(html, 'class="at-cut"')).toBe(1);
    expect(html).toContain('aria-label="A copper cable: cut"');
  });
});

describe("the card of a part", () => {
  const card = (id: string, node = REQUEST_SCENE.nodes.find((each) => each.part === id) ?? null): string => renderToStaticMarkup(<PartCard id={id} node={node} open={() => undefined} />);

  it("gives the facts with their sources, and the parts inside", () => {
    const html = card("nic");
    expect(html).toContain("man7.org/linux/man-pages/man8/ethtool.8.html");
    expect(html).toContain("The parts inside: A network card");
    expect(html).toContain(">TX ring</button>");
  });

  it("gives the way back from a part inside", () => {
    expect(card("tx-ring")).toContain("The parts that hold this part");
    expect(() => card("no part")).toThrow(RangeError);
  });
});

describe("the pages of the atlas", () => {
  it("show the question, the player and the story as a table", () => {
    const html = renderToStaticMarkup(<AtlasIndex />);
    expect(html).toContain("Which parts does one request go through?");
    expect(html).toContain("Stacked");
    expect(html).toContain("Steps: 8.");
    // a story with no time has no true time
    expect(html).not.toContain("True time");
    const table = renderToStaticMarkup(<HopTable story={REQUEST_STORY} scene={REQUEST_SCENE} />);
    expect(count(table, "<tr>")).toBe(9);
    expect(renderToStaticMarkup(<AtlasStage question="?" scene={{ ...REQUEST_SCENE, kind: "sketch" }} story={REQUEST_STORY} />)).toContain("Sketch, with no law");
  });

  it("show the catalog by level, and the gauge with its gaps", () => {
    expect(count(renderToStaticMarkup(<AtlasCatalog />), "<tr>")).toBeGreaterThan(9);
    expect(renderToStaticMarkup(<AtlasGauge />)).toContain("Concepts of the glossary");
  });

  it("show one frame on a wire, with the knobs of each medium", () => {
    const copper = renderToStaticMarkup(<AtlasWire />);
    expect(copper).toContain("How does one frame go on a wire?");
    expect(copper).toContain("True time");
    expect(count(copper, "<select")).toBe(2);
    expect(copper).toContain("Fixed: 100 Mbit/s, full");
    expect(renderToStaticMarkup(<AtlasWire start={{ medium: "fiber" }} />)).toContain("The module at the left");
    const radio = renderToStaticMarkup(<AtlasWire start={{ medium: "radio" }} />);
    expect(radio).toContain("Sketch, with no law");
    expect(count(radio, "<select")).toBe(0);
  });

  it("show a row of features for each kind of NIC", () => {
    const html = renderToStaticMarkup(<AtlasNics />);
    expect(count(html, '<th scope="row">')).toBe(12);
    expect(html).toContain("Device below");
  });
});
