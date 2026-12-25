import { NO_FAULTS } from "@mark1russell7/harness/shares";
import type { Meter, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import type { ElectionAct } from "./elections.ts";
import { ELECTIONS_ACTS, ELECTIONS_RUN, ELECTIONS_TRACE_FORMAT, ELECTION_CHECKS, ELECTION_GROUP, ELECTION_RULES, electionFindings, electionsTrace, sweepElections } from "./elections.ts";
import { asyncLabSpans, countsOf } from "./lab-span.ts";

const count = z.number().int().nonnegative();
const time = z.number().nonnegative();
const host = z.enum(ELECTION_GROUP);
const target = z.enum([...ELECTION_GROUP, "leader", "follower"]);
const broken = z.array(z.enum(ELECTION_RULES)).max(ELECTION_RULES.length).default([]);
const text = z.string().max(256);
const compactAfter = z.number().int().positive().max(100_000).optional();

const actSchema: z.ZodType<ElectionAct> = z.discriminatedUnion("act", [
  z.object({ at: time, act: z.enum(["stop", "cut"]), host: target }),
  z.object({ at: time, act: z.literal("step"), host: target, by: z.number() }),
  z.object({ at: time, act: z.enum(["heal", "wake", "add", "remove"]) }),
]);
const eventSchema = z.discriminatedUnion("ev", [
  z.object({ ev: z.literal("act"), at: time, act: z.enum(["stop", "cut", "step", "heal", "wake", "add", "remove"]), host: host.optional(), by: z.number().optional() }),
  z.object({ ev: z.literal("epoch"), at: time, host, epoch: count }),
  z.object({ ev: z.literal("kept"), at: time, host, seq: count, what: text }),
  z.object({ ev: z.literal("job"), at: time, host, job: count, act: z.enum(["start", "end", "stop"]) }),
  z.object({ ev: z.literal("log"), at: time, host, events: z.array(text), base: count.optional(), old: z.array(z.object({ seq: count, what: text })).optional() }),
]);
const findingSchema = z.object({ check: z.enum(ELECTION_CHECKS), at: time, why: z.string() });
const effects = { reads: [], writes: [], idempotent: true };

/** These options tell where the telemetry of the lab goes. The default is the registered provider. */
export interface ElectionLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the lab of an elected arbiter.
 *
 * - `lab.elections.sweep` operates the hosts with each set of acts, and counts the runs that break a check.
 * - `lab.elections.trace` gives the trace of the run with the acts of the input and no other fault.
 * - `lab.elections.check` gives the findings of a trace, for example from a lab of real hosts.
 *
 * `lab.elections.runs` counts the runs with `lab.elections.rules`, the rules that the hosts follow. `lab.elections.broken`
 * counts the runs that break each check, with `lab.elections.check`. A sweep or a check with a finding has a span with the
 * status of an error.
 */
export const electionProcedures = (options: ElectionLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const runs = meter.createCounter("lab.elections.runs", { unit: "{run}", description: "The runs of the lab of an elected arbiter." });
  const breaks = meter.createCounter("lab.elections.broken", { unit: "{run}", description: "The runs that break a check of the lab of an elected arbiter." });
  const spanned = asyncLabSpans(tracer, "lab.elections", ELECTION_CHECKS, "a check of the elections is broken");
  return [
    defineProcedure({
      path: ["lab", "elections", "sweep"],
      input: z.object({ broken, drawn: z.number().int().min(0).max(20).default(2), seed: z.string().max(128).default("elections"), compactAfter }),
      output: z.object({
        runs: count,
        broken: z.object({ leader: count, decision: count, owner: count }),
        moved: count,
        halted: count,
        stuck: count,
        shortened: count,
        first: z.object({ acts: z.array(actSchema), plan: z.unknown(), findings: z.array(findingSchema) }).nullable(),
      }),
      metadata: {
        description: "This procedure stops the leader of three voters, cuts links, steps clocks and replaces a lost voter. It counts the runs that break a check.",
        effects,
      },
      handler: (input) =>
        spanned("lab.elections.sweep", async (span) => {
          const sweep = await sweepElections(input.broken, { drawn: input.drawn, seed: input.seed, compactAfter: input.compactAfter });
          const which = { "lab.elections.rules": ELECTION_RULES.filter((rule) => !input.broken.includes(rule)).join(",") };
          span.setAttributes({ ...which, "lab.elections.runs": sweep.runs, "lab.elections.moved": sweep.moved, "lab.elections.halted": sweep.halted, "lab.elections.stuck": sweep.stuck, "lab.elections.shortened": sweep.shortened });
          runs.add(sweep.runs, which);
          for (const check of ELECTION_CHECKS) if (sweep.broken[check] > 0) breaks.add(sweep.broken[check], { ...which, "lab.elections.check": check });
          return { answer: { ...sweep, first: sweep.first === null ? null : { ...sweep.first, acts: [...sweep.first.acts], findings: [...sweep.first.findings] } }, counts: sweep.broken };
        }),
    }),
    defineProcedure({
      path: ["lab", "elections", "trace"],
      input: z.object({ broken, acts: z.array(actSchema).max(64).default([...ELECTIONS_ACTS]), compactAfter }),
      output: z.object({ format: z.literal(ELECTIONS_TRACE_FORMAT), events: z.array(eventSchema), waiting: z.array(count) }),
      metadata: { description: "This procedure gives the trace of one run of three voters, with no fault of a message.", effects },
      handler: async (input) => {
        const { format, events, waiting } = await electionsTrace({ ...ELECTIONS_RUN, acts: input.acts, plan: NO_FAULTS, compactAfter: input.compactAfter }, input.broken);
        return { format, events: events.map((event) => (event.ev === "log" ? { ...event, events: [...event.events], old: event.old && [...event.old] } : event)), waiting: [...waiting] };
      },
    }),
    defineProcedure({
      path: ["lab", "elections", "check"],
      input: z.object({ format: z.literal(ELECTIONS_TRACE_FORMAT), events: z.array(eventSchema) }),
      output: z.object({ findings: z.array(findingSchema) }),
      metadata: { description: "This procedure gives each break of the checks of the elections in a trace.", effects },
      handler: (input) =>
        spanned("lab.elections.check", async (span) => {
          const findings = electionFindings(input.events);
          span.setAttribute("lab.elections.events", input.events.length);
          return { answer: { findings: [...findings] }, counts: countsOf(ELECTION_CHECKS, findings) };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the lab, for a host or for a call in process. */
export const electionRegistry = (options: ElectionLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(electionProcedures(options));
  return registry;
};
