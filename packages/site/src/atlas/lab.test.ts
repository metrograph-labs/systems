import { describe, expect, it } from "vitest";
import { CATALOG } from "./catalog.ts";
import { CELLS, cellsOfFault } from "./cells.ts";
import { FAULTS, type FaultId } from "./faults.ts";
import { IDEAS } from "./ideas.ts";
import { FAULT_SCENES, FAULT_SHAPES, play } from "./lab.ts";
import { sceneProblems, type Scene } from "./scene.ts";
import { storyProblems } from "./story.ts";

const ids = Object.keys(FAULTS) as FaultId[];
const problemsOf = (scene: Scene): string[] => sceneProblems(scene, CATALOG);
/** This function gives each node and each link that a fault changed. */
const marks = (scene: Scene): number => scene.nodes.filter((node) => node.state !== undefined).length + scene.links.filter((link) => link.cut === true).length;

describe("the faults on the parts", () => {
  it("each fault has a shape, a correct scene and a correct story", () => {
    expect(Object.keys(FAULT_SHAPES).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const { scene, story } = play(FAULT_SHAPES[id]);
      expect(problemsOf(scene), id).toEqual([]);
      expect(storyProblems(story, scene), id).toEqual([]);
      expect(story.hops.length, id).toBeGreaterThan(1);
    }
    expect(new Set(FAULT_SCENES.map(({ id }) => id)).size).toBe(ids.length);
  });

  it("each fault says which parts it touches, and only the parts of its scene", () => {
    for (const id of ids) {
      const { scene, parts } = play(FAULT_SHAPES[id]);
      const drawn = new Set(scene.nodes.map(({ part }) => part));
      expect(parts.length, id).toBeGreaterThan(0);
      expect(parts.filter((part) => !drawn.has(part)), id).toEqual([]);
    }
  });

  it("a rule, a queue and a dead process have their marks on different parts", () => {
    const stateOf = (id: FaultId): string[] => play(FAULT_SHAPES[id]).scene.nodes.filter((node) => node.state !== undefined).map((node) => `${node.part} ${node.state}`);
    expect(stateOf("blackhole")).toContain("ruleset drops");
    expect(stateOf("rst")).toContain("ruleset rejects");
    expect(stateOf("netem").some((text) => text.startsWith("qdisc "))).toBe(true);
    expect(stateOf("blackhole").some((text) => text.startsWith("server "))).toBe(false);
    expect(stateOf("fin").some((text) => text.startsWith("server "))).toBe(true);
  });

  it("a path with no fault has no mark", () => {
    expect(marks(play(FAULT_SHAPES.none).scene)).toBe(0);
  });
});

describe("the cells on the parts", () => {
  it("each shape of a cell plays with no problem", () => {
    const wrong = CELLS.shapes.flatMap((shape, index) => {
      const { scene, story } = play(shape);
      return [...problemsOf(scene), ...storyProblems(story, scene)].map((text) => `shape ${index}: ${text}`);
    });
    expect(wrong).toEqual([]);
  });

  it("each cell is in the list of its fault one time", () => {
    const listed = ids.flatMap((id) => cellsOfFault(id).map(({ name }) => name));
    expect(listed.length).toBe(CELLS.cells.length);
    expect(new Set(listed).size).toBe(CELLS.cells.length);
  });
});

describe("the ideas", () => {
  it("each idea is a sketch with a correct scene and story", () => {
    for (const { id, scene, story } of IDEAS) {
      expect(scene.kind, id).toBe("sketch");
      expect([...problemsOf(scene), ...storyProblems(story, scene)], id).toEqual([]);
    }
  });
});
