import { existsSync, readFileSync } from "node:fs";
import { scheduleMinute } from "@mark1russell7/conventions";
import { estimatedTime, shardOf } from "@mark1russell7/kind";
import { valueIn } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { catalogs, SCHEDULED_CELLS, selectedOf, selectionOf, sourceOf } from "./all.ts";
import { KIND_CATALOG } from "./kinds.ts";
import { needsOf } from "./needs.ts";
import { KIND_SELECTIONS, OWN_REFRESH_CRON, OWN_REFRESHES, startOf, startsOf } from "./own-refresh.ts";
import { R3_CELLS } from "./r3.ts";
import { REFRESH_EPOCH, REFRESHES, ROUNDS, UNSCHEDULED } from "./refresh.ts";

/** The estimated seconds of each cell of the queue R3, from its records of 2026-12-18. */
const estimated = (
  JSON.parse(readFileSync(new URL("./refresh-cost.json", import.meta.url), "utf8")) as { readonly estimated: { readonly seconds: Readonly<Record<string, number>> } }
).estimated.seconds;

/** A job stops after 340 minutes. A shard keeps 40 minutes for its setup and its images. */
const SHARD_BUDGET = 300 * 60;

describe("the studies with a schedule of their own", () => {
  it("have a selection of their own, an exporter, and at most one study in each week of a workflow", () => {
    expect(new Set(OWN_REFRESHES.map((each) => each.selection)).size).toBe(OWN_REFRESHES.length);
    expect(new Set(OWN_REFRESHES.map((each) => each.series)).size).toBe(OWN_REFRESHES.length);
    expect(new Set(OWN_REFRESHES.map((each) => `${each.workflow} ${each.round}`)).size).toBe(OWN_REFRESHES.length);
    for (const each of OWN_REFRESHES) {
      expect(existsSync(new URL(`../../site/scripts/${each.exporter}.ts`, import.meta.url)), each.exporter).toBe(true);
      expect(REFRESHES.map((study) => study.page)).not.toContain(each.page);
    }
  });

  it("give the cells of kind from the kind catalog, on shards that fit in a job", () => {
    const all = new Set(KIND_CATALOG.map((cell) => cell.name));
    for (const each of OWN_REFRESHES.filter((study) => study.workflow === "kind.yml")) {
      const cells = KIND_SELECTIONS.get(each.selection) ?? [];
      expect(cells.map((cell) => cell.name)).toEqual(each.cells.map((cell) => cell.name));
      expect(cells.filter((cell) => !all.has(cell.name))).toEqual([]);
      // the exporter gives one copy one count of runs
      expect(new Set(cells.map((cell) => cell.runs)).size, each.selection).toBe(1);
      for (let shard = 0; shard < each.shards; shard += 1) {
        const mine = shardOf(cells, shard, each.shards);
        expect(mine.length, `${each.selection}, shard ${shard}`).toBeGreaterThan(0);
        expect(mine.reduce((sum, cell) => sum + valueIn(estimatedTime(cell), "s"), 0), `${each.selection}, shard ${shard}`).toBeLessThan(SHARD_BUDGET);
      }
    }
  });

  it("operate again after 28 days, thus inside the limit of 30 days", () => {
    expect(7 * ROUNDS).toBeLessThan(30);
    for (const each of OWN_REFRESHES) expect(each.round >= 0 && each.round < ROUNDS, each.selection).toBe(true);
  });
});

