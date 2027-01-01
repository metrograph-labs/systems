import type { Cell } from "@mark1russell7/harness";
import { CELLS } from "./catalog.ts";
import { EGRESS_CELLS } from "./egress.ts";
import { T01_GRPC } from "./grpc/t01.ts";
import { T02_GRPC } from "./grpc/t02.ts";
import { T03_GRPC } from "./grpc/t03.ts";
import { HTTP_HARNESS_CELLS } from "./http/cells.ts";
import { MEMORY_CELLS } from "./memory.ts";
import { MONGO_CELLS } from "./mongo/harness.ts";
import { T01_HIKARI } from "./pg/hikari.ts";
import { T01_PG } from "./pg/t01.ts";
import { T03_HIKARI } from "./pg/t03.ts";
import { T10_HIKARI, T10_PG } from "./pg/t10.ts";
import { PORT_RANGE_CELLS } from "./port-range.ts";
import { RECOVERY_CELLS, RECOVERY_SIZE_CELLS } from "./recovery.ts";
import { SOCKETIO_CELLS } from "./socketio.ts";
import { STAGE_0_CELLS } from "./stage0.ts";
import { T01_AMQP } from "./rabbit/t01.ts";
import { T11_RABBIT } from "./rabbit/t11.ts";
import { T02_CELLS } from "./t02.ts";
import { T03_CELLS } from "./t03.ts";
import { T12_CAL, T12_CELLS } from "./t12.ts";
import { TOX_CELLS } from "./toxiproxy.ts";

/**
 * A refresh operates the cells of a study of the site again, inside the age limit of its page (SYS-101, issue 368).
 * `page` is the path of the page in the stamps of the site, and `cells` are the cells of its copy. `exporter` is the
 * script in packages/site/scripts that writes its copy. `round` is the round of the schedule that operates the study.
 * `also` are the other pages that show the same copy: the move of the copy moves them too.
 */
export interface Refresh {
  readonly page: string;
  readonly cells: readonly Cell[];
  readonly exporter: string;
  readonly round: number;
  readonly also?: readonly string[];
}

/** A study with a limit that no round operates yet, with what it needs first. */
export interface Unscheduled {
  readonly page: string;
  readonly needs: string;
}

/** The schedule has 4 rounds, one each week. Thus each study operates again each 28 days, inside its limit of 30 days. */
export const ROUNDS = 4;

/** Round 0 operated first on this day, a Wednesday. The workflow Cells has the same day as `REFRESH_EPOCH`. */
export const REFRESH_EPOCH = "2026-11-11";

/**
 * The schedule of the rounds in the workflow Cells: each Wednesday at 12 UTC. The rule runner-budget of conventions gives the minute
 * from the repository and the file (scheduleMinute). The test of the workflow checks the minute against that rule.
 */
export const REFRESH_CRON = "6 12 * * 3";

/** Each round operates on this count of shards. The workflow Cells has the same count as `REFRESH_SHARDS`. */
export const REFRESH_SHARDS = 8;

/**
 * These are the studies that the rounds operate. The file refresh-cost.json gives the measured seconds of each cell.
 * Round 0 takes approximately 16 runner hours, round 1 16, round 2 17 and round 3 19. Stage 0 and the cells
 * of the memory, of the egress queue and of Socket.IO have planned seconds until their first run in a round.
 */
export const REFRESHES: readonly Refresh[] = [
  { page: "results/mongodb/index.html", cells: MONGO_CELLS, exporter: "mongodb", round: 0 },
  { page: "results/faults/index.html", cells: CELLS, exporter: "faults", round: 0, also: ["index.html", "lab/detection/index.html", "results/timers/index.html"] },
  { page: "results/calibration/index.html", cells: STAGE_0_CELLS, exporter: "calibration", round: 0 },
  { page: "lab/egress/index.html", cells: EGRESS_CELLS, exporter: "egress", round: 0 },
  { page: "results/rabbitmq/index.html", cells: [...T01_AMQP, ...T11_RABBIT], exporter: "rabbitmq", round: 1 },
  { page: "results/sentinel/index.html", cells: [...T12_CELLS, T12_CAL], exporter: "sentinel", round: 1 },
  { page: "results/topologies/index.html", cells: [...T03_CELLS, ...T02_CELLS, ...TOX_CELLS], exporter: "topologies", round: 1 },
  { page: "results/http/index.html", cells: HTTP_HARNESS_CELLS, exporter: "http", round: 1 },
  { page: "results/port-range/index.html", cells: PORT_RANGE_CELLS, exporter: "port-range", round: 1 },
  { page: "results/recovery/index.html", cells: [...RECOVERY_CELLS, ...RECOVERY_SIZE_CELLS], exporter: "recovery", round: 1 },
  { page: "results/socketio/index.html", cells: SOCKETIO_CELLS, exporter: "socketio", round: 1 },
  { page: "results/pg/index.html", cells: [...T01_PG, ...T01_HIKARI, ...T03_HIKARI, ...T10_PG, ...T10_HIKARI], exporter: "pg", round: 2 },
  { page: "results/grpc/index.html", cells: [...T01_GRPC, ...T03_GRPC, ...T02_GRPC], exporter: "grpc", round: 3 },
  { page: "lab/memory/index.html", cells: MEMORY_CELLS, exporter: "memory", round: 3 },
];

/**
 * These studies have a limit, but no schedule operates them yet. Each one has its plan in own-refresh.ts: its selection,
 * its shards and its week. The workflow Studies starts that plan. A test compares this list with that workflow, thus a
 * study cannot stay in the list when the workflow is there.
 */
export const UNSCHEDULED: readonly Unscheduled[] = [];

const DAY = 86_400_000;

/** This function gives the round of the schedule on a day: the count of whole weeks after `REFRESH_EPOCH`, modulo `ROUNDS`. */
export const roundAt = (at: Date): number => {
  const weeks = Math.floor((at.getTime() - Date.parse(`${REFRESH_EPOCH}T00:00:00Z`)) / (7 * DAY));
  if (weeks < 0) throw new Error(`no round operates before ${REFRESH_EPOCH}`);
  return weeks % ROUNDS;
};

/** This function writes a text that a regular expression matches as it is. */
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** This function gives the selection of the cells with these names: each name as a whole. */
export const named = (names: readonly string[]): RegExp => new RegExp(`^(?:${names.map(literal).join("|")})$`);

/** This function gives the selection of a round: each cell of its studies, by its whole name. */
export const refreshOf = (round: number): RegExp => {
  const names = REFRESHES.filter((each) => each.round === round).flatMap((each) => each.cells.map((cell) => cell.name));
  if (names.length === 0) throw new Error(`the round ${round} has no study`);
  return named(names);
};

/** These are the selections of the rounds, by name: `refresh-0` to `refresh-3`. */
export const REFRESH_CELLS: Readonly<Record<string, RegExp>> = Object.fromEntries(
  Array.from({ length: ROUNDS }, (_, round) => [`refresh-${round}`, refreshOf(round)]),
);
