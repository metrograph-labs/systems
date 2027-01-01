import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES } from "../../cells/src/refresh.ts";
import { ageRows, labOf, LABS, labsOfPage } from "../src/lib/ages.ts";

const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));

describe("the ages of the studies", () => {
  it("names the lab of each series as the plan of the cells has it", () => {
    const plan = [...REFRESHES.map((each) => [each.exporter, `refresh-${each.round}`]), ...OWN_REFRESHES.map((each) => [each.series, each.selection])];
    expect(LABS).toEqual(Object.fromEntries(plan));
  });

  it("puts the copy that reaches its limit first on the first row", () => {
    const days = ageRows(DATA).map((row) => row.last);
    expect(days.length).toBeGreaterThan(14);
    expect(days).toEqual([...days].sort());
  });

  it("gives each row its commit, its runs of CI and a last day 30 days after its runs", () => {
    for (const row of ageRows(DATA)) {
      expect(row.commit, row.copy).toMatch(/^[0-9a-f]{40}$/);
      expect(row.runs.length, row.copy).toBeGreaterThan(0);
      for (const run of row.runs) expect(run, row.copy).toMatch(/^\d+$/);
      expect((Date.parse(row.last) - Date.parse(row.day)) / 86_400_000, row.copy).toBe(30);
    }
  });

  it("moves an older copy to the first row", () => {
    const folder = mkdtempSync(join(tmpdir(), "ages-"));
    try {
      cpSync(DATA, folder, { recursive: true });
      const { copy } = ageRows(DATA).at(-1)!;
      const data = JSON.parse(readFileSync(join(folder, copy), "utf8")) as object;
      const dated = "ranAt" in data ? { ...data, ranAt: "2026-11-01" } : { ...data, date: "2026-11-01" };
      renameSync(join(folder, copy), join(folder, `${copy}.old`));
      writeFileSync(join(folder, copy), JSON.stringify(dated));
      expect(ageRows(folder)[0]).toMatchObject({ copy, day: "2026-11-01", last: "2026-12-01" });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("gives the page of Kubernetes its two labs, and a page of history none", () => {
    expect([...labsOfPage(DATA, "results/kind")].sort()).toEqual(["refresh-kind", "refresh-pulsar"]);
    expect(labsOfPage(DATA, "results/harness")).toEqual([]);
  });

  it("has a lab for each copy of a page with a limit, and gives none for a copy that no lab writes", () => {
    expect(ageRows(DATA).filter((row) => row.lab === undefined).map((row) => row.copy)).toEqual([]);
    expect(labOf("s2-dns-2027-01-05.json")).toBeUndefined();
  });
});
