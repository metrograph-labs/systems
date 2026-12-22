import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CiRuns, Origin, Outcome, Read } from "../components/Figures.tsx";
import { cellsOf, copyNumberAt, dayOf, isFromCi, linuxOf, outcomeOf, readOf, seconds, STUDY_NAMES, workflowRunsOf, type Stat, type StudyName } from "./figures.ts";
import { fullNameOf, judgedOf } from "./study.ts";

const pageSourceOf = (name: StudyName): string => readFileSync(fileURLToPath(new URL(`../content/docs/results/${name}.mdx`, import.meta.url)), "utf8");

/** Each use of a component of Figures.tsx in a page: its name and its properties. */
const usesOf = (text: string) =>
  [...text.matchAll(/<(Read|Day|Kernel|Outcome|CiRuns|Origin) ([^>]*?) \/>/g)].map((use) => {
    const props = [...(use[2] ?? "").matchAll(/([\w-]+)=(?:"([^"]*)"|\{(\[[^}]*\])\})/g)].map(([, key, plain, list]) => [key, plain ?? (JSON.parse(list ?? "") as string[])] as const);
    return { component: use[1] ?? "", props: Object.fromEntries(props) as Readonly<Record<string, string | string[]>>, source: use[0] };
  });

/** This function gives the text of one use, as the page shows it. */
const shown = ({ component, props }: ReturnType<typeof usesOf>[number]): string => {
  const of = props["of"] as StudyName;
  if (component === "Read") return props["at"] === undefined ? readOf(of, props["cell"] ?? "", props["stat"] as Stat | undefined, props["field"] as string | undefined) : copyNumberAt(of, props["at"] as string);
  if (component === "Day") return dayOf(of);
  if (component === "Kernel") return linuxOf(of);
  if (component === "Origin") return renderToStaticMarkup(createElement(Origin, { of }));
  if (component === "CiRuns") return workflowRunsOf(of).join(", ");
  return outcomeOf(of, props["law"] as string | undefined).cells;
};

/** This function gives each time that a page can read from its copy, as text. */
const timesOf = (name: StudyName): ReadonlySet<string> => {
  const stats: readonly Stat[] = ["median", "min", "max", "low", "high"];
  const out = new Set<string>();
  for (const cell of cellsOf(name))
    for (const stat of stats) {
      try {
        out.add(readOf(name, fullNameOf(cell), stat));
      } catch {
        // this cell has no such number, or its name is not unique
      }
    }
  return out;
};

/** A time with 3 digits or more. A shorter one can be a setting of a program, for example 5 s or 0.2 s. */
const TIME = /(?<![\d.,])\d[\d,]*(?:\.\d+)? (?:µs|ms|s)\b/g;
const isLong = (time: string): boolean => time.includes(".") && time.replace(/^[0.]+|\D/g, "").length >= 3;

/** A sentence with a day, or about an earlier or a first run, is history: no refresh changes it. */
const HISTORY = /\d{4}-\d{2}-\d{2}|\b(?:first|earlier) (?:run|calibration)/;

/**
 * These typed numbers are not from the study of the page, and they are equal to a number of it by chance. The listing
 * of the router took 100.5 ms in an earlier run. The section about Pulsar on the page of Kubernetes is a second study,
 * and its records came from the same run of CI.
 */
const OTHER: Partial<Readonly<Record<StudyName, readonly string[]>>> = { topologies: ["100.5 ms"], kind: ["50258306659"] };

/** This function gives each number that a person typed in a page, and that the copy of the page gives. */
function typedIn(name: StudyName, text: string): readonly string[] {
  const times = timesOf(name);
  return text.split("\n").flatMap((line) => {
    const found: string[] = [];
    if (/^These are the .*from \d{4}-/.test(line)) found.push(dayOf(name));
    for (const run of isFromCi(name) ? workflowRunsOf(name) : []) if (line.includes(run)) found.push(run);
    for (const sentence of line.split(/(?<=\.)\s+/)) {
      if (HISTORY.test(sentence)) continue;
      found.push(...(/\b(?:[Oo]f|[Oo]f the|[Ee]ach of the) \d+ cells\b.*\bholds?\b/.exec(sentence)?.slice(0, 1) ?? []));
      found.push(...(sentence.match(TIME) ?? []).filter((time) => isLong(time) && times.has(time)));
    }
    return found.filter((each) => !(OTHER[name] ?? []).includes(each)).map((each) => `${line}: ${each}`);
  });
}

describe("the numbers of the pages", () => {
  it.each(STUDY_NAMES)("%s reads each number from its own copy", (name) => {
    const uses = usesOf(pageSourceOf(name));
    for (const use of uses) {
      expect(use.props["of"], use.source).toBe(name);
      expect(shown(use), use.source).not.toBe("");
    }
    // the day, the kernel, the runs of CI and the outcome are in each page. The first runs of stage 0 have no run of CI
    expect(new Set(uses.map((use) => use.component))).toEqual(new Set(["Read", "Day", "Kernel", "Outcome", name === "calibration" ? "Origin" : "CiRuns"]));
  });

  it.each(STUDY_NAMES)("%s has no typed number that its copy gives", (name) => {
    expect(typedIn(name, pageSourceOf(name))).toEqual([]);
  });

  it("finds a typed time, a typed run of CI, a typed day and a typed count of cells", () => {
    const median = readOf("pg", "T01.defaults.122");
    const add = (line: string): readonly string[] => typedIn("pg", `${pageSourceOf("pg")}\n${line}\n`);
    expect(add(`The socket closes at ${median}.`)).toEqual([`The socket closes at ${median}.: ${median}`]);
    expect(add(`CI started the cells in ${workflowRunsOf("pg")[0]}.`)).toHaveLength(1);
    expect(add(`These are the results of the cells, from ${dayOf("pg")}.`)).toHaveLength(1);
    expect(add("Of the 75 cells, 74 hold.")).toHaveLength(1);
    // the numbers of an earlier run stay as text, with the day of that run
    expect(add(`In the run of 2026-10-19, the socket closed at ${median}.`)).toEqual([]);
  });
});

describe("a number of a copy", () => {
  it("has the unit of its size, and keeps the seconds from 2 minutes", () => {
    expect([0.000392, 0.0104, 3.120002, 119.9, 120.26, 600.018].map(seconds)).toEqual(["392 µs", "10.4 ms", "3.12 s", "119.9 s", "120.26 s", "600.018 s"]);
  });

  it("is the median of the cell that the copy has, and the smallest or the largest of its counted runs", () => {
    for (const cell of cellsOf("pg")) {
      const { median, band } = judgedOf(cell);
      if (typeof median !== "number" || band === null || band === undefined) continue;
      expect(readOf("pg", fullNameOf(cell))).toBe(seconds(median));
      expect(readOf("pg", fullNameOf(cell), "low")).toBe(seconds(band.low));
    }
    const [low, high] = (["min", "max"] as const).map((stat) => Number.parseFloat(readOf("pg", "T01.defaults.122", stat)));
    expect(low).toBeLessThanOrEqual(high ?? 0);
  });

  it("stops the build when the copy does not have it", () => {
    expect(() => readOf("pg", "T01.none.1")).toThrow("pg: 0 cells have the name T01.none.1");
    expect(() => readOf("pg", ["T01.defaults.122", "T01.defaults.1"])).toThrow("have no one median");
    expect(() => readOf("pg", "T01.defaults.122", "stage:none")).toThrow("has no stage:none");
    expect(() => copyNumberAt("kind", "propagation/none/all/median")).toThrow("no number at propagation/none/all/median");
  });

  it("is text in the page, and the runs of CI are links", () => {
    expect(renderToStaticMarkup(createElement(Read, { of: "pg", cell: "T01.defaults.122" }))).toBe(readOf("pg", "T01.defaults.122"));
    const [run] = workflowRunsOf("pg");
    expect(renderToStaticMarkup(createElement(CiRuns, { of: "pg" }))).toBe(`<span><a href="https://github.com/metrograph-labs/systems/actions/runs/${run}">${run}</a></span>`);
  });

  it("tells where the runs operated: in the runs of CI, or on the lab machine", () => {
    const html = (of: StudyName): string => renderToStaticMarkup(createElement(Origin, { of }));
    expect(html("pg")).toContain(`the hosted runners of GitHub, in the run <span><a href="https://github.com/metrograph-labs/systems/actions/runs/${workflowRunsOf("pg")[0]}">`);
    expect(html("calibration")).toMatch(isFromCi("calibration") ? /^the hosted runners of GitHub/u : /^one lab machine$/u);
  });

  it("leaves out a void run, because a page gives the counted runs", () => {
    const [cell] = cellsOf("calibration");
    const { runs } = cell as unknown as { readonly runs: { elapsed: number | null; void: string | null }[] };
    const kept = { ...runs[0]! };
    try {
      Object.assign(runs[0]!, { elapsed: 99, void: "its keepalive timer ran 9 jiffies behind its wheel slot" });
      expect(readOf("calibration", fullNameOf(cell!), "max")).not.toBe("99 s");
      Object.assign(runs[0]!, { elapsed: 99, void: null });
      expect(readOf("calibration", fullNameOf(cell!), "max")).toBe("99 s");
    } finally {
      Object.assign(runs[0]!, kept);
    }
  });

  it("names each cell that fails after the outcome of the page", () => {
    for (const name of STUDY_NAMES) {
      const { cells, failed } = outcomeOf(name);
      const html = renderToStaticMarkup(createElement(Outcome, { of: name }));
      expect(html.startsWith(cells), name).toBe(true);
      for (const key of failed) expect(html, name).toContain(`<code>${key}</code>`);
      expect(html.includes("The cell that fails is") || html.includes("The cells that fail are"), name).toBe(failed.length > 0);
    }
  });
});
