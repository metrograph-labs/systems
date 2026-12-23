import { NO_FAULTS } from "@mark1russell7/harness/shares";
import type { Meter, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { CLAIMS_ACTS, CLAIMS_RUN, CLAIMS_TRACE_FORMAT, CLAIM_CHECKS, CLAIM_HOSTS, CLAIM_RULES, claimFindings, claimsTrace, sweepClaims } from "./claims.ts";
import { countsOf, labSpans } from "./lab-span.ts";

const count = z.number().int().nonnegative();
const time = z.number().nonnegative();
const act = time.nullable();
const host = z.enum(CLAIM_HOSTS);
const broken = z.array(z.enum(CLAIM_RULES)).max(CLAIM_RULES.length).default([]);

const actsSchema = z.object({ cut: time, stop: act, promote: act, heal: time, wake: act });
const asked = { at: time, call: time, host, epoch: count, job: count, want: host };
const eventSchema = z.discriminatedUnion("ev", [
  z.object({ ev: z.literal("act"), at: time, act: z.enum(["cut", "stop", "promote", "heal", "wake"]) }),
  z.object({ ev: z.literal("vm"), at: time, host, job: count }),
  z.object({ ev: z.literal("epoch"), at: time, host, epoch: count, reason: z.enum(["start", "restart", "promote", "elected"]) }),
  z.object({ ev: z.literal("refused"), at: time, host, epoch: count, why: z.string().max(64) }),
  z.object({ ev: z.literal("claim"), ...asked, owner: host }),
  z.object({ ev: z.literal("open"), ...asked }),
]);
const findingSchema = z.object({ check: z.enum(CLAIM_CHECKS), at: time, why: z.string() });
const effects = { reads: [], writes: [], idempotent: true };

/** These options tell where the telemetry of the lab goes. The default is the registered provider. */
export interface ClaimLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the lab of a link cut and a promote.
 *
 * - `lab.claims.sweep` operates the two hosts with each set of acts, and counts the runs that break a check.
 * - `lab.claims.trace` gives the trace of the run with the acts of the input and no other fault.
 * - `lab.claims.check` gives the findings of a trace, for example from a lab of real hosts.
 *
 * `lab.claims.runs` counts the runs with `lab.claims.rules`, the rules that the hosts follow. `lab.claims.broken` counts
 * the runs that break each check, with `lab.claims.check`. A sweep or a check with a finding has a span with the status of an error.
 */
export const claimProcedures = (options: ClaimLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const runs = meter.createCounter("lab.claims.runs", { unit: "{run}", description: "The runs of the lab of a link cut and a promote." });
  const breaks = meter.createCounter("lab.claims.broken", { unit: "{run}", description: "The runs that break a check of the lab of a link cut and a promote." });
  const spanned = labSpans(tracer, "lab.claims", CLAIM_CHECKS, "a check of the claims is broken");
  return [
    defineProcedure({
      path: ["lab", "claims", "sweep"],
      input: z.object({ broken, drawn: z.number().int().min(0).max(100).default(4), seed: z.string().max(128).default("claims") }),
      output: z.object({
        runs: count,
        broken: z.object({ owner: count, fence: count, linearizable: count }),
        refused: count,
        stuck: count,
        first: z.object({ acts: actsSchema, plan: z.unknown(), findings: z.array(findingSchema) }).nullable(),
      }),
      metadata: {
        description: "This procedure cuts the link of two hosts, stops the primary and promotes the standby, and counts the runs that break a check of the claims.",
        effects,
      },
      handler: async (input) =>
        spanned("lab.claims.sweep", (span) => {
          const sweep = sweepClaims(input.broken, { drawn: input.drawn, seed: input.seed });
          const which = { "lab.claims.rules": CLAIM_RULES.filter((rule) => !input.broken.includes(rule)).join(",") };
          span.setAttributes({ ...which, "lab.claims.runs": sweep.runs, "lab.claims.refused": sweep.refused, "lab.claims.stuck": sweep.stuck });
          runs.add(sweep.runs, which);
          for (const check of CLAIM_CHECKS) if (sweep.broken[check] > 0) breaks.add(sweep.broken[check], { ...which, "lab.claims.check": check });
          return { answer: { ...sweep, first: sweep.first === null ? null : { ...sweep.first, findings: [...sweep.first.findings] } }, counts: sweep.broken };
        }),
    }),
    defineProcedure({
      path: ["lab", "claims", "trace"],
      input: z.object({ broken, acts: actsSchema.default({ ...CLAIMS_ACTS }) }),
      output: z.object({ format: z.literal(CLAIMS_TRACE_FORMAT), acts: actsSchema, events: z.array(eventSchema), waiting: z.array(count) }),
      metadata: { description: "This procedure gives the trace of one link cut and one promote, with no other fault.", effects },
      handler: async (input) => {
        const { format, acts, events, waiting } = claimsTrace({ ...CLAIMS_RUN, acts: input.acts, plan: NO_FAULTS }, input.broken);
        return { format, acts, events: [...events], waiting: [...waiting] };
      },
    }),
    defineProcedure({
      path: ["lab", "claims", "check"],
      input: z.object({ format: z.literal(CLAIMS_TRACE_FORMAT), events: z.array(eventSchema) }),
      output: z.object({ findings: z.array(findingSchema) }),
      metadata: { description: "This procedure gives each break of the checks of the claims in a trace.", effects },
      handler: async (input) =>
        spanned("lab.claims.check", (span) => {
          const findings = claimFindings(input.events);
          span.setAttribute("lab.claims.events", input.events.length);
          return { answer: { findings: [...findings] }, counts: countsOf(CLAIM_CHECKS, findings) };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the lab, for a host or for a call in process. */
export const claimRegistry = (options: ClaimLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(claimProcedures(options));
  return registry;
};
