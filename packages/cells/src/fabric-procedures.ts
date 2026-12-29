import { CELL_RECORD_FORMAT } from "@mark1russell7/harness";
import type { Meter, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { HZ } from "./catalog.ts";
import { fabricClocks, readFabric, type FabricCellRecord } from "./fabric-clocks.ts";
import { labSpans, type LabWork } from "./lab-span.ts";

const hz = z.number().int().positive().default(HZ);
const effects = { reads: [], writes: [], idempotent: true };
const time = z.number().nonnegative();
const stamp = z.looseObject({ ev: z.string() });
const sessions = z.record(z.string(), z.number());

/** The parts of a record that the read takes. The other parts of `loom.cell-record/1` pass with no check of their shape. */
const recordSchema = z.looseObject({
  format: z.literal(CELL_RECORD_FORMAT),
  code: z.object({ commit: z.string(), dirty: z.boolean() }).optional(),
  cell: z.looseObject({
    name: z.string().max(256),
    fault: z.string(),
    probe: z.looseObject({ mode: z.string() }),
    prediction: z.looseObject({ detects: z.boolean().nullable() }),
  }),
  manifests: z.array(z.looseObject({ target: z.looseObject({ image: z.string() }), harness: z.looseObject({}), client: z.looseObject({ image: z.string() }) })),
  runs: z.array(
    z.looseObject({
      environment: z.number().int(),
      index: z.number().int(),
      events: z.array(stamp),
      kernel: z.array(stamp),
      fault: z.object({ t0: z.number(), t1: z.number() }).nullable(),
      fabric: z.looseObject({ routes: z.array(z.looseObject({ leaf: z.string(), t: z.number() })), established: z.object({ before: sessions, after: sessions }) }).optional(),
    }),
  ),
});

const clockSchema = z.object({ name: z.enum(["bfd", "bgp", "tcp"]), acts: z.string(), formula: z.string(), low: time, high: time });
const runSchema = z.object({
  cell: z.string(),
  run: z.string(),
  moved: z.object({ leaf1: z.number().nullable(), leaf2: z.number().nullable() }).nullable(),
  elapsed: z.number().nullable(),
  retransmissions: z.number().int().nonnegative(),
  finding: z.string().nullable(),
  void: z.string().nullable(),
});

/** These options tell where the telemetry of the lab goes. The default is the registered provider. */
export interface FabricLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the three clocks of a routed fabric.
 *
 * - `lab.fabric.clocks` gives the prediction of BFD, the hold timer of BGP and the retransmissions of TCP before a run.
 * - `lab.fabric.read` gives each difference between the records of the fabric cells and the prediction.
 *
 * `lab.fabric.reads` counts the reads with `lab.fabric.held`. A read with a problem has a span with the status of an
 * error. `lab.fabric.duration` holds the time of each handler with its procedure. A handler that throws also has
 * `error.type`.
 */
export const fabricProcedures = (options: FabricLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const reads = meter.createCounter("lab.fabric.reads", { unit: "{read}", description: "The reads of the records of the fabric cells." });
  const duration = meter.createHistogram("lab.fabric.duration", {
    unit: "s",
    description: "The time of a call of a procedure of the fabric lab.",
    advice: { explicitBucketBoundaries: [0.001, 0.003, 0.01, 0.03, 0.1, 0.3, 1, 3] },
  });
  const inSpan = labSpans(options.tracer ?? trace.getTracer("@systems/cells"), "lab.fabric", ["order"], "the records of the fabric cells do not obey the prediction");
  /** This function does the work of a procedure in its span, and records its time inside the span. */
  const timed = <Answer>(title: string, work: Parameters<typeof inSpan<Answer>>[1]): Answer =>
    inSpan(title, (span): LabWork<Answer, "order"> => {
      const started = performance.now();
      const record = (error: { readonly "error.type"?: string }): void => duration.record((performance.now() - started) / 1000, { "lab.fabric.procedure": title, ...error });
      try {
        const done = work(span);
        record({});
        return done;
      } catch (error) {
        record({ "error.type": error instanceof Error ? error.name : "_OTHER" });
        throw error;
      }
    });
  return [
    defineProcedure({
      path: ["lab", "fabric", "clocks"],
      input: z.object({ hz }),
      output: z.object({ clocks: z.array(clockSchema) }),
      metadata: { description: "This procedure gives the time in which BFD, the hold timer of BGP and the retransmissions of TCP each find a silent router.", effects },
      handler: async (input) =>
        timed("lab.fabric.clocks", (span) => {
          span.setAttribute("lab.fabric.hz", input.hz);
          return { answer: { clocks: [...fabricClocks(input.hz)] }, counts: { order: 0 } };
        }),
    }),
    defineProcedure({
      path: ["lab", "fabric", "read"],
      input: z.object({ hz, records: z.array(recordSchema) }),
      output: z.object({ runs: z.array(runSchema), decisions: z.record(z.string(), z.string()), problems: z.array(z.string()) }),
      metadata: { description: "This procedure gives each difference between the records of the fabric cells and the predicted order of the three clocks.", effects },
      handler: async (input) =>
        timed("lab.fabric.read", (span) => {
          const { runs, decisions, problems } = readFabric(input.records as unknown as FabricCellRecord[], input.hz);
          span.setAttributes({ "lab.fabric.records": input.records.length, "lab.fabric.runs": runs.length });
          reads.add(1, { "lab.fabric.held": problems.length === 0 });
          return {
            answer: { runs: runs.map((run) => ({ ...run, moved: run.moved === null ? null : { ...run.moved } })), decisions: { ...decisions }, problems: [...problems] },
            counts: { order: problems.length },
          };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the fabric lab, for a host or for a call in process. */
export const fabricRegistry = (options: FabricLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(fabricProcedures(options));
  return registry;
};
