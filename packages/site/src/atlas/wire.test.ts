import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LINE_CODES, ethernetWireTime, propagationTime } from "@mark1russell7/automata";
import { valueIn } from "@mark1russell7/quantity";
import { CATALOG } from "./catalog.ts";
import { KINDS_SCENE, KINDS_STORY } from "./kinds.ts";
import { NIC_FEATURES, NIC_PARTS } from "./records/nics.ts";
import { sceneProblems, stateOf } from "./scene.ts";
import { storyProblems, totalsOf } from "./story.ts";
import { ENDS, LINES, VELOCITY, WIRE_DEFAULTS, WIRE_PRESETS, linkOf, sayBaud, wireOf, type EndName, type WireSettings } from "./wire.ts";

const preset = (id: string): WireSettings => ({ ...WIRE_DEFAULTS, ...WIRE_PRESETS.find((each) => each.id === id)!.settings });
const tones = (settings: WireSettings): string[] => wireOf(settings).scene.nodes.map((node) => `${node.id} ${stateOf(CATALOG, node).id}`);

const lines = LINES.dac;
const settings: fc.Arbitrary<WireSettings> = fc.record({
  medium: fc.constantFrom("copper", "fiber", "dac", "radio"),
  endA: fc.constantFrom(...(Object.keys(ENDS) as EndName[])),
  endB: fc.constantFrom(...(Object.keys(ENDS) as EndName[])),
  lineA: fc.constantFrom(...lines),
  lineB: fc.constantFrom(...lines),
  metres: fc.integer({ min: 1, max: 10_000 }),
  frame: fc.integer({ min: 60, max: 9014 }),
  errors: fc.constantFrom(null, -9, -5),
  fault: fc.constantFrom("none", "cut", "flap"),
});

describe("one frame on a wire", () => {
  it("has a scene and a story with no problem for all settings", () => {
    fc.assert(
      fc.property(settings, (each) => {
        const { scene, story } = wireOf(each);
        expect(sceneProblems(scene, CATALOG)).toEqual([]);
        expect(storyProblems(story, scene)).toEqual([]);
      }),
      { seed: 157, numRuns: 300 },
    );
  });

  it("takes the time of the laws: the wire and then the cable", () => {
    const { story, link } = wireOf(preset("copper"));
    expect(link).toMatchObject({ up: true, line: "1000BASE-T", mismatch: false });
    expect(valueIn(totalsOf(story).time, "ns")).toBe(ethernetWireTime(1514, LINE_CODES["1000BASE-T"].rate) + propagationTime(100, VELOCITY.copper));
    expect(story.headline).toBe("The frame is at the far MAC after 12.795 µs: 12.304 µs on the wire and 0.491 µs in the cable.");
    expect(story.hops.at(-1)?.verdict).toBe("good");
  });

  it("says the symbols of the frame on each lane", () => {
    expect(wireOf(preset("dac")).story.hops.map((hop) => hop.label)).toContain("The frame becomes 3,173 symbols on each of 4 lanes.");
    expect(wireOf(preset("fiber")).scene.nodes.map((node) => node.part)).toEqual(["mac", "serdes", "transceiver", "fiber", "mac", "serdes", "transceiver"]);
    expect([sayBaud(125_000_000), sayBaud(25_781_250_000)]).toEqual(["125 MBd", "25.78125 GBd"]);
  });

  it("shows a duplex mismatch on the end that negotiates", () => {
    const { link, story } = wireOf(preset("mismatch"));
    expect(link).toMatchObject({ up: true, line: "100BASE-TX", a: "half", b: "full", mismatch: true });
    expect(story.headline).toContain("duplex mismatch");
    expect(tones(preset("mismatch"))).toContain("phy-a half");
    expect(tones({ ...WIRE_DEFAULTS, endA: "fixed-100-full" })).toContain("phy-b half");
  });

  it("has no carrier for two speeds and for a cut", () => {
    expect(linkOf(preset("speeds"))).toEqual({ up: false, why: "The two ends have different speeds." });
    expect(linkOf({ ...WIRE_DEFAULTS, medium: "fiber", lineB: "25GBASE-R" }).up).toBe(false);
    for (const id of ["speeds", "cut"]) expect(tones(preset(id))).toEqual(expect.arrayContaining(["mac-a no-carrier", "phy-b no-signal"]));
    expect(wireOf(preset("cut")).scene.links.filter((link) => link.cut === true)).toHaveLength(1);
    expect(tones(preset("cut"))).toContain("medium cut");
  });

  it("drops the frames with a wrong bit", () => {
    const { story, scene } = wireOf(preset("errors"));
    // 12,144 bits at 1 wrong bit in 10^5
    expect(story.headline).toBe("The receiver drops 11% of the frames, because their checksum is wrong.");
    expect(story.hops.at(-1)?.verdict).toBe("drop");
    expect(stateOf(CATALOG, scene.nodes.find((node) => node.id === "mac-b")!).id).toBe("drops");
    expect(wireOf({ ...preset("errors"), errors: -9 }).story.headline).toContain("1 in 82,000");
  });

  it("goes down and comes back in a flap, then it sends the frame", () => {
    const { story } = wireOf(preset("flap"));
    expect(story.hops[0]?.label).toContain("The link goes down");
    expect(story.hops.at(-1)?.verdict).toBe("good");
  });

  it("marks the radio as a sketch, because no law gives its time", () => {
    const { scene, story } = wireOf(preset("radio"));
    expect(scene.kind).toBe("sketch");
    expect(valueIn(totalsOf(story).time, "ns")).toBe(0);
  });
});

describe("the kinds of NIC", () => {
  it("have one record of features for each kind, and no more", () => {
    expect(Object.keys(NIC_FEATURES).sort()).toEqual(NIC_PARTS.map((part) => part.id).sort());
    expect(storyProblems(KINDS_STORY, KINDS_SCENE)).toEqual([]);
    for (const part of NIC_PARTS) expect(KINDS_SCENE.nodes.some((node) => node.part === part.id)).toBe(true);
  });
});
