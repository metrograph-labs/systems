import { LADDER_FORMAT, ladderVerdict, type Ladder, type LadderVerdict, type RungRecord } from "@mark1russell7/rigor-bench";
import { valueIn } from "@mark1russell7/quantity";
import { CHANGED, HOLES, RPO, RTO, recoveryFlip, type RungFlip } from "./recovery.ts";
import { SHARD_LOSSES, SHARD_RUNG, type ShardLoss } from "./recovery-shards.ts";

/**
 * This module is the record of a drill on a cluster of shards, and the gate that reads it. The plan and its law are in
 * `recovery-shards.ts`. The verdict comes from the same ladder verdict as the rungs of `recovery.ts`.
 *
 * A record holds the accepted writes and the writes that the restored store has. The gate computes the two readings again
 * from them. Thus a record cannot state a reading that its own writes do not give.
 *
 * The rung is not in `RECOVERY_LADDER`, because the weekly run holds each rung there and this rung has no record. With no
 * record, this gate does not hold.
 */

/** The format of the record of one drill. */
export const SHARD_DRILL_FORMAT = "shard-drill/1";
/** The count of drills that the rung needs. Each of them must be within the budgets. */
export const SHARD_DRILLS = 5;

/** One accepted write: its number in its shard, and the time of its acknowledgement in ms. */
export type AcceptedWrite = readonly [seq: number, at: number];

/** What the writer of one shard saw. Each time is in ms on the clock of the writer. */
export interface ShardWrites {
  readonly shard: string;
  readonly tenants: number;
  /** This value tells if the fault stopped the store of this shard. */
  readonly stopped: boolean;
  /** The writes that the store accepted before the fault stopped it, in their sequence. */
  readonly accepted: readonly AcceptedWrite[];
  /** The ranges of the numbers that the store has after the recovery. Each range has its two ends. */
  readonly kept: ReadonlyArray<readonly [from: number, to: number]>;
  /** The first accepted write after the fault. For a stopped shard, the new store accepted it. `null` is no such write. */
  readonly served: number | null;
  /** The count of tenants with other data after the recovery than before the fault. */
  readonly changed: number;
}

/** The record of one drill. */
export interface ShardDrill {
  readonly format: typeof SHARD_DRILL_FORMAT;
  /** The commit of the lab and the time of the drill in ISO 8601. */
  readonly commit: string;
  readonly at: string;
  readonly loss: ShardLoss;
  readonly tenants: number;
  /** The load of the drill: the writes that all writers send in one second. */
  readonly load: number;
  /** The time of the fault in ms, on the clock of the writes. */
  readonly fault: number;
  readonly shards: readonly ShardWrites[];
  /** The two readings in s. `null` is a shard with no service after the fault. */
  readonly readings: ShardReadings;
}

/** The two readings of a drill in s. The RPO is the age of the oldest lost write at the fault. The RTO is the time to service of the last shard. */
export interface ShardReadings {
  readonly rpo: number;
  readonly rto: number | null;
}

/** The facts of a drill before its readings. */
export type ShardDrillFacts = Omit<ShardDrill, "format" | "readings">;

/** This time in s is the longest silence of a writer in the window before the fault. A loss in a silence has no write that shows its age. */
export const LONGEST_SILENCE = 1;
/** This share of the stated load is the least that the accepted writes must show. */
const LOAD_SHARE = 0.5;
/** The writes start this many times the RPO before the fault. With a shorter time, no reading can go above the limit. */
const WINDOW = 1.5;

const RPO_LIMIT = valueIn(SHARD_RUNG.rpo, "s");
const RTO_LIMIT = valueIn(SHARD_RUNG.rto, "s");

const lostOf = (shard: ShardWrites): AcceptedWrite[] => shard.accepted.filter(([seq]) => !shard.kept.some(([from, to]) => seq >= from && seq <= to));

/** This function gives the two readings of a drill from its writes. */
export const shardReadings = ({ fault, shards }: Pick<ShardDrill, "fault" | "shards">): ShardReadings => {
  const ages = shards.flatMap((shard) => lostOf(shard).map(([, at]) => Math.max(0, fault - at)));
  const times = shards.map((shard) => (shard.served === null ? null : shard.served - fault));
  return {
    rpo: ages.reduce((most, age) => Math.max(most, age), 0) / 1_000,
    rto: times.some((time) => time === null) ? null : times.reduce<number>((most, time) => Math.max(most, time ?? 0), 0) / 1_000,
  };
};

