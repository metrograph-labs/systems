import type { PortOptions } from "@mark1russell7/service/diagnosis";
import type { Meter, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { NETDIAG_LIMITS, NETDIAG_OPTIONS, netdiagPort } from "./cause-netdiag.ts";
import type { CauseClass, CauseLimit, CausePort, CauseRow, Misread } from "./causes.ts";
import { CAUSE_CHECKS, CAUSE_CLASSES, CAUSE_LIMITS, CAUSE_OPTIONS, NO_ADD_ON, causeFindings, causeSweep, referencePort } from "./causes.ts";
import { asyncLabSpans, countsOf } from "./lab-span.ts";

/** These are the add-ons of the lab. Each one has its options and its own limits, because the limits are reads of that add-on. */
const ADD_ONS = {
  reference: { port: referencePort, options: CAUSE_OPTIONS, limits: CAUSE_LIMITS },
  netdiag: { port: netdiagPort, options: NETDIAG_OPTIONS, limits: NETDIAG_LIMITS },
  none: { port: () => NO_ADD_ON, options: CAUSE_OPTIONS, limits: CAUSE_LIMITS },
} satisfies Record<string, { readonly port: (misread: Misread | null) => CausePort; readonly options: PortOptions; readonly limits: Readonly<Record<CauseClass, CauseLimit>> }>;
const addOn = z.enum(["reference", "netdiag", "none"]).default("reference");

const count = z.number().int().nonnegative();
const part = z.number().min(0).max(1);
const cause = z.enum(CAUSE_CLASSES);
const rate = z.object({ count, rate: part, low: part, high: part });
const rowSchema = z.object({ cause, runs: z.number().int().positive(), correct: rate, harm: rate, back: z.number().nonnegative(), unpaid: count });
const findingSchema = z.object({ check: z.enum(CAUSE_CHECKS), cause, why: z.string() });
const effects = { reads: [], writes: [], idempotent: true };

/** These options tell where the telemetry of the lab goes. The default is the registered provider. */
export interface CauseLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the lab of the causes.
 *
 * - `lab.causes.sweep` operates one cell for each class of fault, and gives the rates and the cells that break a law.
 * - `lab.causes.check` gives the cells that break a law in the rows of another lab, for example a lab of real networks.
 *
 * `port` selects the add-on: the reference add-on, netdiag with its real readers, catalog and policy, or no add-on. Each add-on has
 * its own limits.
 *
 * `lab.causes.runs` counts the runs with `lab.causes.cause`. `lab.causes.correct` and `lab.causes.harmful` count the runs with
 * a correct first action and the runs with a harmful action. A cell that breaks a law gives its span the status of an error.
 */
export const causeProcedures = (options: CauseLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const counter = (name: string, description: string) => meter.createCounter(`lab.causes.${name}`, { unit: "{run}", description });
  const runs = counter("runs", "The runs of the lab of the causes.");
  const correct = counter("correct", "The runs with a correct first action.");
  const harmful = counter("harmful", "The runs with one harmful action or more.");
  const spanned = asyncLabSpans(tracer, "lab.causes", CAUSE_CHECKS, "a cell of the causes breaks a law");
  const judged = (rows: readonly CauseRow[], port: keyof typeof ADD_ONS) => {
    const findings = causeFindings(rows, ADD_ONS[port].limits);
    return { findings: [...findings], counts: countsOf(CAUSE_CHECKS, findings) };
  };
  return [
    defineProcedure({
      path: ["lab", "causes", "sweep"],
      input: z.object({
        runs: z.number().int().min(1).max(1000).default(200),
        seed: z.string().max(128).default("causes"),
        causes: z.array(cause).min(1).max(CAUSE_CLASSES.length).default([...CAUSE_CLASSES]),
        port: addOn,
        misread: z.object({ cause, as: cause }).nullable().default(null),
      }),
      output: z.object({ rows: z.array(rowSchema), findings: z.array(findingSchema) }),
      metadata: { description: "This procedure injects each class of network fault under a loop with a diagnosis port. It gives the rates of the correct and the harmful actions.", effects },
      handler: (input) =>
        spanned("lab.causes.sweep", async (span) => {
          const rows = await causeSweep({ runs: input.runs, seed: input.seed, causes: input.causes, port: ADD_ONS[input.port].port(input.misread), options: ADD_ONS[input.port].options });
          span.setAttributes({ "lab.causes.port": input.port, "lab.causes.runs": rows.reduce((sum, row) => sum + row.runs, 0) });
          for (const row of rows) {
            const which = { "lab.causes.cause": row.cause, "lab.causes.port": input.port };
            runs.add(row.runs, which);
            correct.add(row.correct.count, which);
            harmful.add(row.harm.count, which);
          }
          const { findings, counts } = judged(rows, input.port);
          return { answer: { rows: [...rows], findings }, counts };
        }),
    }),
    defineProcedure({
      path: ["lab", "causes", "check"],
      input: z.object({ rows: z.array(rowSchema).max(CAUSE_CLASSES.length), port: addOn }),
      output: z.object({ findings: z.array(findingSchema) }),
      metadata: { description: "This procedure gives each cell of the causes that breaks a law.", effects },
      handler: (input) =>
        spanned("lab.causes.check", async (span) => {
          span.setAttribute("lab.causes.port", input.port);
          const { findings, counts } = judged(input.rows, input.port);
          return { answer: { findings }, counts };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the lab, for a host or for a call in process. */
export const causeRegistry = (options: CauseLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(causeProcedures(options));
  return registry;
};
