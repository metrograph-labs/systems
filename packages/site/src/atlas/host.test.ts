import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hostReceive } from "@mark1russell7/automata";
import { valueIn } from "@mark1russell7/quantity";
import { CATALOG } from "./catalog.ts";
import { HOST_COSTS, HOST_DEFAULTS, HOST_PRESETS, MEMORY_SCENE, MEMORY_STORY, hostOf, trainOf, trainText, type HostSettings } from "./host.ts";
import { sceneProblems } from "./scene.ts";
import { nodesOf, storyProblems, totalsOf } from "./story.ts";

const preset = (id: string): HostSettings => ({ ...HOST_DEFAULTS, ...HOST_PRESETS.find((each) => each.id === id)!.settings });
const node = fc.constantFrom(0 as const, 1 as const);
const settings: fc.Arbitrary<HostSettings> = fc.record({
  direction: fc.constantFrom("send" as const, "receive" as const),
  bytes: fc.integer({ min: 60, max: 9014 }),
  program: node,
  interrupt: node,
  card: node,
  generation: fc.constantFrom(1 as const, 2 as const, 3 as const, 4 as const, 5 as const),
  lanes: fc.constantFrom(1, 4, 8, 16),
  wire: fc.constantFrom(1, 10, 25, 100),
  usecs: fc.nat(100),
  frames: fc.nat(8),
  ring: fc.constantFrom(16, 64, 256),
  train: fc.integer({ min: 1, max: 64 }),
});

describe("one frame between a program and a card", () => {
  it("has a scene and a story with no problem for all settings, and one copy", () => {
    fc.assert(
      fc.property(settings, (each) => {
        const { scene, story } = hostOf(each);
        expect(sceneProblems(scene, CATALOG)).toEqual([]);
        expect(storyProblems(story, scene)).toEqual([]);
        expect(totalsOf(story)).toMatchObject({ copies: 1, copied: each.bytes });
      }),
      { seed: 158, numRuns: 300 },
    );
  });

  it("puts each part in the half of its node", () => {
    const { scene } = hostOf({ ...HOST_DEFAULTS, program: 1, card: 0 });
    const sides = new Map(scene.nodes.map((each) => [each.id, each.side]));
    expect([sides.get("core-app"), sides.get("memory-1"), sides.get("dma"), sides.get("ring")]).toEqual(["b", "b", "a", "a"]);
  });

  it("goes between the nodes only when the settings put its parts on two nodes", () => {
    expect(totalsOf(hostOf(preset("receive")).story).crosses).toBe(0);
    expect(totalsOf(hostOf(preset("far")).story).crosses).toBe(2);
    expect(totalsOf(hostOf(preset("irq")).story).crosses).toBe(3);
    const time = (id: string): number => valueIn(totalsOf(hostOf(preset(id)).story).time, "ns");
    expect(time("far") - time("receive")).toBe(2 * HOST_COSTS.cross);
  });

  it("moves each DMA through the root complex and the IOMMU", () => {
    for (const id of ["send", "receive"]) {
      const { hops } = hostOf(preset(id)).story;
      const dma = hops.filter((hop) => (hop.from === "dma" || hop.to === "dma") && hop.token !== "symbols");
      expect(dma.length).toBeGreaterThan(1);
      for (const hop of dma) expect(nodesOf(hop)).toEqual(expect.arrayContaining(["root", "iommu"]));
    }
    const doorbell = hostOf(preset("send")).story.hops.find((hop) => hop.to === "bar")!;
    expect(nodesOf(doorbell)).toEqual(["core-app", "root", "bar"]);
  });

  it("holds the interrupt of one frame, and shows no hold without coalescing", () => {
    const held = (each: HostSettings): number => hostOf(each).story.hops.filter((hop) => hop.from === "msix" && hop.to === "msix").length;
    expect([held(preset("receive")), held(preset("coalesce")), held({ ...preset("coalesce"), frames: 1 })]).toEqual([0, 1, 0]);
    expect(hostOf(preset("coalesce")).story.headline).toContain("The card holds the interrupt");
  });

  it("has each step of the law", () => {
    const steps = hostReceive({ bytes: 1514, costs: HOST_COSTS, places: { program: 0, interrupt: 0, card: 0 }, link: { generation: 3, lanes: 8, payload: 256 }, held: 1000 });
    // the story adds the frame on the wire, and its default has no hold
    expect(hostOf(preset("receive")).story.hops).toHaveLength(steps.length);
  });
});

describe("the train of frames", () => {
  it("gives one interrupt for a long hold, and drops at a small ring", () => {
    expect(trainText(trainOf(preset("full")))).toMatch(/^48 frames give \d+ interrupts?\. The ring holds up to 16 frames, and it drops [1-9]/);
    expect(trainText(trainOf({ ...preset("coalesce"), train: 8 }))).toContain("8 frames give 1 interrupt. The ring holds up to 8 frames, and it drops 0.");
  });
});

describe("the memory of a process", () => {
  it("has a story on its links", () => {
    expect(storyProblems(MEMORY_STORY, MEMORY_SCENE)).toEqual([]);
  });
});
