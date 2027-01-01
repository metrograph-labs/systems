import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFreshness, failingCases, parseDataStamps, renderDataStamp } from "@mark1russell7/site-pages";
import { describe, expect, it } from "vitest";
import { dateInName, enginesOf, HOME_LAB_FILE, homeStamp, homeStampHtml, LIMIT_START, LIMIT_WORKFLOW, NOT_STAMPED, newestSeriesFile, OWN_WORKFLOW, runOf, siteDataStamps, SOCKETIO_ENGINES, stampOfPage, versionsIn, waitingPages } from "./stamps.ts";

const DATA = fileURLToPath(new URL("../data/", import.meta.url));
const RESULTS = fileURLToPath(new URL("../content/docs/results/", import.meta.url));
const stamps = siteDataStamps(DATA);

describe("the versions of a data file", () => {
  it("reads an image tag and a text", () => {
    expect(versionsIn("redis:7.4")).toEqual({ redis: "7.4" });
    expect(versionsIn("valkey/valkey:9.1")).toEqual({ valkey: "9.1" });
    expect(versionsIn("node:24.21.0-alpine")).toEqual({ node: "24.21.0" });
    expect(versionsIn("a server of grpc-go v1.84.0 and etcd v3.6.15, direct")).toEqual({ "grpc-go": "1.84.0", etcd: "3.6.15" });
    expect(versionsIn("no version")).toEqual({});
  });

  it("names both kernels of a file with two", () => {
    expect(enginesOf({ kernel: "6.17.0" })).toEqual({ kernel: "6.17.0" });
    expect(enginesOf({ kernel: "6.17.0 and 7.0.0" })).toEqual({ "runner-1/kernel": "6.17.0", "runner-2/kernel": "7.0.0" });
    expect(enginesOf({ kubernetes: "v1.37.0", kind: "v0.33.0" })).toEqual({ kubernetes: "1.37.0", kind: "0.33.0" });
  });

  it("reads a date in a name, and refuses a name with none", () => {
    expect(dateInName("s2-2026-10-26.json")).toBe("2026-10-26");
    expect(() => dateInName("cells.json")).toThrow("no date");
  });

  it("gives a run the commit of its code if the file names it", () => {
    const folder = mkdtempSync(join(tmpdir(), "stamps-"));
    try {
      const commit = "c".repeat(40);
      writeFileSync(join(folder, "new-2026-11-20.json"), JSON.stringify({ ranAt: "2026-11-20", target: "redis:7.4", commit }));
      writeFileSync(join(folder, "old-2026-10-17.json"), JSON.stringify({ ranAt: "2026-10-17", target: "redis:7.4" }));
      expect(runOf(folder, { file: "new-2026-11-20.json", method: "data file" }).commit).toBe(commit);
      expect(runOf(folder, { file: "old-2026-10-17.json", method: "data file" })).not.toHaveProperty("commit");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("takes the newest file of the series by its date", () => {
    expect(newestSeriesFile(["s2-z-2026-10-26.json", "s2-a-2026-11-04.json", "t15-2026-12-01.json"])).toBe("s2-a-2026-11-04.json");
    expect(() => newestSeriesFile(["t15-2026-12-01.json"])).toThrow("series s2");
  });
});

describe("the stamps of the site", () => {
  it("is a file that the gate reads with no fault", () => {
    expect(parseDataStamps(stamps)).toMatchObject({ ok: true });
  });

  it("gives each stamp the field study, a date and a version", () => {
    for (const page of stamps.pages) {
      expect(page.study).toBe(true);
      for (const run of page.runs) {
        expect(run.date).toMatch(/^\d{4}-\d{2}-\d{2}/);
        expect(Object.keys(run.engines).length).toBeGreaterThan(0);
      }
    }
  });

  it("gives a date that is the date in the name of each file", () => {
    for (const run of stamps.pages.flatMap((page) => page.runs)) expect(run.date.slice(0, 10)).toBe(dateInName(run.id));
  });

  it("stamps each page of results, or names its reason, or waits for the first copy of its cells", () => {
    const pages = readdirSync(RESULTS).map((name) => `results/${name.replace(/\.mdx$/, "")}`);
    const stamped = new Set(stamps.pages.map((page) => page.page.replace(/\/index\.html$/, "")));
    const waiting = new Set(waitingPages(DATA).map((page) => page.replace(/\/index\.html$/, "")));
    expect(pages.filter((page) => !stamped.has(page) && NOT_STAMPED[page] === undefined && !waiting.has(page))).toEqual([]);
    expect(Object.keys(NOT_STAMPED).filter((page) => stamped.has(page))).toEqual([]);
  });

  it("stamps the home page with the data file that its lab reads", () => {
    const runs = readFileSync(fileURLToPath(new URL("./detection-runs.ts", import.meta.url)), "utf8");
    expect(runs).toContain(`"../data/${HOME_LAB_FILE}"`);
    expect(stamps.pages.map((page) => page.page)).toContain("index.html");
    expect(homeStamp(DATA).runs.map((run) => run.id)).toEqual([HOME_LAB_FILE]);
    // a round of the refresh operates these runs again, thus the home page and the lab have the limit of their study
    for (const id of ["index.html", "lab/detection/index.html"]) expect(stamps.pages.find((page) => page.page === id), id).toMatchObject({ limit: { days: 30 } });
    expect(renderDataStamp(homeStamp(DATA))).toContain("The age limit of this data");
  });

  it("names only the lab on the home page, which also shows other studies", () => {
    expect(homeStampHtml(DATA)).toContain("The runs of this lab are a study of redis 7.4");
    expect(homeStampHtml(DATA)).not.toContain("this page");
  });

  it("gives a page of the lab machine its limit with the first copy of its study from a runner", () => {
    const folder = mkdtempSync(join(tmpdir(), "stamps-"));
    const ageOf = (id: string) => stampOfPage(folder, id);
    try {
      cpSync(DATA, folder, { recursive: true });
      for (const name of readdirSync(folder).filter((each) => /^(?:calibration|memory|egress|socketio)-/.test(each))) rmSync(join(folder, name));
      const faults = JSON.parse(readFileSync(join(folder, HOME_LAB_FILE), "utf8")) as { cells: object[] };
      const write = (cells: object[]): void => writeFileSync(join(folder, HOME_LAB_FILE), JSON.stringify({ ...faults, cells }));
      write(faults.cells.map((cell) => ({ ...cell, timers: undefined })));
      expect(waitingPages(folder)).toEqual(["results/calibration/index.html", "results/timers/index.html", "lab/memory/index.html", "lab/egress/index.html", "results/socketio/index.html"]);
      // a page with no copy shows no measured value, thus it has no stamp
      for (const id of ["lab/memory", "lab/egress", "results/socketio"]) expect(ageOf(id), id).toBeUndefined();
      for (const id of ["results/calibration", "results/timers"]) expect(ageOf(id), id).toMatchObject({ runs: [{ id: "harness-2026-10-13.json" }], noLimit: {} });

      write(faults.cells.map((cell) => ({ ...cell, timers: { firings: 1 } })));
      for (const day of ["2027-01-06", "2027-02-03"]) writeFileSync(join(folder, `calibration-${day}.json`), JSON.stringify({ ranAt: day, target: "redis:7.4", kernel: "7.0.0" }));
      for (const day of ["2026-12-30", "2027-01-27"]) writeFileSync(join(folder, `memory-${day}.json`), JSON.stringify({ ranAt: day, kernel: "7.0.0" }));
      expect(waitingPages(folder)).toEqual(["lab/egress/index.html", "results/socketio/index.html"]);
      writeFileSync(join(folder, "egress-2027-01-06.json"), JSON.stringify({ ranAt: "2027-01-06", kernel: "7.0.0" }));
      writeFileSync(join(folder, "socketio-2027-01-13.json"), JSON.stringify({ ranAt: "2027-01-13", kernel: "7.0.0" }));
      expect(waitingPages(folder)).toEqual([]);
      expect(ageOf("results/socketio")).toMatchObject({ runs: [{ id: "socketio-2027-01-13.json", engines: { kernel: "7.0.0", ...SOCKETIO_ENGINES } }], limit: { days: 30 } });
      expect(ageOf("lab/egress")).toMatchObject({ runs: [{ id: "egress-2027-01-06.json", engines: { kernel: "7.0.0" } }], limit: { days: 30 } });
      expect(ageOf("lab/memory")).toMatchObject({ runs: [{ id: "memory-2027-01-27.json", engines: { kernel: "7.0.0" } }], limit: { days: 30 } });
      expect(ageOf("results/calibration")).toMatchObject({ runs: [{ id: "calibration-2027-02-03.json" }], limit: { days: 30 } });
      expect(ageOf("results/timers")).toMatchObject({ runs: [{ id: HOME_LAB_FILE }], limit: { days: 30 } });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("gives the page of the timers the limit of the network failures, because the copy of the site has the firings", () => {
    // without the firings, the page goes back to the runs of the lab machine, which have no limit
    const stamp = stamps.pages.find((page) => page.page === "results/timers/index.html");
    expect(stamp).toMatchObject({ runs: [{ id: HOME_LAB_FILE }], limit: { days: 30 } });
    expect(waitingPages(DATA)).not.toContain("results/timers/index.html");
  });

  it("gives the page of Socket.IO the versions that the subject pins", () => {
    const { dependencies } = JSON.parse(readFileSync(new URL("../../../cells/targets/socketio/package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
    expect(dependencies).toMatchObject(SOCKETIO_ENGINES);
  });

  it("names the study of a page in plain words", () => {
    const stamp = stampOfPage(DATA, "results/faults");
    expect(stamp === undefined ? "" : renderDataStamp(stamp)).toContain("The measured numbers of this page are a study of redis 7.4 and kernel 7.0.0.");
    expect(stampOfPage(DATA, "thesis")).toBeUndefined();
  });

  it("leaves out a version of four parts, which the gate does not read", () => {
    const engines = stampOfPage(DATA, "results/pg")?.runs[0]?.engines;
    expect(engines).toMatchObject({ postgres: "17.11", pgjdbc: "42.7.13" });
    expect(Object.keys(engines ?? {})).not.toContain("Temurin");
  });

  it("gives the page of Kubernetes its first file and its newest file", () => {
    const names = stampOfPage(DATA, "results/kind")?.runs.map((run) => run.id);
    expect(names).toEqual([expect.stringMatching(/^kind-\d{4}-\d{2}-\d{2}\.json$/), newestSeriesFile(readdirSync(DATA))]);
  });

  it("fails the gate of the deployment for each page with a limit, one day after 30 days, and names the page", () => {
    const limited = stamps.pages.filter((page) => page.limit !== undefined);
    expect(limited.length).toBeGreaterThan(10);
    const DAY = 86_400_000;
    const starts = Date.parse(LIMIT_START);
    // the largest gap of the two schedules, which the gate reads from the workflow files
    const options = { times: [], schedules: { [LIMIT_WORKFLOW]: 7, [OWN_WORKFLOW]: 7 } };
    const faultsAt = (at: number, page: string): readonly string[] => checkFreshness(stamps, { ...options, now: new Date(at).toISOString() }).faults.filter((fault) => fault.startsWith(`${page}: `));
    for (const page of limited) {
      const oldest = Math.min(...page.runs.map((run) => Date.parse(run.date)));
      expect(faultsAt(Math.max(starts, oldest + 29 * DAY), page.page), `${page.page} inside its limit`).toEqual([]);
      expect(faultsAt(Math.max(starts, oldest + 31 * DAY), page.page), `${page.page} after its limit`).not.toEqual([]);
    }
    const cases = failingCases(stamps, { ...options, now: new Date(Math.max(starts, ...limited.flatMap((page) => page.runs.map((run) => Date.parse(run.date))))).toISOString() });
    for (const page of limited) expect(cases.find((each) => each.page === page.page)?.fault, page.page).toContain("30");
  });

  it("says the period of the CI ledger on its page, as the data has it", () => {
    const ats = ["cells.json", "kind.json"].flatMap((name) => (JSON.parse(readFileSync(`${DATA}ci/${name}`, "utf8")) as { runs: { at: string }[] }).runs.map((run) => run.at.slice(0, 10)));
    const first = [...ats].sort().at(0) ?? "";
    const last = [...ats].sort().at(-1) ?? "";
    expect(readFileSync(`${RESULTS}ci.mdx`, "utf8")).toContain(`from ${first} to ${last}`);
  });
});
