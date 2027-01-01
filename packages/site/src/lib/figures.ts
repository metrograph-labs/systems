/**
 * The figures of the copies, as text. A page of results reads each number of its study from the copy that it shows.
 * These are the median of a cell, the day and the runs of CI. They are also the count of the cells, of their runs and of each decision. A refresh moves the number
 * with the copy, thus a person types no number of a run. `components/Figures.tsx` puts these texts in a page.
 *
 * A sentence about an earlier run keeps its numbers as text, with the date of that run: it is history, and no refresh
 * changes it. The test of this file refuses a typed number that is a time or a count of the current copy.
 */
import faults from "../data/faults-2026-12-10.json";
import grpc from "../data/grpc-2026-12-07.json";
import http from "../data/http-2026-12-25.json";
import kind from "../data/kind-2026-12-18.json";
import mongodb from "../data/mongodb-2026-12-10.json";
import pg from "../data/pg-2026-12-26.json";
import portRange from "../data/port-range-2026-12-26.json";
import r3 from "../data/r3-2026-12-18.json";
import rabbitmq from "../data/rabbitmq-2026-12-26.json";
import recovery from "../data/recovery-2026-12-23.json";
import pulsar from "../data/s2-pulsar-2026-12-18.json";
import sentinel from "../data/sentinel-2026-12-25.json";
import t15 from "../data/t15-2027-01-01.json";
import topologies from "../data/topologies-2026-12-25.json";
import { count, duration } from "./format.ts";
import { STAGE_0 } from "./stage0.ts";
import { fullNameOf, judgedOf, type StudyCell } from "./study.ts";

/** This is a copy of a study that a refresh writes again. */
interface Study {
  readonly ranAt: string;
  readonly kernel: string;
  readonly hz: number;
  /** These are the ids of the runs of CI that gave the records of the copy. */
  readonly workflowRuns?: readonly string[];
  /** This is the count of the runs that the plan gives each cell. */
  readonly runs?: number;
  readonly cells: readonly StudyCell[];
}

/** The copy of the recovery drills has other names for its day, its kernel and its run of CI. */
const DRILLS = { ranAt: recovery.date, ...recovery.runner, workflowRuns: [String(recovery.workflow)], cells: recovery.cells };

/** The copies of the studies that a refresh writes again, by the name of their page. */
const PAGES = { faults, topologies, sentinel, http, mongodb, pg, rabbitmq, grpc, kind, mesh: t15, r3, "port-range": portRange, calibration: STAGE_0 } as unknown as Readonly<Record<PageName, Study>>;

/**
 * These copies are not the study of a page of figures. The study of Pulsar is one section of the page of Kubernetes. The page of
 * the recovery drills shows its rungs and its times with components of its own.
 */
const OTHERS = { pulsar, recovery: DRILLS } as unknown as Readonly<Record<OtherName, Study>>;

const STUDIES: Readonly<Record<StudyName, Study>> = { ...PAGES, ...OTHERS };

/** The name of a page whose study a refresh writes again. */
export type PageName = "faults" | "topologies" | "sentinel" | "http" | "mongodb" | "pg" | "rabbitmq" | "grpc" | "kind" | "mesh" | "r3" | "port-range" | "calibration";

/** The name of a copy that is a section of a page, or that has components of its own. */
export type OtherName = "pulsar" | "recovery";

/** The name of each copy that gives numbers to a text. */
export type StudyName = PageName | OtherName;

/** These are the names of the pages whose numbers come from their copy. */
export const STUDY_NAMES = Object.keys(PAGES) as readonly PageName[];

/**
 * This is the number of a cell that a figure shows:
 * - `median`, `min` and `max` are over the counted runs.
 * - `low` and `high` are the band of the verdict, which includes the noise. `law-low` and `law-high` are the band of the prediction.
 * - `lost` is the count of the accepted writes that a group lost, in the median run. `lost-total` is the count of all the runs.
 * - `stage:<name>` is the median time of a stage of a failover. `error:<name>` is the first time that a client met an error.
 */
export type Stat = "median" | "min" | "max" | "low" | "high" | "law-low" | "law-high" | "lost" | "lost-total" | `stage:${string}` | `error:${string}`;

