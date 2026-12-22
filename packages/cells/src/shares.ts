/**
 * The procedures of the lab of the memory shares (SYS-169). The lab itself is plain functions in
 * `@mark1russell7/harness/shares`. A host adds the interceptors of its calls, thus this module gives
 * only the telemetry of the lab. That is a span for each sweep and each check, and the counts of their answers.
 */
import type { ShareBrokers, ShareCheck, ShareEvent, SharesTopology } from "@mark1russell7/harness/shares";
import {
  NO_FAULTS,
  SHARES_END,
  SHARES_JOBS,
  SHARES_TOPOLOGY,
  SHARES_TRACE_FORMAT,
  SHARE_CHECKS,
  referenceBrokers,
  sharesFindings,
  sharesTrace,
  sweepShares,
} from "@mark1russell7/harness/shares";
import type { Meter, Span, Tracer } from "@opentelemetry/api";
import { SpanStatusCode, metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, ServerError, defineProcedure } from "@procedures/client";
import { z } from "zod";

/** The brokers that the lab knows by name. `no-silence` is the control: the lab must fail it. */
export const SHARE_BROKERS: Readonly<Record<string, ShareBrokers>> = {
  reference: referenceBrokers(),
  "no-silence": referenceBrokers(["silence"]),
};

const mib = z.number().int().positive();
const time = z.number().nonnegative();
const name = z.string().min(1).max(128);

const topologySchema = z.object({
  host: name,
  memory: mib,
  children: z.array(z.object({ name, kind: z.enum(["daemon", "pool"]), floor: mib, most: mib, slot: mib.optional() })).min(1),
  tick: z.number().positive(),
  silence: z.number().positive(),
  latency: time,
});

const eventSchema = z.discriminatedUnion("ev", [
  z.object({ ev: z.literal("limit"), at: time, child: name, limit: z.number().nonnegative() }),
  z.object({ ev: z.literal("word"), at: time, child: name, sent: time, limit: z.number().nonnegative() }),
  z.object({ ev: z.literal("start"), at: time, child: name, job: z.number().int().nonnegative(), memory: mib, slot: z.number().int().nonnegative().optional() }),
  z.object({ ev: z.literal("end"), at: time, child: name, job: z.number().int().nonnegative() }),
]);

const findingSchema = z.object({ check: z.enum(SHARE_CHECKS), at: time, child: name, why: z.string() });
const countSchema = z.number().int().nonnegative();

/** This function removes the keys with the value `undefined`: the types of the lab do not permit them. */
const topologyOf = (input: z.infer<typeof topologySchema>): SharesTopology => ({
  ...input,
  children: input.children.map(({ slot, ...child }) => (slot === undefined ? child : { ...child, slot })),
});
const eventOf = (input: z.infer<typeof eventSchema>): ShareEvent => {
  if (input.ev !== "start") return input;
  const { slot, ...event } = input;
  return slot === undefined ? event : { ...event, slot };
};

