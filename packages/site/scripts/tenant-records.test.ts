import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Measured } from "../../harness/src/index.ts";
import { ladderCell, RUNGS } from "../../cells/src/ladder.ts";
import { RECOVERY_CELLS, RECOVERY_SIZE_CELLS } from "../../cells/src/recovery.ts";
import { loadRecords, loadVerdictOf } from "../../cells/src/tenant-ladder.ts";
import { readOf } from "./flip.ts";
import type { CellRecord, Summary } from "./judged.ts";
import type { Found } from "./records.ts";
import { commitOfDrills, drillEntries, nightOf, processorsOf, sizeEntries } from "./tenant-records.ts";

const COMMIT = "a".repeat(40);
const SCRIPT = fileURLToPath(new URL("tenants.ts", import.meta.url));

/** This function gives the entry of the cell of a rung, with no raw run. */
const entryOf = (tenants: number, over: Partial<CellRecord> = {}): readonly [string, Found<CellRecord, Summary>] => {
  const cell = ladderCell(RUNGS.find((rung) => rung.tenants === tenants)!);
  const record = { cell, code: { commit: COMMIT, dirty: false }, manifests: [], runs: [], at: { started: "2026-12-20T06:00:00.000Z", ended: `2026-12-20T07:00:0${String(tenants).length}.000Z` }, ...over };
  return [cell.name, { record, summary: { name: cell.name } as Summary, first: null }];
};

const each = (tenants: readonly number[] = RUNGS.map((rung) => rung.tenants)) => new Map(tenants.map((count) => entryOf(count)));

/** This reader gives 11 runs with no failed arrival for each cell. Each reply comes after 1 ms. */
const clean = () => ({ measured: Array.from({ length: 11 }, () => ({ void: null, load: { planned: 6_000, unsent: 0, unfinished: 0, latency: Array.from({ length: 6_000 }, () => 1), service: [], lag: [], censored: [] } }) as unknown as Measured) });

describe("the commit of the drills", () => {
  const code = (commit: string, dirty = false) => ({ code: { commit, dirty } });

  it("is the given commit, or the one commit of the records", () => {
    expect(commitOfDrills([{ cell: "old" }], "abc")).toBe("abc");
    expect(commitOfDrills([code(COMMIT), code(COMMIT)])).toBe(COMMIT);
  });

  it("stops at records with no commit, with two commits and from a checkout with changes", () => {
    expect(() => commitOfDrills([{ cell: "old" }])).toThrow("the records name no commit");
    expect(() => commitOfDrills([code(COMMIT), code("b".repeat(40))])).toThrow("the records disagree on the commit of the code");
    expect(() => commitOfDrills([code(COMMIT, true)])).toThrow("the checkout has changes to tracked files");
  });
});

describe("the night of some folders", () => {
  it("has the runs of each rung, the commit and the time of the last record", () => {
    const night = nightOf(each(), clean);
    expect([...night.runs.keys()]).toEqual([1, 10, 100, 1_000]);
    expect(night).toMatchObject({ commit: COMMIT, at: "2026-12-20T07:00:04.000Z", problems: [] });
    expect(loadVerdictOf(loadRecords(night.runs, night.commit, night.at), { now: night.at })).toMatchObject({ failed: false, held: "1000" });
  });

  it("names a rung with no record, and the ladder is not held", () => {
    const night = nightOf(each([1, 10, 1_000]), clean);
    expect(night.problems).toEqual([`no record: ${ladderCell(RUNGS[2]!).name}`]);
    expect(loadVerdictOf(loadRecords(night.runs, night.commit, night.at), { now: night.at })).toMatchObject({ failed: true, next: "100" });
  });

  it("names a record of a checkout with changes", () => {
    const night = nightOf(new Map([...each([1, 10, 100]), entryOf(1_000, { code: { commit: COMMIT, dirty: true } })]), clean);
    expect(night.problems).toHaveLength(1);
    expect(night.problems[0]).toMatch(/^not a record: LADDER\.1000, /);
  });

  it("stops when the records are of two commits, or when no folder has a rung", () => {
    const two = new Map([...each([1, 10, 100]), entryOf(1_000, { code: { commit: "b".repeat(40), dirty: false } })]);
    expect(() => nightOf(two, clean)).toThrow("the records disagree on the commit of the night");
    expect(() => nightOf(new Map(), clean)).toThrow("the folders have no record of a rung: no record: LADDER.1, ");
  });

  it("has the processor of the last folder with the cell of each rung", () => {
    const top = mkdtempSync(join(tmpdir(), "tenant-processors-"));
    try {
      const folderOf = (name: string, tenants: readonly number[], runner?: string): string => {
        const folder = join(top, name);
        mkdirSync(folder);
        writeFileSync(join(folder, "summary.ndjson"), tenants.map((count) => `${JSON.stringify({ name: ladderCell(RUNGS.find((rung) => rung.tenants === count)!).name })}\n`).join(""));
        if (runner !== undefined) writeFileSync(join(folder, "runner.txt"), runner);
        return folder;
      };
      const folders = [folderOf("a", [1, 10], "cpus: 4\ncpu: Model A\nmemory: 1\n"), folderOf("b", [100]), folderOf("c", [10], "cpu: Model B\n")];
      expect([...processorsOf(folders)]).toEqual([[1, "Model A"], [10, "Model B"]]);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  it("stops when a drill has no record", () => {
    expect(() => drillEntries(new Map())).toThrow("the folders have no record of RD.1 ");
  });

  it("gives the drill of 8 GB when the folders have it, and no error when they do not", () => {
    const drills = new Map([...RECOVERY_CELLS, ...RECOVERY_SIZE_CELLS].map((cell) => [cell.name, { record: { cell }, summary: { name: cell.name }, first: null } as unknown as Found<CellRecord, Summary>]));
    expect(sizeEntries(drills).map(({ record }) => record.cell.name.split(" ")[0])).toEqual(["RD.8000.restore"]);
    // the ladder reads the drills of its rungs only
    expect(drillEntries(drills).map(({ record }) => record.cell.name)).toEqual(RECOVERY_CELLS.map((cell) => cell.name));
    expect(sizeEntries(new Map())).toEqual([]);
  });
});

describe("the script of the gate", () => {
  it("exits with 1 for a folder with no rung, and for a release with no age", () => {
    const folder = mkdtempSync(join(tmpdir(), "tenants-"));
    try {
      writeFileSync(join(folder, "summary.ndjson"), "");
      const none = readOf(SCRIPT, [folder]);
      expect(none.status).toBe(1);
      expect(none.output).toContain("the folders have no record of a rung");
      const ageless = readOf(SCRIPT, ["--drills", folder, folder]);
      expect(ageless.status).toBe(1);
      expect(ageless.output).toContain("the gate of a release needs --max-age-days <n>");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