/** This function gives the copy of a page. */
const studyOf = (of: StudyName): Study => {
  const study = STUDIES[of];
  if (study === undefined) throw new Error(`no refresh writes the study ${String(of)}`);
  return study;
};

/**
 * This function gives the one cell with this plan ID, this ID or this name. A plan ID can name more than one cell of a
 * catalog, and a name can too. Then the page gives the name of the cell, or its ID and its name with a space between
 * them. A guess can show the time of the wrong cell.
 */
const cellOf = (of: StudyName, key: string): StudyCell => {
  const found = studyOf(of).cells.filter((cell) => [cell.plan, cell.id, cell.name, fullNameOf(cell)].includes(key));
  if (found.length !== 1) throw new Error(`${of}: ${found.length} cells have the name ${key}`);
  return found[0]!;
};

/** This function gives the value at a path of a record, for example `replies/slowest`. */
const at = (record: unknown, path: string): unknown =>
  path.split("/").reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>)[key] : undefined), record);

/** This function gives the values of the counted runs of a cell: the numbers, or the `field` of each run that is a record. */
const valuesOf = (cell: StudyCell, field: string): readonly number[] =>
  (cell.runs ?? cell.result?.runs ?? cell.values ?? [])
    .flat()
    // a copy that keeps its void runs gives the reason of each one
    .filter((run) => typeof at(run, "void") !== "string")
    .map((run) => (typeof run === "number" ? run : at(run, field)))
    .filter((value) => typeof value === "number");

const numberOfCell = (cell: StudyCell, stat: Stat, field: string): number | null | undefined => {
  const law = cell.prediction?.band ?? cell.prediction?.freed ?? cell.prediction;
  if (stat.startsWith("stage:")) return cell.stages?.find((each) => `stage:${each.stage}` === stat)?.median;
  if (stat.startsWith("error:")) return cell.writes?.errors?.find((each) => `error:${each.name}` === stat)?.first;
  switch (stat) {
    case "low":
    case "high":
      return judgedOf(cell).band?.[stat];
    case "law-low":
      return law?.low;
    case "law-high":
      return law?.high;
    case "lost":
      return cell.writes?.lost.median;
    case "lost-total":
      return cell.writes?.lost.total;
    case "min":
    case "max": {
      const values = valuesOf(cell, field);
      return values.length === 0 ? undefined : Math[stat](...values);
    }
    default:
      return judgedOf(cell).median;
  }
};

/** This function writes a time in seconds. From 2 minutes it keeps the seconds, because the texts compare it with timers in seconds. */
export const seconds = (value: number): string => (Math.abs(value) < 119.9995 ? duration(value * 1000) : `${Number(value.toFixed(3))} s`);

/**
 * This function gives one number of a cell as text: a time with its unit, a count of requests or writes, or a share.
 * More than one cell gives the `min` or the `max` over all of them. It stops when the copy has no such number. Thus a
 * refresh with no time for a cell stops the build, and no page shows an empty place.
 */
export const readOf = (of: StudyName, cell: string | readonly string[], stat: Stat = "median", field = "elapsed"): string => {
  const keys = typeof cell === "string" ? [cell] : cell;
  if (keys.length !== 1 && stat !== "min" && stat !== "max") throw new Error(`${of}: ${keys.length} cells have no one ${stat}`);
  const values = keys.map((key) => {
    const value = numberOfCell(cellOf(of, key), stat, field);
    if (typeof value !== "number") throw new Error(`${of}: the cell ${key} has no ${stat}`);
    return value;
  });
  const value = values.length === 1 ? values[0]! : Math[stat as "min" | "max"](...values);
  if (field === "share") return String(Number(value.toFixed(4)));
  return stat.startsWith("lost") || cellOf(of, keys[0]!).unit === "requests" ? count(value) : seconds(value);
};

/** This function gives one number of the copy that is not in a cell, by its path, for example `propagation/ipvs/all/median`. A `count` has no unit. */
export const copyNumberAt = (of: StudyName, path: string): string => {
  const value = at(studyOf(of), path);
  if (typeof value !== "number") throw new Error(`${of}: the copy has no number at ${path}`);
  return path.endsWith("count") ? count(value) : seconds(value);
};

/** This function gives the cells of the copy of a page. */
export const cellsOf = (of: StudyName): readonly StudyCell[] => studyOf(of).cells;