/** These options tell the brokers of the lab and where its telemetry goes. The default is the registered provider. */
export interface ShareLabOptions {
  /** These brokers join `SHARE_BROKERS`. An adapter of a real daemon goes here. */
  readonly brokers?: Readonly<Record<string, ShareBrokers>>;
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the lab.
 *
 * - `lab.shares.sweep` operates a pair of brokers against each plan, and counts the runs that break a check.
 * - `lab.shares.trace` gives the trace of the run with no fault.
 * - `lab.shares.check` gives the findings of a trace, for example from a lab of real daemons.
 *
 * `lab.shares.runs` counts the runs with `lab.shares.brokers`, and `lab.shares.broken` counts the runs that break each
 * check, with `lab.shares.check`. A sweep or a check with a finding has a span with the status of an error.
 */
export const shareProcedures = (options: ShareLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const all: Readonly<Record<string, ShareBrokers>> = { ...SHARE_BROKERS, ...options.brokers };
  const runs = meter.createCounter("lab.shares.runs", { unit: "{run}", description: "The runs of the lab of the memory shares." });
  const broken = meter.createCounter("lab.shares.broken", { unit: "{run}", description: "The runs that break a check of the lab of the memory shares." });
  const brokersOf = (key: string): ShareBrokers => {
    const found = Object.hasOwn(all, key) ? all[key] : undefined;
    if (found === undefined) throw new ServerError(`the lab has no brokers ${JSON.stringify(key)}, it has ${Object.keys(all).join(", ")}`, "NOT_FOUND", false);
    return found;
  };
  /** This function does work in a span. The work gives the breaks of each check, and one or more of them is an error. */
  const spanned = <T>(title: string, work: (span: Span) => { readonly answer: T; readonly counts: Readonly<Record<ShareCheck, number>> }): T =>
    tracer.startActiveSpan(title, (span) => {
      try {
        const { answer, counts } = work(span);
        for (const check of SHARE_CHECKS) span.setAttribute(`lab.shares.broken.${check}`, counts[check]);
        if (SHARE_CHECKS.some((check) => counts[check] > 0)) span.setStatus({ code: SpanStatusCode.ERROR, message: "a check of the memory shares is broken" });
        return answer;
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  const brokers = z.string().min(1).max(128).default("reference");
  return [
    defineProcedure({
      path: ["lab", "shares", "sweep"],
      input: z.object({ brokers, drawn: z.number().int().min(0).max(5_000).default(200), seed: z.string().max(128).default("shares") }),
      output: z.object({
        runs: countSchema,
        broken: z.object({ sum: countSchema, silence: countSchema, slot: countSchema }),
        stuck: countSchema,
        first: z.object({ plan: z.unknown(), findings: z.array(findingSchema) }).nullable(),
      }),
      metadata: {
        description: "This procedure loses, doubles and delays the messages of a pair of brokers, and counts the runs that break a check of the memory.",
        effects: { reads: [], writes: [], idempotent: true },
      },
      handler: async (input) =>
        spanned("lab.shares.sweep", (span) => {
          const sweep = sweepShares(brokersOf(input.brokers), { topology: SHARES_TOPOLOGY, jobs: SHARES_JOBS, end: SHARES_END }, { drawn: input.drawn, seed: input.seed });
          const which = { "lab.shares.brokers": input.brokers };
          span.setAttributes({ ...which, "lab.shares.runs": sweep.runs, "lab.shares.stuck": sweep.stuck });
          runs.add(sweep.runs, which);
          for (const check of SHARE_CHECKS) if (sweep.broken[check] > 0) broken.add(sweep.broken[check], { ...which, "lab.shares.check": check });
          return { answer: { ...sweep, first: sweep.first === null ? null : { plan: sweep.first.plan, findings: [...sweep.first.findings] } }, counts: sweep.broken };
        }),
    }),
    defineProcedure({
      path: ["lab", "shares", "trace"],
      input: z.object({ brokers }),
      output: z.object({ format: z.literal(SHARES_TRACE_FORMAT), topology: topologySchema, events: z.array(eventSchema) }),
      metadata: { description: "This procedure gives the topology of the lab and the trace of its run with no fault.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async (input) => {
        const { events } = sharesTrace(brokersOf(input.brokers), { topology: SHARES_TOPOLOGY, jobs: SHARES_JOBS, end: SHARES_END, plan: NO_FAULTS });
        return { format: SHARES_TRACE_FORMAT as typeof SHARES_TRACE_FORMAT, topology: { ...SHARES_TOPOLOGY, children: [...SHARES_TOPOLOGY.children] }, events: [...events] };
      },
    }),
    defineProcedure({
      path: ["lab", "shares", "check"],
      input: z.object({ format: z.literal(SHARES_TRACE_FORMAT), topology: topologySchema, events: z.array(eventSchema) }),
      output: z.object({ findings: z.array(findingSchema) }),
      metadata: { description: "This procedure gives each break of the memory checks in a trace.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async (input) =>
        spanned("lab.shares.check", (span) => {
          const findings = sharesFindings(topologyOf(input.topology), input.events.map(eventOf));
          const counts = Object.fromEntries(SHARE_CHECKS.map((check) => [check, findings.filter((finding) => finding.check === check).length])) as Record<ShareCheck, number>;
          span.setAttribute("lab.shares.events", input.events.length);
          return { answer: { findings: [...findings] }, counts };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the lab, for a host or for a call in process. */
export const shareRegistry = (options: ShareLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(shareProcedures(options));
  return registry;
};
