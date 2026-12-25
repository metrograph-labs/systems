import { MERGE_RECORD_FORMAT, MERGE_TIMERS, SITE_LINKS, exchangeLaw, mergeLaw, mergeRecordProblems, type MergeRecord } from "@mark1russell7/harness";
import type { Meter, Span, Tracer } from "@opentelemetry/api";
import { metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { labSpans, type LabWork } from "./lab-span.ts";

const time = z.number().nonnegative();
const count = z.number().int().nonnegative();
const both = <Value extends z.ZodType>(value: Value) => z.object({ a: value, b: value });
const band = z.object({ least: time, most: time });
const effects = { reads: [], writes: [], idempotent: true };

const peerSchema = z.object({ closed: z.number(), opens: count, open: z.number(), merged: z.number(), work: time, sent: count });
/** The build record of an image, whose bases, locks and versions pin it. */
const buildSchema = z.object({ tag: z.string(), bases: z.array(z.string()), locks: z.record(z.string(), z.string()), versions: z.record(z.string(), z.string()) });
/** The parts of a record that the law reads. The other parts of `harness-merge/1` pass with no check of their shape. */
const recordSchema = z.looseObject({
  format: z.literal(MERGE_RECORD_FORMAT),
  code: z.looseObject({ commit: z.string(), dirty: z.boolean() }),
  images: z.record(z.string(), z.looseObject({ tag: z.string(), build: buildSchema.optional() })),
  document: z.string().max(256),
  links: z.object({ ab: time, ac: time, bc: time }),
  timers: z.looseObject({ connectMs: time, retryMs: time }),
  trip: time,
  reached: z.object({ b: z.boolean(), c: z.boolean() }),
  drops: z.object({ direct: count, detour: count }),
  moved: z.boolean(),
  reading: z.looseObject({ edits: count, healMs: time, branched: z.boolean(), early: count, peers: both(peerSchema) }),
});

/** These options tell where the telemetry of the lab goes. The default is the registered provider. */
export interface MergeLabOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

/**
 * This function gives the procedures of the lab of a merge after a partition (SYS-88).
 *
 * - `lab.merge.law` gives the times of a plan before a run: from the heal, and from the new connection.
 * - `lab.merge.check` gives each difference between a record of the lab and the law.
 *
 * `lab.merge.records` counts the records with their document (`lab.merge.document`) and `lab.merge.held`. A record that does not hold
 * has a span with the status of an error. `lab.merge.duration` holds the time of each handler with its procedure. A handler that
 * throws also has `error.type`. The client refuses an input of another shape before the handler, thus an interceptor of the host records that call.
 */
export const mergeProcedures = (options: MergeLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const records = meter.createCounter("lab.merge.records", { unit: "{record}", description: "The records of the lab of a merge that got a check." });
  const duration = meter.createHistogram("lab.merge.duration", {
    unit: "s",
    description: "The time of a call of a procedure of the lab of a merge.",
    advice: { explicitBucketBoundaries: [0.0001, 0.0003, 0.001, 0.003, 0.01, 0.03, 0.1] },
  });
  const inSpan = labSpans(options.tracer ?? trace.getTracer("@systems/cells"), "lab.merge", ["law"], "the record does not obey the law of the merge");
  /** This function does the work of a procedure in its span, and records its time inside the span. */
  const spanned = <Answer>(title: string, work: (span: Span) => LabWork<Answer, "law">): Answer =>
    inSpan(title, (span) => {
      const started = performance.now();
      const record = (error: { readonly "error.type"?: string }): void => duration.record((performance.now() - started) / 1000, { "lab.merge.procedure": title, ...error });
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
      path: ["lab", "merge", "law"],
      input: z.object({
        trip: z.number().positive().default(SITE_LINKS.ab),
        connectMs: time.default(MERGE_TIMERS.connectMs),
        retryMs: time.default(MERGE_TIMERS.retryMs),
        sent: both(count),
        merge: both(time).default({ a: 0, b: 0 }),
      }),
      output: z.object({ heal: both(band), exchange: both(time) }),
      metadata: { description: "This procedure gives the time from the heal of a partition to two equal documents, and the part of it after the new connection.", effects },
      handler: async (plan) =>
        spanned("lab.merge.law", (span) => {
          span.setAttributes({ "lab.merge.trip": plan.trip, "lab.merge.sent.a": plan.sent.a, "lab.merge.sent.b": plan.sent.b });
          const law = mergeLaw(plan);
          return { answer: { heal: { a: { ...law.a }, b: { ...law.b } }, exchange: { ...exchangeLaw(plan) } }, counts: { law: 0 } };
        }),
    }),
    defineProcedure({
      path: ["lab", "merge", "check"],
      input: z.object({ record: recordSchema }),
      output: z.object({ problems: z.array(z.string()) }),
      metadata: { description: "This procedure gives each difference between a record of the lab of a merge and the law of the transport.", effects },
      handler: async ({ record }) =>
        spanned("lab.merge.check", (span) => {
          const problems = mergeRecordProblems(record as unknown as MergeRecord);
          span.setAttributes({ "lab.merge.document": record.document, "lab.merge.edits": record.reading.edits });
          records.add(1, { "lab.merge.document": record.document, "lab.merge.held": problems.length === 0 });
          return { answer: { problems }, counts: { law: problems.length } };
        }),
    }),
  ];
};

/** This function gives a registry with the procedures of the lab, for a host or for a call in process. */
export const mergeRegistry = (options: MergeLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(mergeProcedures(options));
  return registry;
};
