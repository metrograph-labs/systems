// The cells of the atlas against the cells of the labs. This test reads the source of the labs, thus it is a test of the scripts.

import { describe, expect, it } from "vitest";
import { DISK_TIER_KINDS } from "../../harness/src/disk.ts";
import { RIG_TERMS } from "../../harness/src/layers.ts";
import { CATALOG } from "../src/atlas/catalog.ts";
import { cellParts, faultParts } from "../src/atlas/cells.ts";
import { FAULTS } from "../src/atlas/faults.ts";
import { FAULT_SHAPES, play } from "../src/atlas/lab.ts";
import { sceneProblems, stateOf } from "../src/atlas/scene.ts";
import { storyProblems } from "../src/atlas/story.ts";
import { cellId } from "../src/components/RunResults.tsx";
import { detectorOf, shapeOf } from "./atlas-cells.ts";
import { copies, KINDS, LAB, made, textOfCells } from "./atlas-composition.ts";

describe("the cells of the atlas", () => {
  it("are the cells of the labs", async () => {
    await expect(textOfCells).toMatchFileSnapshot("../src/atlas/cells.json");
  });

  it("show each cell of the labs on parts", () => {
    const parts = cellParts(made);
    expect([...LAB, ...KINDS].filter((cell) => (parts.get(cell.name) ?? []).length === 0).map((cell) => cell.name)).toEqual([]);
    expect(parts.size).toBe(LAB.length + KINDS.length);
  });

  it("find a record for each cell of a copy", () => {
    const hrefs = new Set(made.cells.map((cell) => cell.href));
    const lost = copies.filter(({ copy, cell }) => !hrefs.has(`results/${copy}/#${cellId(cell)}`)).map(({ copy, plan, end }) => `${copy} ${plan}${end}`);
    // a cell that got a new name after its record is not in the copy of today. The next copy has the new name, thus this
    // list can be too long, but a cell outside it is a fault
    const renamed = [
      "mongodb T01.border-off.19 blackhole, idle, keepAliveInitialDelay 258 s, below a level of the timer wheel",
      "mongodb T01.border-off.20 blackhole, idle, keepAliveInitialDelay 260 s, above a level of the timer wheel",
    ];
    expect(lost.filter((cell) => !renamed.includes(cell))).toEqual([]);
  });

  it("give each shape a scene and a story with no problem", () => {
    for (const shape of [...made.shapes, ...Object.values(FAULT_SHAPES)]) {
      const { scene, story } = play(shape);
      expect(sceneProblems(scene, CATALOG), JSON.stringify(shape)).toEqual([]);
      expect(storyProblems(story, scene), JSON.stringify(shape)).toEqual([]);
      expect(story.hops.length, JSON.stringify(shape)).toBeGreaterThan(1);
    }
  });

  it("change the state of a part, or cut a link, for each fault", () => {
    const quiet = made.shapes.filter((shape) => {
      const { scene } = play(shape);
      return shape.fault !== "none" && !scene.links.some((link) => link.cut) && scene.nodes.every((node) => stateOf(CATALOG, node) === CATALOG.get(node.part)!.states[0]);
    });
    expect([...new Set(quiet.map((shape) => shape.fault))]).toEqual(["app-stall", "idle"]);
  });
});

describe("the faults of the atlas", () => {
  it("are the faults of the harness, of kind and of the disk tier", () => {
    expect(Object.keys(FAULTS).sort()).toEqual([...Object.keys(RIG_TERMS), ...DISK_TIER_KINDS.map((kind) => `disk-${kind}`)].sort());
  });

  it("each touch a part", () => {
    expect([...faultParts()].filter(([, parts]) => parts.length === 0)).toEqual([]);
  });
});

describe("the shape of a cell", () => {
  it("has the place of its fault", () => {
    const router = LAB.find((cell) => cell.fault === "blackhole" && typeof cell.faultAt === "object" && "hop" in cell.faultAt && cell.faultAt.hop === "nat")!;
    expect(shapeOf(router)).toMatchObject({ lab: "pair", at: "nat", toward: "client" });
    const cut = LAB.find((cell) => cell.fault === "partition" && cell.kafka !== undefined)!;
    expect(shapeOf(cut)).toMatchObject({ lab: "group", role: "primary", cuts: "group" });
  });

  it("has the type of its detector", () => {
    const of = (timer: string): string => detectorOf({ detects: true, timer });
    expect([of("keepalive"), of("the kernel ends the request's socket: retrans_giveup"), of("rx.rst"), of("statement_timeout"), detectorOf({ detects: false }), detectorOf({})]).toEqual(["kernel", "kernel", "peer", "program", "none", "measured"]);
  });
});
