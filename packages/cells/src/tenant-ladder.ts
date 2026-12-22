import type { Measured } from "@mark1russell7/harness";
import { LADDER_FORMAT, ladderVerdict, type Ladder, type LadderOptions, type LadderVerdict, type RungRecord } from "@mark1russell7/rigor-bench";
import { faulted } from "./held.ts";
import { type Rung, RUNGS, activeOf, ladderCell, TENANT_RATE } from "./ladder.ts";
import { RECOVERY_LADDER } from "./recovery.ts";

/**
 * The scale ladder of the reference service as one document: each count of tenants, with the
 * budgets that a scheduled gate holds. The nightly cells `LADDER` hold the share of failed
 * requests. The weekly drills `RD` hold the recovery, for each rung that has drills.
 *
 * The document is the file `ladders/tenants.json` at the root of the repository, thus a reader
 * outside of this repository needs no code. A test holds the file equal to this value.
 */

/** This name is the measure of the availability: the share of the requests with no good reply in time. */
export const FAILED_REQUESTS = "failed requests";

/** This function gives the share of failed requests that a rung permits, with no noise of the floating-point difference. */
const limitOf = (rung: Rung): number => Math.round((1 - rung.availability) * 1e6) / 1e6;

/** This ladder is the ladder of the reference service. Its rungs are those of the load. */
export const TENANT_LADDER: Ladder = {
  format: LADDER_FORMAT,
  subject: "the reference service for tenants",
  dimensions: [{ name: "tenants", describe: `one tenant: ten percent of them are active, and each active tenant sends ${TENANT_RATE} requests each second` }],
  rungs: RUNGS.map((rung) => {
    const recovery = RECOVERY_LADDER.rungs.find((one) => one.at["tenants"] === rung.tenants);
    const load = `cells LADDER.${rung.tenants} (${activeOf(rung)} active)`;
    return {
      name: String(rung.tenants),
      at: { tenants: rung.tenants },
      budgets: [{ kind: "rate", measure: FAILED_REQUESTS, limit: limitOf(rung) }, ...(recovery?.budgets ?? [])],
      test: recovery === undefined ? load : `${load}, ${recovery.test}`,
      locked: recovery?.locked ?? true,
    };
  }),
};

/**
 * This ladder is the part of the ladder that one night can decide: each rung with its budget of
 * failed requests only. The drills of the recovery run one time each week, thus a night has no
 * evidence of them. Each rung is locked, because the night holds each of its cells.
 */
export const LOAD_LADDER: Ladder = {
  ...TENANT_LADDER,
  rungs: TENANT_LADDER.rungs.map((rung) => ({ ...rung, budgets: rung.budgets.filter((budget) => budget.measure === FAILED_REQUESTS), locked: true })),
};

/** This function gives what a run of a rung did not do for real. The verdict of the rung shows it. */
const syntheticOf = (rung: Rung): readonly string[] => [
  `${rung.tenants - activeOf(rung)} of the ${rung.tenants} tenants send no request`,
  "the documents of the tenants are generated",
  "each part is a container on one runner, thus no network separates them",
];

/**
 * This function gives the record of a rung from the runs of its cell in one night. Each planned
 * arrival of a counted run is a trial. An arrival fails when the client did not send it. It also fails
 * with no reply at the end of its run, or with the status of a failure. A void run gives no trial.
 * With no trial, the rung is `cannot decide`, thus a night of void runs does not hold a rung.
 */
export const loadRecord = (rung: Rung, runs: readonly Measured[], commit: string, at: string): RungRecord => {
  const loads = runs.flatMap((run) => (run.void === null && run.load !== undefined ? [run.load] : []));
  const failures = loads.reduce((sum, load) => sum + load.unsent + load.unfinished + (load.failed ?? 0), 0);
  const trials = loads.reduce((sum, load) => sum + load.planned, 0);
  return {
    rung: String(rung.tenants),
    commit,
    at,
    real: [
      "the reference service in a process of its own, on a MongoDB replica set of one member",
      `${activeOf(rung)} connections, each with ${TENANT_RATE} requests each second on an open-loop schedule`,
      `${loads.length} counted runs`,
    ],
    synthetic: syntheticOf(rung),
    evidence: [{ kind: "rate", measure: FAILED_REQUESTS, failures, trials }],
  };
};

/**
 * This function joins the records of a night with the records of the drills. A rung with drills
 * takes the evidence of both, and it takes the older of the two times. Thus an old drill makes the
 * record of the rung old. The commit is the commit of the night, and `real` names the commit of the drills.
 */
export const tenantRecords = (night: readonly RungRecord[], drills: readonly RungRecord[]): readonly RungRecord[] =>
  night.map((record) => {
    const drill = drills.find((each) => each.rung === record.rung);
    if (drill === undefined) return record;
    return {
      ...record,
      at: Date.parse(drill.at) < Date.parse(record.at) ? drill.at : record.at,
      real: [...record.real, ...drill.real, `the drills are of the commit ${drill.commit}`],
      synthetic: [...record.synthetic, ...drill.synthetic],
      evidence: [...record.evidence, ...drill.evidence],
    };
  });

/** This function gives the verdict of the full ladder from the joined records. A release reads it with `maxAgeDays`. */
export const tenantVerdict = (records: readonly RungRecord[], options: LadderOptions): LadderVerdict => ladderVerdict(TENANT_LADDER, records, options);

/** This function gives the verdict of the load part of the ladder from the records of one night. */
export const loadVerdictOf = (records: readonly RungRecord[], options: LadderOptions): LadderVerdict => ladderVerdict(LOAD_LADDER, records, options);

/** This type has the measured runs of each rung in one night, by its count of tenants. */
export type LoadRuns = ReadonlyMap<number, readonly Measured[]>;

/** This function gives the record of each rung that has runs. A rung with no runs has no record, thus it is `cannot decide`. */
export const loadRecords = (runs: LoadRuns, commit: string, at: string): readonly RungRecord[] =>
  RUNGS.flatMap((rung) => {
    const found = runs.get(rung.tenants);
    return found === undefined ? [] : [loadRecord(rung, found, commit, at)];
  });

/**
 * This function names each rung that stays `within` when the runs of that rung get the injected
 * fault of the night. An empty list shows that the gate sees the fault at each rung.
 */
export const loadFlip = (runs: LoadRuns, commit: string, at: string): readonly string[] =>
  RUNGS.flatMap((rung) => {
    const found = runs.get(rung.tenants);
    if (found === undefined) return [];
    const records = loadRecords(new Map([...runs, [rung.tenants, faulted(ladderCell(rung), found)]]), commit, at);
    const verdict = loadVerdictOf(records, { now: at });
    const read = verdict.rungs.find((each) => each.rung === String(rung.tenants));
    return verdict.failed && read?.outcome !== "within" ? [] : [String(rung.tenants)];
  });
