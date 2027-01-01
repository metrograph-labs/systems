import type { Meter, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { labSpans } from "./lab-span.ts";
import { NO_SERVICE, SHARD_DRILL_FORMAT, shardDrillFlip, shardDrillRead, shardReadings } from "./shard-drill.ts";
import { SHARD_LOSSES } from "./recovery-shards.ts";

const count = z.number().int().nonnegative();
const time = z.number().nonnegative();

const shardSchema = z.object({
  shard: z.string().min(1).max(128),
  tenants: count,
  stopped: z.boolean(),
  accepted: z.array(z.tuple([count, time])).max(1_000_000),
  kept: z.array(z.tuple([count, count])).max(1_000_000),
  served: time.nullable(),
  changed: count,
});

/** The schema of the record of one drill, as the lab writes it. */
export const shardDrillSchema = z.object({
  format: z.literal(SHARD_DRILL_FORMAT),
  commit: z.string().max(64),
  at: z.string().max(64),
  loss: z.enum(SHARD_LOSSES),
  tenants: count,
  load: time,
  fault: time,
  shards: z.array(shardSchema).min(1).max(1_000),
  readings: z.object({ rpo: time, rto: time.nullable() }),
});

/** What the gate finds wrong: a drill that is not a record of the rung, or a budget that the drills do not hold. */
const DRILL_CHECKS = ["record", "budget"] as const;

/** These options tell where the telemetry of the gate goes. The default is the registered provider. */
export interface ShardDrillOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the gate of the drills on shards.
 *
 * `lab.shards.check` reads the records of the drills, and it tells if they hold the rung of 10,000 tenants. The counter
 * `lab.shards.drills` counts the drills by `lab.shards.loss`. The histograms `lab.shards.rpo` and `lab.shards.rto` have the
 * two readings of each drill in s, as its writes give them. A drill with no service has an RTO of `NO_SERVICE`. A check
 * that does not hold has a span with the status of an error.
 *
 * `lab.shards.flip` puts a fault above the limit in each measure of the drills. It names each measure that stays green.
 */
export const shardDrillProcedures = (options: ShardDrillOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const counted = meter.createCounter("lab.shards.drills", { unit: "{drill}", description: "The drills that the gate of the shards read." });
  const flipped = meter.createCounter("lab.shards.flips", { unit: "{flip}", description: "The faults that the flip put in a measure, with the colour of the gate." });
  const rpo = meter.createHistogram("lab.shards.rpo", { unit: "s", description: "The age of the oldest lost write of a drill." });
  const rto = meter.createHistogram("lab.shards.rto", { unit: "s", description: "The time to service of the last shard of a drill." });
  const spanned = labSpans(tracer, "lab.shards", DRILL_CHECKS, "the drills do not hold the rung");
  return [
    defineProcedure({
      path: ["lab", "shards", "check"],
      input: z.object({ drills: z.array(shardDrillSchema).max(100), now: z.iso.datetime() }),
      output: z.object({
        held: z.boolean(),
        problems: z.array(z.string()),
        budgets: z.array(z.object({ measure: z.string(), outcome: z.enum(["within", "beyond", "cannot decide"]), reason: z.string() })),
        readings: z.array(z.object({ loss: z.enum(SHARD_LOSSES), at: z.string(), load: time, tenants: count, rpo: time, rto: time.nullable() })),
      }),
      metadata: {
        description: "This procedure reads the drills of a store of 10,000 tenants in shards, and it tells if they hold the two budgets of the recovery.",
        effects: { reads: [], writes: [], idempotent: true },
      },
      handler: async ({ drills, now }) =>
        spanned("lab.shards.check", (span) => {
          const read = shardDrillRead(drills, now);
          const budgets = read.verdict.rungs.flatMap((rung) => rung.budgets.map(({ measure, outcome, reason }) => ({ measure, outcome, reason })));
          for (const drill of drills) {
            const which = { "lab.shards.loss": drill.loss };
            counted.add(1, which);
            const readings = shardReadings(drill);
            rpo.record(readings.rpo, which);
            rto.record(readings.rto ?? NO_SERVICE, which);
          }
          span.setAttributes({ "lab.shards.drills": drills.length, "lab.shards.held": read.held });
          return {
            answer: {
              held: read.held,
              problems: [...read.problems],
              budgets,
              readings: drills.map((drill) => ({ loss: drill.loss, at: drill.at, load: drill.load, tenants: drill.tenants, ...shardReadings(drill) })),
            },
            // a ladder with no record has no budget, and it does not hold
            counts: { record: read.problems.length, budget: drills.length === 0 ? 1 : budgets.filter((budget) => budget.outcome !== "within").length },
          };
        }),
    }),
    defineProcedure({
      path: ["lab", "shards", "flip"],
      input: z.object({ drills: z.array(shardDrillSchema).max(100), now: z.iso.datetime() }),
      output: z.object({ flips: z.array(z.object({ measure: z.string(), red: z.boolean() })) }),
      metadata: {
        description: "This procedure puts a fault above the limit in each measure of the drills, and it tells if the gate turns red for it.",
        effects: { reads: [], writes: [], idempotent: true },
      },
      handler: async ({ drills, now }) =>
        spanned("lab.shards.flip", () => {
          const flips = shardDrillFlip(drills, now).map(({ measure, stayed }) => ({ measure, red: stayed.length === 0 }));
          for (const flip of flips) flipped.add(1, { "lab.shards.measure": flip.measure, "lab.shards.red": flip.red });
          return { answer: { flips }, counts: { record: 0, budget: flips.filter((flip) => !flip.red).length } };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the gate, for a host or for a call in process. */
export const shardDrillRegistry = (options: ShardDrillOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(shardDrillProcedures(options));
  return registry;
};
