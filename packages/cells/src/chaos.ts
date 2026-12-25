import type { Cell, FaultPulse } from "@mark1russell7/harness";
import { constant, failureWindows, schedule } from "@mark1russell7/rigor-chaos";
import { quantile } from "@mark1russell7/rigor-statistics";
import { type Meter, SpanStatusCode, type Tracer, metrics, trace } from "@opentelemetry/api";
import { defineProcedure } from "@procedures/client";
import { z } from "zod";
import { ms, q } from "./catalog.ts";
import { RUNGS, type Rung, TENANT_RATE, activeOf, ladderCell, tenantName } from "./ladder.ts";

/**
 * The reference service under a chaos schedule (SYS-93). The load is the one of the rung of 100 tenants, for a longer time.
 * A seeded plan freezes the service and its store in turn, while the clients continue to send.
 *
 * The law has no term from a measurement. An arrival in a freeze waits for the end of that freeze, and each other arrival has
 * no wait. Thus the arrival times and the plan give each quantile of the latency before the run. No arrival fails, because a
 * freeze of half a second is shorter than each timer of the service and of its driver.
 */

/** This rung is the load of the chaos cell: 100 tenants, with 10 of them active. */
export const CHAOS_RUNG: Rung = RUNGS[2]!;

/** A chaos plan is the freezes of a run as data. The same plan always gives the same freezes. */
export interface ChaosPlan {
  readonly seed: string;
  /** This time is the length of the schedule of each run, in s. The first 2 s and the last 4 s have no new freeze. */
  readonly seconds: number;
  /** This rate is the freezes that start each second, on average. */
  readonly rate: number;
  /** This time is the length of one freeze, in ms. Two freezes that overlap make one longer freeze. */
  readonly width: number;
}

/** This plan is the one of the chaos cell. */
export const CHAOS_PLAN: ChaosPlan = { seed: "chaos.100.a", seconds: 20, rate: 0.35, width: 500 };

/** This time is the start of a run with no freeze, in s: the sidecars get their orders in it. */
const HEAD = 2;

/** This time is the end of a run with no new freeze, in s: the arrivals of the last freeze get their replies in it. */
const TAIL = 4;

/** This function gives the freezes of a plan, of the service and of the store in turn. It throws a `RangeError` for a plan with no freeze. */
export const chaosPulses = (plan: ChaosPlan): readonly FaultPulse[] => {
  const quiet = (seconds: number) => constant(0, seconds * 1_000);
  if (!(plan.seconds > HEAD + TAIL)) throw new RangeError(`the schedule has ${plan.seconds} s, wanted more than ${HEAD + TAIL} s`);
  const profile = [...quiet(HEAD), ...constant(plan.rate, (plan.seconds - HEAD - TAIL) * 1_000), ...quiet(TAIL)];
  const windows = failureWindows(profile, { action: { kind: "stall", ms: plan.width }, widthMs: plan.width, seed: plan.seed });
  if (windows.length === 0) throw new RangeError(`the seed ${plan.seed} gives no freeze`);
  return windows.map(({ window }, at) => ({ from: window.from, to: window.to, place: at % 2 === 0 ? { hop: "reference" } : "target" }));
};