describe("the queue R3", () => {
  const study = OWN_REFRESHES.find((each) => each.selection === "refresh-r3")!;

  it("holds 121 cells, each with its own name, and no cell of the catalogs", () => {
    expect(R3_CELLS.length).toBe(121);
    expect(new Set(R3_CELLS.map((cell) => cell.name)).size).toBe(121);
    const all = new Set(catalogs().map((cell) => cell.name));
    expect(R3_CELLS.filter((cell) => all.has(cell.name))).toEqual([]);
    for (const cell of R3_CELLS) expect(cell.target.image, cell.name).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("comes from its selection only, for the runner and for the needs of a shard", () => {
    expect(sourceOf("refresh-r3")).toBe(R3_CELLS);
    expect(sourceOf("refresh-0").map((cell) => cell.name)).toEqual(catalogs().map((cell) => cell.name));
    expect(sourceOf(undefined).length).toBe(catalogs().length);
    expect(selectedOf(sourceOf("refresh-r3"), selectionOf("refresh-r3", undefined), 0, 1)).toEqual(R3_CELLS);
    expect(needsOf({ CELLS_SELECTION: "refresh-r3", CELLS_SHARD: "3/20" }, () => "").containerlab).toBe(false);
  });

  it("fits each shard inside the time of one job, with the longest cells on different shards", () => {
    expect(Object.keys(estimated).sort()).toEqual(R3_CELLS.map((cell) => cell.name).sort());
    for (let shard = 0; shard < study.shards; shard += 1) {
      const cells = selectedOf(R3_CELLS, /./, shard, study.shards);
      expect(cells.reduce((sum, cell) => sum + estimated[cell.name]!, 0), `shard ${shard}`).toBeLessThan(SHARD_BUDGET);
    }
    const seconds = R3_CELLS.map((cell) => estimated[cell.name]!);
    expect(seconds).toEqual([...seconds].sort((a, b) => b - a));
  });
});

describe("the starts of a day", () => {
  const at = (days: number): Date => new Date(Date.parse(`${REFRESH_EPOCH}T12:30:00Z`) + days * 86_400_000);

  it("are the studies of the week, each with the inputs of its workflow", () => {
    // the Thursday of round 0, and then the Thursday of each later round
    expect(startsOf(at(1))).toEqual([
      { workflow: "cells.yml", inputs: { selection: "refresh-r3", shards: "20" } },
      { workflow: "kind.yml", inputs: { only: "refresh-kind", shards: "4", minutes: "300" } },
    ]);
    expect(startsOf(at(8))).toEqual([{ workflow: "kind.yml", inputs: { only: "refresh-pulsar", shards: "1", minutes: "300" } }]);
    expect(startsOf(at(15))).toEqual([]);
    expect(startsOf(at(22))).toEqual([{ workflow: "kind.yml", inputs: { only: "refresh-mesh", shards: "4", minutes: "300" } }]);
    expect(startsOf(at(29))).toEqual(startsOf(at(1)));
  });

  it("are one study by its name in any week, and a name that is no study stops it", () => {
    for (const each of OWN_REFRESHES) expect(startsOf(at(15), each.selection)).toEqual([startOf(each)]);
    expect(startsOf(at(8), "")).toEqual(startsOf(at(8)));
    expect(() => startsOf(at(1), "refresh-2")).toThrow("no study has the selection refresh-2");
  });
});

describe("the schedule of these studies in the workflows", () => {
  const read = (name: string): string => {
    const file = new URL(`../../../.github/workflows/${name}`, import.meta.url);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  const studies = read("studies.yml");
  const waits = UNSCHEDULED.map((each) => each.page);

  it("is there when UNSCHEDULED has none of these studies, and only then", () => {
    const pages = [...new Set(OWN_REFRESHES.map((each) => each.page))];
    expect([...waits].sort()).toEqual(studies === "" ? pages.sort() : []);
  });

  it.skipIf(studies === "")("starts the plan each week, and each started workflow knows its selection and exports its copy", () => {
    expect(studies).toContain(`- cron: "${OWN_REFRESH_CRON}"`);
    expect(studies).toContain("packages/cells/src/own-refresh-cli.ts");
    expect(read("cells.yml")).toContain("|refresh-r3) ;;");
    expect(read("kind.yml")).toContain("startsWith(inputs.only, 'refresh-')");
    expect(read("kind.yml")).toContain('packages/site/scripts/refresh.ts "$SELECTION"');
  });

  it("has the minute of the rule runner-budget", () => {
    expect(OWN_REFRESH_CRON.split(" ")).toEqual([String(scheduleMinute("metrograph-labs/systems", ".github/workflows/studies.yml")), "12", "*", "*", "4"]);
  });

  it("has names that the runners know", () => {
    for (const each of OWN_REFRESHES) expect(each.workflow === "cells.yml" ? Object.hasOwn(SCHEDULED_CELLS, each.selection) : KIND_SELECTIONS.has(each.selection), each.selection).toBe(true);
  });
});
