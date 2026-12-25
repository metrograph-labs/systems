import type { Meter, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import type { CauseRow } from "./causes.ts";
import { CAUSE_CHECKS, CAUSE_CLASSES, NO_ADD_ON, causeFindings, causeSweep, referencePort } from "./causes.ts";
import { asyncLabSpans, countsOf } from "./lab-span.ts";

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
  const judged = (rows: readonly CauseRow[]) => {
    const findings = causeFindings(rows);
    return { findings: [...findings], counts: countsOf(CAUSE_CHECKS, findings) };
  };
  return [
    defineProcedure({
      path: ["lab", "causes", "sweep"],
      input: z.object({
        runs: z.number().int().min(1).max(1000).default(200),
        seed: z.string().max(128).default("causes"),
        causes: z.array(cause).min(1).max(CAUSE_CLASSES.length).default([...CAUSE_CLASSES]),
        port: z.enum(["reference", "none"]).default("reference"),
        misread: z.object({ cause, as: cause }).nullable().default(null),
      }),
      output: z.object({ rows: z.array(rowSchema), findings: z.array(findingSchema) }),
      metadata: { description: "This procedure injects each class of network fault under a loop with a diagnosis port. It gives the rates of the correct and the harmful actions.", effects },
      handler: (input) =>
        spanned("lab.causes.sweep", async (span) => {
          const rows = await causeSweep({ runs: input.runs, seed: input.seed, causes: input.causes, port: input.port === "none" ? NO_ADD_ON : referencePort(input.misread) });
          span.setAttributes({ "lab.causes.port": input.port, "lab.causes.runs": rows.reduce((sum, row) => sum + row.runs, 0) });
          for (const row of rows) {
            const which = { "lab.causes.cause": row.cause, "lab.causes.port": input.port };
            runs.add(row.runs, which);
            correct.add(row.correct.count, which);
            harmful.add(row.harm.count, which);
          }
          const { findings, counts } = judged(rows);
          return { answer: { rows: [...rows], findings }, counts };
        }),
    }),
    defineProcedure({
      path: ["lab", "causes", "check"],
      input: z.object({ rows: z.array(rowSchema).max(CAUSE_CLASSES.length) }),
      output: z.object({ findings: z.array(findingSchema) }),
      metadata: { description: "This procedure gives each cell of the causes that breaks a law.", effects },
      handler: (input) =>
        spanned("lab.causes.check", async () => {
          const { findings, counts } = judged(input.rows);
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