/** This record is what the law gives for a plan: each time is in ms. */
export interface ChaosLaw {
  /** This count is the arrivals of one run. */
  readonly planned: number;
  /** This count is the arrivals of one run that come in a freeze. */
  readonly held: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

/** This function gives the wait of an arrival: the time to the end of its freeze, or 0 outside each freeze. */
export const waitOf = (pulses: readonly FaultPulse[], at: number): number => {
  const pulse = pulses.find(({ from, to }) => at >= from && at < to);
  return pulse === undefined ? 0 : pulse.to - at;
};

/** This function gives the law of some freezes for the arrivals at `times`. */
export const chaosLaw = (pulses: readonly FaultPulse[], times: readonly number[]): ChaosLaw => {
  const waits = times.map((at) => waitOf(pulses, at));
  return {
    planned: times.length,
    held: waits.filter((wait) => wait > 0).length,
    p95: quantile(waits, 0.95, "nearest-rank"),
    p99: quantile(waits, 0.99, "nearest-rank"),
    max: waits.reduce((most, wait) => Math.max(most, wait), 0),
  };
};

/** This function gives the load of each active tenant for a plan. Each tenant has its own seed. */
const loadOf = (rung: Rung, plan: ChaosPlan) =>
  Array.from({ length: activeOf(rung) }, (_, index) => ({
    profile: constant(TENANT_RATE, plan.seconds * 1_000),
    options: { arrivals: "poisson" as const, seed: `CHAOS.${rung.tenants}.${tenantName(index)}` },
  }));

/** This function gives the time of each arrival of a run, in ms from its start, for each tenant in turn. */
export const chaosTimes = (rung: Rung, plan: ChaosPlan): readonly number[] => loadOf(rung, plan).flatMap(({ profile, options }) => schedule(profile, options).times);

/** This time is the most that a signal of a freeze comes after its instant, in ms (`PULSE_LATE` of the harness). A late stop makes each wait shorter. */
const EARLY = 25;

/**
 * This time is the most that a reply comes after its wait, in ms. The parts are a late start (25 ms), the queue of the held
 * requests of one tenant, and the pause of a hosted runner.
 */
const SLACK = 100;

/** This function gives the cell of a plan on a rung. Its bands come from the law, and its limit of failures is the one of the rung. */
export const chaosCell = (rung: Rung, plan: ChaosPlan): Cell => {
  const calm = ladderCell(rung);
  if (calm.prediction.detects !== null) throw new Error("a rung of the ladder is a measurement");
  const pulses = chaosPulses(plan);
  const law = chaosLaw(pulses, chaosTimes(rung, plan));
  const loads = loadOf(rung, plan);
  const band = (at: number, value: number) => ({ quantile: at, low: ms(Math.max(0, Math.floor(value - EARLY))), high: ms(Math.ceil(value + SLACK)) });
  return {
    ...calm,
    name: `CHAOS.${rung.tenants}, ${rung.tenants} tenants and ${activeOf(rung)} active for ${plan.seconds} s, ${pulses.length} freezes of the reference service and its MongoDB in turn`,
    probe: { ...calm.probe, streams: (calm.probe.streams ?? []).map((stream, index) => ({ ...stream, plan: loads[index]! })) },
    fault: "pulses",
    pulses,
    prediction: {
      detects: null,
      window: q(plan.seconds * 2 + 20),
      why: `an arrival in a freeze waits for its end, and no arrival fails: ${law.held} of ${law.planned} arrivals of a run come in a freeze, thus p95 is ${law.p95.toFixed(0)} ms and p99 is ${law.p99.toFixed(0)} ms, with up to ${SLACK} ms for the queue behind a freeze`,
      load: { lag: calm.prediction.load!.lag, bands: [band(0.95, law.p95), band(0.99, law.p99)], failures: calm.prediction.load!.failures! },
    },
  };
};

/** These are the chaos cells. The night does them after the rungs of the ladder. */
export const CHAOS_CELLS: readonly Cell[] = [chaosCell(CHAOS_RUNG, CHAOS_PLAN)];

/** These options tell where the telemetry goes. The default is the registered provider. */
export interface ChaosTelemetryOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

const planSchema = z.object({ seed: z.string().min(1), seconds: z.number().int().min(HEAD + TAIL + 1).max(600), rate: z.number().positive().max(2), width: z.number().int().min(50).max(5_000) });

/**
 * This function gives the procedure `lab.chaos.law`: a plan in, and its freezes with their law out. A caller can thus see the
 * prediction of a plan before a run of it. `lab.chaos.freezes` counts the freezes by their place (`lab.chaos.place`).
 */
export const chaosProcedures = (options: ChaosTelemetryOptions = {}) => {
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const freezes = (options.meter ?? metrics.getMeter("@systems/cells")).createCounter("lab.chaos.freezes", { unit: "{freeze}", description: "The freezes of the chaos plans that got a law." });
  return [
    defineProcedure({
      path: ["lab", "chaos", "law"],
      input: z.object({ plan: planSchema.default(CHAOS_PLAN), tenants: z.number().int().positive().max(1_000).default(CHAOS_RUNG.tenants) }),
      output: z.object({
        freezes: z.array(z.object({ from: z.number(), to: z.number(), place: z.enum(["service", "store"]) })),
        law: z.object({ planned: z.number(), held: z.number(), p95: z.number(), p99: z.number(), max: z.number() }),
      }),
      metadata: { description: "This procedure gives the freezes of a seeded chaos plan, and the latency that the law gives for them.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async ({ plan, tenants }) =>
        tracer.startActiveSpan("lab.chaos.law", { attributes: { "lab.chaos.seed": plan.seed, "lab.chaos.tenants": tenants } }, (span) => {
          try {
            const pulses = chaosPulses(plan);
            const law = chaosLaw(pulses, chaosTimes({ tenants, availability: CHAOS_RUNG.availability }, plan));
            const named = pulses.map(({ from, to, place }) => ({ from, to, place: place === "target" ? ("store" as const) : ("service" as const) }));
            for (const { place } of named) freezes.add(1, { "lab.chaos.place": place });
            span.setAttributes({ "lab.chaos.count": named.length, "lab.chaos.held": law.held, "lab.chaos.planned": law.planned });
            return { freezes: named, law };
          } catch (error) {
            span.recordException(error instanceof Error ? error : String(error));
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw error;
          } finally {
            span.end();
          }
        }),
    }),
  ];
};
