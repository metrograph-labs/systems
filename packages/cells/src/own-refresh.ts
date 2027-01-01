import type { KindCell } from "@mark1russell7/kind";
import { T15_GRPC } from "./grpc/t15.ts";
import { PULSAR_CELLS } from "./pulsar.ts";
import { R3_CELLS } from "./r3.ts";
import { roundAt } from "./refresh.ts";
import { T07_CELLS } from "./t07.ts";
import { T18_CELLS } from "./t18.ts";

/**
 * This is a study with a schedule of its own, outside the Wednesday rounds of refresh.ts. Its cells operate in another
 * workflow, or their time does not fit in a round. The workflow Studies starts each week, and `round` is the one week of
 * the 4 that operates the study (`roundAt`). Thus each study operates again each 28 days, inside its limit of 30 days.
 */
export interface OwnRefresh {
  /** This is the name of the selection, which the runner of the workflow knows. */
  readonly selection: string;
  /** This is the path of the page in the stamps of the site. */
  readonly page: string;
  /** This is the workflow that operates the cells. The workflow Studies dispatches it. */
  readonly workflow: "kind.yml" | "cells.yml";
  /** This is the script in packages/site/scripts that writes the copy. */
  readonly exporter: string;
  /** This is the series of the copy: the exporter writes `<series>-<day>.json`. */
  readonly series: string;
  readonly cells: readonly { readonly name: string; readonly runs: number }[];
  readonly round: number;
  readonly shards: number;
}

/**
 * This is the schedule of the workflow Studies: each Thursday at 12 UTC, the day after a round. The rule runner-budget
 * of conventions gives its minute from the repository and the file (scheduleMinute).
 */
export const OWN_REFRESH_CRON = "12 12 * * 4";

/** This is the bound of the cells of one shard in kind, in minutes. A job of the workflow Kind stops after 340 minutes. */
export const KIND_MINUTES = 300;

const inKind = (each: Omit<OwnRefresh, "workflow" | "exporter"> & { readonly cells: readonly KindCell[] }) =>
  ({ ...each, workflow: "kind.yml", exporter: "kind" }) as const;

const MESH = inKind({ selection: "refresh-mesh", page: "results/mesh/index.html", series: "t15", cells: T15_GRPC, round: 3, shards: 4 });
const KIND = inKind({ selection: "refresh-kind", page: "results/kind/index.html", series: "kind", cells: [...T07_CELLS, ...T18_CELLS], round: 0, shards: 4 });
/** The stamp of the page of Kubernetes names two files, and each one has an age. This study is the second file. */
const PULSAR = inKind({ selection: "refresh-pulsar", page: "results/kind/index.html", series: "s2-pulsar", cells: PULSAR_CELLS, round: 1, shards: 1 });

/**
 * These are the studies with a schedule of their own. The queue R3 takes approximately 41 runner hours. Six of its cells
 * take 4.4 hours each, thus a round of 8 shards cannot hold it.
 */
export const OWN_REFRESHES: readonly OwnRefresh[] = [
  { selection: "refresh-r3", page: "results/r3/index.html", workflow: "cells.yml", exporter: "r3", series: "r3", cells: R3_CELLS, round: 0, shards: 20 },
  MESH,
  KIND,
  PULSAR,
];

/** These are the selections of the runner of the kind catalogs, by name (`KIND_ONLY` of kind.test.ts). */
export const KIND_SELECTIONS: ReadonlyMap<string, readonly KindCell[]> = new Map([MESH, KIND, PULSAR].map((each) => [each.selection, each.cells]));

/** This is the start of a workflow that operates a study: the file of the workflow, and the inputs of its dispatch. */
export interface Start {
  /** The first reads also start the workflow VM (first-reads.ts). */
  readonly workflow: OwnRefresh["workflow"] | "vm.yml";
  readonly inputs: Readonly<Record<string, string>>;
}

/** This function gives the start of a study. The workflow Cells takes a selection by its name, and Kind takes it in `only`. */
export const startOf = ({ workflow, selection, shards }: OwnRefresh): Start => ({
  workflow,
  inputs: workflow === "cells.yml" ? { selection, shards: String(shards) } : { only: selection, shards: String(shards), minutes: String(KIND_MINUTES) },
});

/**
 * This function gives the starts of a day: the studies of its week, or the one study of `selection`. A week with no
 * study gives no start. A name that is no study stops it, because an empty list looks like a week with no study.
 */
export const startsOf = (at: Date, selection?: string): readonly Start[] => {
  if (selection === undefined || selection === "") return OWN_REFRESHES.filter((each) => each.round === roundAt(at)).map(startOf);
  const study = OWN_REFRESHES.find((each) => each.selection === selection);
  if (study === undefined) throw new Error(`no study has the selection ${selection}: ${OWN_REFRESHES.map((each) => each.selection).join(", ")}`);
  return [startOf(study)];
};