/** This function counts the accepted writes that a restore lost below a write that it kept. */
export const holesOf = (shards: readonly ShardWrites[]): number =>
  shards.reduce((sum, shard) => {
    const top = shard.kept.reduce((most, [, to]) => Math.max(most, to), -1);
    return sum + lostOf(shard).filter(([seq]) => seq < top).length;
  }, 0);

/** This function gives the record of a drill, with its two readings. */
export const shardDrill = (facts: ShardDrillFacts): ShardDrill => ({ format: SHARD_DRILL_FORMAT, ...facts, readings: shardReadings(facts) });

/** This function gives each reason why a drill does not have the count of stopped shards of its loss. */
const stoppedProblems = ({ loss, shards }: ShardDrill): string[] => {
  const stopped = shards.filter((shard) => shard.stopped).length;
  const right = loss === "shard" ? stopped === 1 : loss === "each-disk" ? stopped === shards.length && stopped > 0 : stopped > 0 && stopped < shards.length;
  return right ? [] : [`the loss ${loss} stopped ${stopped} of ${shards.length} shards`];
};

/** This function gives each reason why the writes of a drill do not show its load in the window before the fault. */
const loadProblems = ({ fault, load, shards }: ShardDrill): string[] => {
  const start = fault - WINDOW * RPO_LIMIT * 1_000;
  const inWindow = (accepted: readonly AcceptedWrite[]): number[] => accepted.map(([, at]) => at).filter((at) => at >= start);
  const quiet = shards.flatMap(({ shard, accepted }) => {
    const first = accepted[0]?.[1];
    if (first === undefined) return [`the shard ${shard} accepted no write before the fault`];
    // the silences of the window: from its start, between its writes, and to the fault
    const times = [start, ...inWindow(accepted), fault];
    const silence = times.slice(1).reduce((most, at, index) => Math.max(most, at - times[index]!), 0) / 1_000;
    const before = (fault - first) / 1_000;
    return [
      ...(silence > LONGEST_SILENCE ? [`the shard ${shard} had no write for ${silence} s in the ${WINDOW * RPO_LIMIT} s before the fault`] : []),
      ...(before < WINDOW * RPO_LIMIT ? [`the writes of the shard ${shard} started ${before} s before the fault, and ${WINDOW * RPO_LIMIT} s is necessary`] : []),
    ];
  });
  const rate = shards.reduce((sum, { accepted }) => sum + inWindow(accepted).length, 0) / (WINDOW * RPO_LIMIT);
  return [...quiet, ...(rate < LOAD_SHARE * load || load <= 0 ? [`the load is ${load} writes each second, and the record shows ${Math.round(rate)}`] : [])];
};

/** This function gives each reason why a drill is not a record of the rung. The list is empty for a record that counts. */
export const shardDrillProblems = (drill: ShardDrill): string[] => {
  const held = drill.shards.reduce((sum, shard) => sum + shard.tenants, 0);
  const given = shardReadings(drill);
  return [
    ...(/^[0-9a-f]{40}$/.test(drill.commit) ? [] : [`the commit "${drill.commit}" is not a full commit`]),
    ...(Number.isNaN(Date.parse(drill.at)) ? [`the time "${drill.at}" is not a time`] : []),
    ...(drill.tenants >= SHARD_RUNG.tenants ? [] : [`the drill has ${drill.tenants} tenants, and the rung has ${SHARD_RUNG.tenants}`]),
    ...(held === drill.tenants ? [] : [`the shards hold ${held} tenants, and the record states ${drill.tenants}`]),
    ...(new Set(drill.shards.map(({ shard }) => shard)).size === drill.shards.length ? [] : ["two shards of the drill have one name, thus one is a copy"]),
    ...stoppedProblems(drill),
    ...drill.shards.filter((shard) => shard.served !== null && shard.served < drill.fault).map(({ shard }) => `the shard ${shard} states a service after the fault at a time before it`),
    ...loadProblems(drill),
    ...(given.rpo === drill.readings.rpo ? [] : [`the record states an RPO of ${drill.readings.rpo} s, and its writes give ${given.rpo} s`]),
    ...(given.rto === drill.readings.rto ? [] : [`the record states an RTO of ${drill.readings.rto} s, and its writes give ${given.rto} s`]),
  ];
};

