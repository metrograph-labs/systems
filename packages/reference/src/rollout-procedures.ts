/**
 * The procedures of a rollout from cell to cell (SYS-168). They read data and start nothing.
 *
 * - `service.rollout.check` gives the problems of a plan, before a program does it.
 * - `service.rollout.state` gives the version of each cell and the next step, from the plan and its events.
 *
 * The program that deploys has the credentials of its cells. Thus the start of a rollout stays in that program.
 */
import type { CanaryVerdict } from "@mark1russell7/service/canary";
import type { RolloutEvent, RolloutPlan, RolloutState, RolloutStep, RolloutUndo } from "@mark1russell7/service/rollout";
import { ROLLOUT_FORMAT, ROLLOUT_UNDOS, rolloutProblems, rolloutState } from "@mark1russell7/service/rollout";
import { ServerError, defineProcedure } from "@procedures/client";
import { z } from "zod";

const text = z.string().max(1024);
const count = z.number().int().nonnegative();
const quantity = z.object({ value: z.number(), unit: text });
const baseline = z.enum(["required", "none"]);

const planSchema = z.object({
  format: z.literal(ROLLOUT_FORMAT),
  name: text,
  from: text,
  to: text,
  cells: z.array(text).max(1000),
  deploy: quantity,
  gate: z.object({ trials: z.number(), limit: z.number(), deadline: quantity, baseline, z: z.number().optional(), every: quantity, timeout: quantity }),
  undo: z.enum(ROLLOUT_UNDOS as readonly [RolloutUndo]),
}) satisfies z.ZodType<RolloutPlan>;

const arm = z.object({ passed: count, failed: count, indeterminate: count, low: z.number(), high: z.number() });
const verdict = z.object({
  name: text,
  outcome: z.enum(["ok", "failed", "indeterminate"]),
  reason: z.enum(["under-limit", "over-limit", "holds-limit", "baseline-differs", "deadline", "stopped"]),
  canary: arm,
  baseline: arm,
  took: z.number(),
}) satisfies z.ZodType<CanaryVerdict>;

const eventSchema = z.discriminatedUnion("ev", [
  z.object({ ev: z.literal("deploy"), cell: text, version: text, outcome: z.enum(["ok", "failed"]), error: z.string().nullable() }),
  z.object({ ev: z.literal("gate"), cell: text, verdict }),
]) satisfies z.ZodType<RolloutEvent>;

const stepSchema = z.discriminatedUnion("do", [
  z.object({ do: z.literal("deploy"), cell: text, version: text }),
  z.object({ do: z.literal("gate"), cell: text, baseline: text.nullable() }),
  z.object({ do: z.literal("end"), outcome: z.enum(["done", "refused", "stuck"]), cell: text.nullable(), reason: z.string().nullable() }),
]) satisfies z.ZodType<RolloutStep>;

const stateSchema = z.object({ versions: z.record(z.string(), z.string().nullable()), next: stepSchema }) satisfies z.ZodType<RolloutState>;

const effects = { reads: [], writes: [], idempotent: true };

/** This function gives the procedures of a rollout, for a registry of `@procedures/client`. */
export const rolloutProcedures = () => [
  defineProcedure({
    path: ["service", "rollout", "check"],
    input: z.object({ plan: planSchema }),
    output: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
    metadata: { description: "This procedure gives each problem of a rollout plan, for example a gate that cannot pass.", effects },
    handler: async (input) => {
      const problems = rolloutProblems(input.plan);
      return { ok: problems.length === 0, problems };
    },
  }),
  defineProcedure({
    path: ["service", "rollout", "state"],
    input: z.object({ plan: planSchema, events: z.array(eventSchema).max(10_000) }),
    output: stateSchema,
    metadata: { description: "This procedure gives the version of each cell and the next step of a rollout, from its plan and its events.", effects },
    handler: async (input) => {
      try {
        return rolloutState(input.plan, input.events);
      } catch (error) {
        throw new ServerError((error as RangeError).message, "BAD_REQUEST", false);
      }
    },
  }),
];
