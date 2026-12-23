// The cells of the atlas against the cells of the labs. This test reads the source of the labs, thus it is a test of the scripts.

import { describe, expect, it } from "vitest";
import { ALL } from "../../cells/src/all.ts";
import { KIND_CATALOGS } from "../../cells/src/kind-runs.ts";
import { R3_CELLS } from "../../cells/src/r3.ts";
import { DISK_TIER_KINDS } from "../../harness/src/disk.ts";
import { RIG_TERMS } from "../../harness/src/layers.ts";
import { CATALOG } from "../src/atlas/catalog.ts";
import { cellParts, faultParts } from "../src/atlas/cells.ts";
import { FAULTS } from "../src/atlas/faults.ts";
import { FAULT_SHAPES, play } from "../src/atlas/lab.ts";
import { sceneProblems, stateOf } from "../src/atlas/scene.ts";
import { storyProblems } from "../src/atlas/story.ts";
import { COPIES, KIND_CELLS, cellId, kindCellId, type Copy } from "../src/components/RunResults.tsx";
import acceptQueue from "../src/data/accept-queue-2026-11-16.json";
import faults from "../src/data/faults-2026-12-10.json";
import portRange from "../src/data/port-range-2026-12-12.json";
import recovery from "../src/data/recovery-2026-12-23.json";
import topologies from "../src/data/topologies-2026-12-12.json";
import { atlasCells, detectorOf, shapeOf, type Measured } from "./atlas-cells.ts";

// a refresh catalog has the cells of an earlier catalog again, with new predictions: the first one is the cell of the page
const KINDS = [...new Map([...Object.values(KIND_CATALOGS).flat()].reverse().map((cell) => [cell.name, cell])).values()].reverse();
const LAB = [...ALL, ...R3_CELLS];

const times = (runs: ReadonlyArray<number | null>): number[] => runs.filter((run) => run !== null);

/** The records of the harness cells by the name of the cell. A copy keeps a short name, and its plan id starts the full name. */
const records = new Map<string, Measured>();
for (const cell of faults.cells) records.set(`T01 ${cell.name}`, { decision: cell.verdict.decision, median: cell.verdict.median, runs: times(cell.runs.map((run) => run.elapsed)), href: "results/faults/" });
for (const cell of topologies.cells) records.set(`${cell.catalog} ${cell.name}`, { decision: cell.verdict.decision, median: cell.verdict.median, runs: times(cell.runs.map((run) => run.elapsed)), href: "results/topologies/" });
for (const cell of recovery.cells) records.set(cell.name, { decision: cell.decision, median: cell.median, runs: times(cell.runs.flat()), href: "results/recovery/" });
for (const cell of portRange.cells) records.set(cell.plan, { decision: cell.result.decision, median: null, runs: [], href: "results/port-range/" });
for (const cell of acceptQueue.cells) records.set(cell.id, { decision: cell.result.decision, median: null, runs: [], href: "lab/queue/" });

const copies = (Object.keys(COPIES) as Copy[]).flatMap((copy) => COPIES[copy].map((cell) => ({ copy, cell, plan: `${cell.plan ?? cell.catalog} `, end: cell.name.replace(/^(grpc-go|etcd): /, "") })));
const byId = new Map(KIND_CELLS.map((cell) => [cell.id, cell]));
const byName = new Map(KIND_CELLS.map((cell) => [cell.name, cell]));

const measured = ({ name, id }: { readonly name: string; readonly id?: string }): Measured | undefined => {
  if (id !== undefined) {
    const cell = byName.get(name) ?? byId.get(id);
    return cell === undefined ? undefined : { decision: cell.decision, median: cell.median, runs: times(cell.values), ...(cell.unit === "s" ? {} : { unit: cell.unit }), href: `results/${cell.template === "T15" ? "mesh" : "kind"}/#${kindCellId(cell)}` };
  }
  const own = records.get(name) ?? records.get(name.split(" ")[0]!.replace(/:$/, ""));
  if (own !== undefined) return own;
  const found = copies.find(({ plan, end }) => name.startsWith(plan) && name.endsWith(end));
  return found === undefined ? undefined : { decision: found.cell.decision, median: found.cell.median, runs: times(found.cell.runs.flat()), href: `results/${found.copy}/#${cellId(found.cell)}` };
};

const made = atlasCells(LAB, KINDS, measured);

/** The file has one shape or one cell on each line, thus a change of a cell is a change of one line. */
const textOfCells = `{\n  "shapes": [\n${made.shapes.map((shape) => `    ${JSON.stringify(shape)}`).join(",\n")}\n  ],\n  "cells": [\n${made.cells.map((cell) => `    ${JSON.stringify(cell)}`).join(",\n")}\n  ]\n}\n`;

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
    // the two cells of MongoDB got a new keepalive after their record, thus the record is not of these cells
    expect(lost).toMatchInlineSnapshot(`
      [
        "mongodb T01.border-off.19 blackhole, idle, keepAliveInitialDelay 258 s, below a level of the timer wheel",
        "mongodb T01.border-off.20 blackhole, idle, keepAliveInitialDelay 260 s, above a level of the timer wheel",
      ]
    `);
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
