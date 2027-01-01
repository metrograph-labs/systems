import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OWN_REFRESHES } from "../../cells/src/own-refresh.ts";
import { REFRESHES, UNSCHEDULED } from "../../cells/src/refresh.ts";
import { siteDataStamps, waitingPages } from "../src/lib/stamps.ts";
import { changedFiles, snapshot } from "./copies.ts";
import { secondsIn, start, type Host } from "./refresh.ts";

const DATA = fileURLToPath(new URL("../src/data/", import.meta.url));
const PAGE = fileURLToPath(new URL("../src/content/docs/results/refresh.mdx", import.meta.url));

const waits = new Set(UNSCHEDULED.map((each) => each.page));
/** The studies with a schedule of their own in a workflow. */
const own = OWN_REFRESHES.filter((each) => !waits.has(each.page));

/** The seconds of each cell in the original runs of the studies, and the estimate of a cell that no round has operated. */
const cost = JSON.parse(readFileSync(new URL("../../cells/src/refresh-cost.json", import.meta.url), "utf8")) as {
  readonly seconds: Readonly<Record<string, number>>;
  readonly planned: { readonly seconds: Readonly<Record<string, number>> };
};
/** The link from the page of the refresh to the page of a study. A page outside the results needs its whole folder. */
const linkOf = (page: string): string => {
  const [area = "", name = ""] = page.split("/");
  return area === "results" ? `[${name}](../${name}/)` : `[${name}](../../${area}/${name}/)`;
};
const costOf = (name: string): number | undefined => cost.seconds[name] ?? cost.planned.seconds[name];

describe("the refresh of the studies", () => {
  it("gives each page with a limit one round or a schedule of its own, or says what it needs first", () => {
    const limited = siteDataStamps(DATA)
      .pages.filter((page) => "limit" in page && page.limit !== undefined)
      .map((page) => page.page);
    // a study can show on more pages than its own. The first copy of a study from a runner gives its page the limit
    const waiting = waitingPages(DATA);
    const rounds = REFRESHES.flatMap((each) => [each.page, ...(each.also ?? [])]);
    expect(waiting.filter((page) => !rounds.includes(page))).toEqual([]);
    // the page of Kubernetes has two studies with a schedule of their own
    const planned = [...rounds.filter((page) => !waiting.includes(page)), ...UNSCHEDULED.map((each) => each.page), ...new Set(own.map((each) => each.page))];
    expect(new Set(planned)).toEqual(new Set(limited));
    expect(planned.length).toBe(limited.length);
  });

  it("shows each round on its page with its studies and its runner hours, from the plan", () => {
    const text = readFileSync(PAGE, "utf8");
    for (const round of new Set(REFRESHES.map((each) => each.round))) {
      const studies = REFRESHES.filter((each) => each.round === round);
      // a cell with no measure gets the mean of the measured cells of its study
      const seconds = studies.reduce((sum, study) => {
        const measured = study.cells.flatMap((cell) => costOf(cell.name) ?? []);
        const mean = measured.reduce((all, each) => all + each, 0) / measured.length;
        return sum + study.cells.reduce((all, cell) => all + (costOf(cell.name) ?? mean), 0);
      }, 0);
      const names = studies.map((each) => linkOf(each.page));
      expect(text).toContain(`| ${round} | ${names.join(", ")} | ${Math.round(seconds / 3600)} |`);
    }
    for (const each of own) expect(text, each.selection).toContain(`| \`${each.selection}\` | [${each.page.split("/")[1]}](../${each.page.split("/")[1]}/) | ${each.round} | ${each.shards} |`);
    for (const each of UNSCHEDULED) expect(text, each.page).toContain(each.page === "index.html" ? "the home page" : `/${each.page.split("/")[1]}/)`);
  });
});

describe("the script of the job export", () => {
  const ENV = { GITHUB_RUN_ID: "77" };
  /** This function starts the script with programs that record their calls. */
  const started = (selection: string, { failed = [] as readonly string[], stops = false } = {}) => {
    const calls: string[] = [];
    let text = "";
    const host: Host = {
      copies: (exporters) => (calls.push(`copies ${exporters.join(" ")}`), { copies: ["a.json"], failed }),
      seconds: (out, runs, folders) => {
        calls.push(`seconds ${[out, ...runs, ...folders].join(" ")}`);
        if (stops) throw new Error("a study with a part of its cells");
      },
    };
    const code = start([selection, "out", "cells-0", "cells-1"], ENV, host, (each) => (text += each));
    return { calls, code, text };
  };

  it("writes the seconds of the new cells of a round after its copies, from all the shards", () => {
    const { calls, code } = started("refresh-0");
    expect(calls).toEqual(["copies mongodb faults calibration egress", "seconds out 77 cells-0 cells-1"]);
    expect(code).toBe(0);
  });

  it("writes no seconds for a study with a schedule of its own", () => {
    for (const each of OWN_REFRESHES) expect(started(each.selection).calls, each.selection).toHaveLength(1);
  });

  it("exits with 1 when an exporter or the seconds stop, and names which one", () => {
    expect(started("refresh-0", { stops: true })).toMatchObject({ code: 1, text: expect.stringContaining("no measured seconds") });
    expect(started("refresh-0", { failed: ["faults"] })).toMatchObject({ code: 1, text: expect.stringContaining("no new copy for results/faults") });
    expect(() => started("refresh-9")).toThrow("has no study");
    expect(start(["refresh-0"], ENV, { copies: () => ({ copies: [], failed: [] }), seconds: () => {} }, () => {})).toBe(2);
  });

  it("starts the real script of the seconds, which writes no file for a cell with measured seconds", () => {
    const folder = mkdtempSync(join(tmpdir(), "site-seconds-"));
    try {
      writeFileSync(join(folder, "summary.ndjson"), "");
      writeFileSync(join(folder, "runner.txt"), "kernel: 7.0.0-1\nCONFIG_HZ: CONFIG_HZ=1000\n");
      const before = readdirSync(folder);
      // a wrong word for the step exits with 2, and then the start throws
      secondsIn(folder, ["77"], [folder]);
      expect(readdirSync(folder)).toEqual(before);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the copies of a refresh", () => {
  it("copies a new file and a file that a copy overwrote, and not a file that stayed the same", () => {
    const folder = mkdtempSync(join(tmpdir(), "site-refresh-"));
    try {
      writeFileSync(join(folder, "kept.json"), "{}\n");
      writeFileSync(join(folder, "kind-2026-11-08.json"), '{"round":1}\n');
      writeFileSync(join(folder, "notes.txt"), "a");
      const before = snapshot(folder);
      // a second round on the same day overwrites the copy of the first round
      writeFileSync(join(folder, "kind-2026-11-08.json"), '{"round":2}\n');
      writeFileSync(join(folder, "pg-2026-11-08.json"), "{}\n");
      writeFileSync(join(folder, "notes.txt"), "b");
      expect(changedFiles(before, snapshot(folder)).sort()).toEqual(["kind-2026-11-08.json", "pg-2026-11-08.json"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
