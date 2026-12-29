import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CiRuns, Count, Origin, Outcome, Read } from "../components/Figures.tsx";
import { cellsOf, copyNumberAt, countOf, dayOf, isFromCi, linuxOf, outcomeOf, readOf, seconds, STUDY_NAMES, workflowRunsOf, type Counted, type PageName, type Stat, type StudyName } from "./figures.ts";
import { fullNameOf, judgedOf } from "./study.ts";

const textOf = (page: string): string => readFileSync(fileURLToPath(new URL(`../content/docs/${page}.mdx`, import.meta.url)), "utf8");
const pageSourceOf = (name: PageName): string => textOf(`results/${name}`);

/** The start of the section about Pulsar on the page of Kubernetes. The section ends at the next heading. */
const PULSAR = "### A lost owner of a topic (Pulsar)\n";
const [beforePulsar = "", fromPulsar = ""] = pageSourceOf("kind").split(PULSAR);
const pulsarSection = fromPulsar.split(/^#/m)[0] ?? "";

/**
 * This is each text that shows a copy, with the study of the copy. A page can show the copy of a second study in a section.
 * The home page, the page of the timers and the page of the detection have no figures, but they show the copy of the faults.
 */
const TEXTS: readonly (readonly [text: string, of: StudyName, source: string])[] = [
  ...STUDY_NAMES.filter((name) => name !== "kind").map((name) => [`results/${name}`, name, pageSourceOf(name)] as const),
  ["results/kind", "kind", beforePulsar + fromPulsar.slice(pulsarSection.length)],
  ["results/kind, the section of Pulsar", "pulsar", pulsarSection],
  ["results/recovery", "recovery", textOf("results/recovery")],
  ["results/timers", "faults", textOf("results/timers")],
  ["lab/detection", "faults", textOf("lab/detection")],
  ["index", "faults", textOf("index")],
];

/** Each use of a component of Figures.tsx in a page: its name and its properties. */
const usesOf = (text: string) =>
  [...text.matchAll(/<(Read|Count|Day|Kernel|Outcome|CiRuns|Origin) ([^>]*?) \/>/g)].map((use) => {
    const props = [...(use[2] ?? "").matchAll(/([\w-]+)=(?:"([^"]*)"|\{(\[[^}]*\])\})/g)].map(([, key, plain, list]) => [key, plain ?? (JSON.parse(list ?? "") as string[])] as const);
    return { component: use[1] ?? "", props: Object.fromEntries(props) as Readonly<Record<string, string | string[]>>, source: use[0] };
  });

/** This function gives the text of one use, as the page shows it. */
const shown = ({ component, props }: ReturnType<typeof usesOf>[number]): string => {
  const of = props["of"] as StudyName;
  if (component === "Read") return props["at"] === undefined ? readOf(of, props["cell"] ?? "", props["stat"] as Stat | undefined, props["field"] as string | undefined) : copyNumberAt(of, props["at"] as string);
  if (component === "Count") return String(countOf(of, props["what"] as Counted));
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

/** A time with 3 digits or more. A shorter one can be a setting of a program, for example 5 s, 0.2 s or 300 s. */
const TIME = /(?<![\d.,])\d[\d,]*(?:\.\d+)? (?:µs|ms|s)\b/g;
const isLong = (time: string): boolean => {
  const digits = time.replace(/^[0.]+|[^\d.]/g, "");
  return (digits.includes(".") ? digits.replace(".", "") : digits.replace(/0+$/, "")).length >= 3;
};

/** The text of a count: "11 runs", "11 counted runs", "run 1 of 11", "2 of the 11 runs" and "the 121 compiled cells". */
const COUNTS: Readonly<Record<Counted, RegExp>> = {
  runs: /(?<![\d.,])(\d+)(?: counted)? runs?\b|\bruns? (?:\d+ )?of (?:the )?(\d+)\b/g,
  cells: /(?<![\d.,])(\d+)(?: compiled| counted)? (?:cells|drills)\b/g,
};

/** A sentence with a day, or about an earlier or a first run, is history: no refresh changes it. */
const HISTORY = /\d{4}-\d{2}-\d{2}|\b(?:first|earlier) (?:run|calibration)/;

/**
 * These parts of a text have a number that is not from the study, and it is equal to a number of the copy by chance. The
 * listing of the router took 100.5 ms in an earlier run. PostgreSQL has a setting of 128 s. The chance of PR.7 is a calculation for 4 runs.
 */
const OTHER: Partial<Readonly<Record<StudyName, readonly string[]>>> = {
  topologies: ["100.5 ms"],
  pg: ["At 128 s, the connect timer of PgBouncer"],
  "port-range": ["a read of 4 runs holds PR.7 with a chance of 0.46"],
};

/** This function gives each number that a person typed in a text, and that the copy of its study gives. */
function typedIn(name: StudyName, source: string): readonly string[] {
  const times = timesOf(name);
  const text = (OTHER[name] ?? []).reduce((rest, part) => rest.replaceAll(part, ""), source);
  return text.split("\n").flatMap((line) => {
    const found: string[] = [];
    if (/^These are the .*from \d{4}-/.test(line)) found.push(dayOf(name));
    for (const run of isFromCi(name) ? workflowRunsOf(name) : []) if (line.includes(run)) found.push(run);
    for (const sentence of line.split(/(?<=\.)\s+/)) {
      if (HISTORY.test(sentence)) continue;
      found.push(...(/\b(?:[Oo]f|[Oo]f the|[Ee]ach of the) \d+ cells\b.*\bholds?\b/.exec(sentence)?.slice(0, 1) ?? []));
      found.push(...(sentence.match(TIME) ?? []).filter((time) => isLong(time) && times.has(time)));
      for (const what of ["runs", "cells"] as const)
        for (const [typed, ...groups] of sentence.matchAll(COUNTS[what])) if (groups.some((n) => n !== undefined && Number(n) === countOf(name, what))) found.push(typed);
    }
    return found.map((each) => `${line}: ${each}`);
  });
}

describe("the numbers of the pages", () => {
  it.each(STUDY_NAMES)("%s reads each number from its own copy", (name) => {
    const uses = usesOf(pageSourceOf(name));
    for (const use of uses) {
      expect(name === "kind" ? ["kind", "pulsar"] : [name], use.source).toContain(use.props["of"]);
      expect(shown(use), use.source).not.toBe("");
    }
    // the day, the kernel, the runs of CI and the outcome are in each page. The first runs of stage 0 have no run of CI
    expect(new Set(uses.map((use) => use.component).filter((each) => each !== "Count"))).toEqual(new Set(["Read", "Day", "Kernel", "Outcome", name === "calibration" ? "Origin" : "CiRuns"]));
  });

  it.each(TEXTS)("%s has no typed number that the copy of %s gives", (_, name, source) => {
    expect(source).not.toBe("");
    expect(typedIn(name, source)).toEqual([]);
  });

  it("reads the section of Pulsar and the outcome of the drills from their own copies", () => {
    const ofPage = (text: string): ReadonlySet<unknown> => new Set(usesOf(text).map((use) => use.props["of"]));
    expect(ofPage(pulsarSection)).toEqual(new Set(["pulsar"]));
    const drills = usesOf(textOf("results/recovery"));
    expect(drills.map((use) => use.component)).toEqual(["Day", "Outcome"]);
    for (const use of drills) expect(shown(use), use.source).not.toBe("");
  });

  it("finds a typed time, a typed run of CI, a typed day and a typed count", () => {
    const median = readOf("pg", "T01.defaults.122");
    const add = (line: string): readonly string[] => typedIn("pg", `${pageSourceOf("pg")}\n${line}\n`);
    expect(add(`The socket closes at ${median}.`)).toEqual([`The socket closes at ${median}.: ${median}`]);
    expect(add(`CI started the cells in ${workflowRunsOf("pg")[0]}.`)).toHaveLength(1);
    expect(add(`These are the results of the cells, from ${dayOf("pg")}.`)).toHaveLength(1);
    const [cells, runs] = [countOf("pg", "cells"), countOf("pg", "runs")];
    expect(add(`Of the ${cells} cells, ${cells - 1} hold.`)).not.toEqual([]);
    expect(add(`Each cell has ${runs} runs in 2 fresh environments.`)).toEqual([`Each cell has ${runs} runs in 2 fresh environments.: ${runs} runs`]);
    expect(add(`In run 3 of ${runs}, the client was late.`)).toHaveLength(1);
    expect(add(`CI started the ${cells} cells.`)).toHaveLength(1);
    expect(add(`Each cell has ${runs + 1} runs, and ${cells - 1} cells have a proxy.`)).toEqual([]);
    // the numbers of an earlier run stay as text, with the day of that run
    expect(add(`In the run of 2026-10-19, the socket closed at ${median}.`)).toEqual([]);
  });
});

describe("a number of a copy", () => {
  it("is the count of the cells and of the runs of each cell", () => {
    expect(countOf("pg", "cells")).toBe(cellsOf("pg").length);
    // the copy of the drills has no count of runs of its own, thus the cells give it
    expect(countOf("recovery", "runs")).toBe(4);
    expect(renderToStaticMarkup(createElement(Count, { of: "r3", what: "runs" }))).toBe(String(countOf("r3", "runs")));
  });

  it("tells the outcome of a study of one cell in the singular", () => {
    const { cells, runs } = outcomeOf("pulsar", "the catalog");
    expect(cells).toMatch(/^The cell (?:holds against the prediction of the catalog|fails|is a |extends )/);
    expect(runs).toMatch(/^The cell has \d+ counted runs, and /);
  });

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