/** The ladder of the recovery on shards. It has one rung, and its two budgets are those of `SHARD_RUNG`. */
export const SHARD_LADDER: Ladder = {
  format: LADDER_FORMAT,
  subject: "the recovery of a store of tenants in shards on a cluster",
  dimensions: [{ name: "tenants", describe: "one tenant, with 1 MB of generated data in one of the shards" }],
  rungs: [
    {
      name: SHARD_RUNG.name,
      at: { tenants: SHARD_RUNG.tenants },
      budgets: [
        { kind: "worst", measure: RPO, unit: "s", limit: RPO_LIMIT, minDrills: SHARD_DRILLS },
        { kind: "worst", measure: RTO, unit: "s", limit: RTO_LIMIT, minDrills: SHARD_DRILLS },
        { kind: "worst", measure: HOLES, unit: "writes", limit: 0, minDrills: SHARD_DRILLS },
        { kind: "worst", measure: CHANGED, unit: "drills", limit: 0, minDrills: SHARD_DRILLS },
      ],
      test: "the drills of the shards on k3s",
      locked: true,
    },
  ],
};

/** This time in s is the RTO of a drill in which a shard gives no service. A value must be finite, thus it is a day. */
export const NO_SERVICE = 86_400;

/** This function gives the records of the rung from its drills: one record, or none for no drill. */
export const shardRungRecords = (drills: readonly ShardDrill[]): RungRecord[] => {
  const last = drills.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  if (last === undefined) return [];
  const worst = (measure: string, values: readonly number[]) => ({ kind: "worst" as const, measure, values });
  return [
    {
      rung: SHARD_RUNG.name,
      commit: last.commit,
      at: last.at,
      real: ["writers that send to each shard at the fault", "the loss of a shard, of a node and of each disk", "the control plane starts the recovery, thus the RTO has its detection time"],
      synthetic: ["the data of the tenants is generated", "the nodes are guests on one runner, thus they share its disk and its processors"],
      evidence: [
        worst(RPO, drills.map((drill) => shardReadings(drill).rpo)),
        // a shard with no service has no time, and the budget must not lose that drill: it reads as no end
        worst(RTO, drills.map((drill) => shardReadings(drill).rto ?? NO_SERVICE)),
        worst(HOLES, drills.map((drill) => holesOf(drill.shards))),
        worst(CHANGED, drills.map((drill) => (drill.shards.some((shard) => shard.changed > 0) ? 1 : 0))),
      ],
    },
  ];
};

/** What the gate reads from the drills. */
export interface ShardDrillRead {
  readonly held: boolean;
  /** The reasons why the drills are not the records of the rung. */
  readonly problems: readonly string[];
  readonly verdict: LadderVerdict;
}

/**
 * This function is the gate of the rung of 10,000 tenants. Each drill is a record with a time of its own,
 * and each loss has a drill. One commit made all drills, and the ladder verdict holds the rung.
 * The time `now` of the verdict is in ISO 8601.
 */
export const shardDrillRead = (drills: readonly ShardDrill[], now: string): ShardDrillRead => {
  const commits = new Set(drills.map((drill) => drill.commit));
  const copies = new Set(drills.map((drill) => drill.at).filter((at, index, all) => all.indexOf(at) !== index));
  const problems = [
    ...drills.flatMap((drill, index) => shardDrillProblems(drill).map((problem) => `drill ${index + 1}: ${problem}`)),
    ...SHARD_LOSSES.filter((loss) => !drills.some((drill) => drill.loss === loss)).map((loss) => `no drill has the loss ${loss}`),
    ...[...copies].map((at) => `two drills have the time ${at}, thus one is a copy`),
    ...(commits.size > 1 ? [`the drills are from ${commits.size} commits`] : []),
  ];
  const verdict = ladderVerdict(SHARD_LADDER, shardRungRecords(drills), { now });
  return { held: problems.length === 0 && verdict.held === SHARD_RUNG.name && !verdict.failed, problems, verdict };
};

/** This function gives the flip of each measure of the rung: a fault above its limit must turn its budget to `beyond`. */
export const shardDrillFlip = (drills: readonly ShardDrill[], now: string): RungFlip[] => recoveryFlip(shardRungRecords(drills), now, SHARD_LADDER);