/** This is what a page counts: the cells of its study, or the runs of each cell. */
export type Counted = "cells" | "runs";

/**
 * This function gives the count of the cells of a study, or the count of the runs of each cell with its void runs. It stops
 * when the cells do not have the same count of runs, because the text gives one number for each cell.
 */
export const countOf = (of: StudyName, what: Counted): number => {
  const { cells, runs } = studyOf(of);
  if (what === "cells") return cells.length;
  const counts = new Set(cells.map((cell) => (judgedOf(cell).counted ?? 0) + (judgedOf(cell).voided ?? 0)));
  const planned = runs ?? (counts.size === 1 ? [...counts][0] : undefined);
  if (planned === undefined) throw new Error(`${of}: the cells have no one count of runs: ${[...counts].join(", ")}`);
  return planned;
};

/** This function gives the day of the copy of a page. */
export const dayOf = (of: StudyName): string => studyOf(of).ranAt;

/** This function gives each kernel of the runs of a page and its clock: "Linux 7.0, with HZ 1000". */
export const linuxOf = (of: StudyName): string => `Linux ${studyOf(of).kernel.replace(/(\d+\.\d+)[\d.]*/g, "$1")}, with HZ ${studyOf(of).hz}`;

/** This function tells if the runs of a page operated in CI. The first runs of stage 0 operated on one lab machine. */
export const isFromCi = (of: StudyName): boolean => (studyOf(of).workflowRuns ?? []).length > 0;

/** This function gives the ids of the runs of CI that gave the copy of a page. */
export const workflowRunsOf = (of: StudyName): readonly string[] => {
  const runs = studyOf(of).workflowRuns;
  if (runs === undefined || runs.length === 0) throw new Error(`${of}: the copy names no run of CI`);
  return runs;
};

/** These are the words of each decision, for one cell and for more than one. A decision with no words here stops the page. */
const WORDS: Readonly<Record<string, readonly [string, string]>> = {
  fails: ["fails", "fail"],
  extend: ["extends the band of its calibration", "extend the band of their calibration"],
  calibration: ["is a calibration", "are calibrations"],
  measured: ["is a measurement only", "are measurements only"],
};

const listed = (items: readonly string[]): string => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** This is the outcome of a study: its sentences, and the cells that fail. */
export interface Outcome {
  readonly cells: string;
  readonly runs: string;
  readonly failed: readonly string[];
}

/** This function gives the sentences of the outcome of a page. `law` is the source of the predictions, for example "the algebra". */
export const outcomeOf = (of: StudyName, law = "the algebra"): Outcome => {
  const judged = studyOf(of).cells.map((cell) => ({ key: cell.plan ?? cell.id ?? cell.name, ...judgedOf(cell) }));
  const total = judged.length;
  const having = (decision: string): number => judged.filter((each) => each.decision === decision).length;
  const holds = having("holds");
  const strange = judged.filter((each) => each.decision !== "holds" && WORDS[each.decision ?? ""] === undefined);
  if (strange.length > 0) throw new Error(`${of}: ${strange.map((each) => each.key).join(", ")} have no decision that a page can name`);
  const others = Object.entries(WORDS).flatMap(([decision, [one, more]]) => {
    const n = having(decision);
    return n === 0 ? [] : [`${n} ${n === 1 ? one : more}`];
  });
  const counted = judged.reduce((sum, each) => sum + (each.counted ?? 0), 0);
  const voided = judged.reduce((sum, each) => sum + (each.voided ?? 0), 0);
  return {
    cells:
      total === 1
        ? `The cell ${holds === 1 ? `holds against the prediction of ${law}` : (WORDS[judged[0]?.decision ?? ""]?.[0] ?? "")}.`
        : holds === total
        ? `Each of the ${total} cells holds against the prediction of ${law}.`
        : `Of the ${total} cells, ${holds} ${holds === 1 ? "holds" : "hold"} against the prediction of ${law}, and ${listed(others)}.`,
    runs: `${total === 1 ? "The cell has" : "The cells have"} ${count(counted)} counted runs, and ${voided === 0 ? "no run is void" : voided === 1 ? "1 run is void" : `${count(voided)} runs are void`}.`,
    failed: judged.filter((each) => each.decision === "fails").map((each) => each.key),
  };
};
