import { type Meter, type Tracer, metrics, trace } from "@opentelemetry/api";
import { defineProcedure } from "@procedures/client";
import { z } from "zod";
import { DISTRIBUTIONS_NAME } from "./kind-distributions.ts";
import { labSpans } from "./lab-span.ts";
import type { Start } from "./own-refresh.ts";

/**
 * A first read is the first record of some cells in CI. The refresh of a study starts after its page has a copy, thus no
 * schedule starts a cell with no record. Without a first read, such a cell waits for a person who starts it by hand.
 *
 * The workflow Studies starts one first read each day, in the order of the list. An entry that a person read keeps its place
 * with the run in `read`, and its day starts nothing. Thus a change of one entry does not move the day of another one.
 *
 * The schedule starts an entry two times at most, from its day `since`. The second turn is for a first turn that failed.
 * After it, a person starts the entry by hand. Thus a record that nobody reads does not take runners for ever.
 */

/** This record is one first read: the item of the roadmap that waits for it, and the starts of the workflows. */
export interface FirstRead {
  /** This name selects the entry for a start by hand. It has the form `first-<name>`. */
  readonly name: string;
  /** This is the item of docs/ROADMAP.md that waits for the record. */
  readonly item: string;
  readonly starts: readonly Start[];
  /** This is the first day of its turns, in the form 2026-12-26. */
  readonly since: string;
  /** This text tells what the reader of the record does next. */
  readonly next: string;
  /** This is the id of the run that a person read. An entry with no `read` waits. */
  readonly read?: string;
}

/** This is the schedule of the first reads in the workflow Studies: each day at 15 UTC, after the rounds. */
export const FIRST_READ_CRON = "12 15 * * *";

/** This is the selection of the first read of the day. The schedule and a start by hand use it. */
export const FIRST = "first";

const cells = (only: string, shards: number): Start => ({ workflow: "cells.yml", inputs: { only, shards: String(shards) } });

/** These are the cells whose measure moves with the tick of the kernel (SYS-82). */
const TICK_CELLS = "^(HZ[.]|T01 client (idle, blackhole|in flight, blackhole, tcp_retries2 = 3|in flight, a 1 s stall)$)";

const vm = (inputs: Readonly<Record<string, string>>): Start => ({ workflow: "vm.yml", inputs: { only: TICK_CELLS, arms: "e4 e4", ...inputs } });

/** This is the first day of the entries of the first list. */
const SINCE = "2026-12-26";

/** These are the first reads. Each day of the schedule has one entry, in this order. */
export const FIRST_READS: readonly FirstRead[] = [
  { name: "first-stable-border", item: "SYS-69", since: SINCE, starts: [cells("^SB[.]", 1)], next: "Write the two distributions in the item, and compare them with the law of the queue." },
  { name: "first-fabric", item: "SYS-77", since: SINCE, starts: [cells("^E3[.]", 1)], next: "Compare the times of the three T01 cells with the same cells on E1." },
  { name: "first-retry-storm", item: "SYS-70", since: SINCE, starts: [cells("^MS[.]", 2)], next: "Write if the storm continues after its trigger, with its 95 % interval." },
  { name: "first-linearizable-reads", item: "SYS-75", since: SINCE, starts: [cells("^LR[.]", 1)], next: "Write the verdict of the checker for each of the four histories." },
  { name: "first-stream-stall", item: "SYS-87", since: SINCE, starts: [cells("^SIO (D3|U[45])", 1)], next: "Write if the session came back after the lull, and the lost and the repeated events of each cell." },
  { name: "first-egress", item: "SYS-124", since: SINCE, starts: [cells("^EQ[.]", 1)], next: "Start copy.yml with exporter egress and the id of the run." },
  { name: "first-distributions", item: "SYS-86", since: SINCE, starts: [{ workflow: "kind.yml", inputs: { only: DISTRIBUTIONS_NAME, shards: "2", minutes: "180" } }], next: "Compare each cell on kind with the same cell on k3s." },
  { name: "first-tick", item: "SYS-82", since: SINCE, starts: ["100", "250", "1000"].map((hz) => vm({ hz })), next: "Give the three records to hz-cli.ts." },
  { name: "first-tick-kernel", item: "SYS-82", since: SINCE, starts: ["100", "250", "1000"].map((hz) => vm({ hz, kernel: "6.12.123" })), next: "Give the three records to hz-cli.ts, and compare them with the kernel of the gate." },
];

const DAY = 86_400_000;

/** This count is the most turns of an entry on the schedule. */
export const FIRST_READ_TURNS = 2;

const dayOf = (at: number): number => Math.floor(at / DAY);

/** This function gives the entry of a day of the schedule. An entry that a person read, or that had its turns, gives nothing on its day. */
export const firstReadAt = (at: Date, reads: readonly FirstRead[] = FIRST_READS): FirstRead | undefined => {
  if (reads.length === 0) return undefined;
  const today = dayOf(at.getTime());
  const entry = reads[today % reads.length]!;
  const days = today - dayOf(Date.parse(entry.since));
  return entry.read === undefined && days >= 0 && days < FIRST_READ_TURNS * reads.length ? entry : undefined;
};

/** This function gives the entry with a name, for a start by hand. It also gives an entry that a person read. A name that is no entry stops it. */
export const firstReadOf = (name: string, reads: readonly FirstRead[] = FIRST_READS): FirstRead => {
  const entry = reads.find((each) => each.name === name);
  if (entry === undefined) throw new Error(`no first read has the name ${name}: ${reads.map((each) => each.name).join(", ")}`);
  return entry;
};

/** These options tell where the telemetry goes. The default is the registered provider. */
export interface FirstReadTelemetryOptions {
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

const startSchema = z.object({ workflow: z.string(), inputs: z.record(z.string(), z.string()) });

/**
 * This function gives the procedure `lab.reads.first`: the first read of a day, or the one with a name. The output has the
 * names of all the entries that wait. `lab.reads.starts` counts the starts that it gave, by their workflow.
 */
export const firstReadProcedures = (options: FirstReadTelemetryOptions = {}, reads: readonly FirstRead[] = FIRST_READS) => {
  const spans = labSpans(options.tracer ?? trace.getTracer("@systems/cells"), "lab.reads", [], "");
  const given = (options.meter ?? metrics.getMeter("@systems/cells")).createCounter("lab.reads.starts", { unit: "{start}", description: "The starts of workflows that the first reads gave." });
  return [
    defineProcedure({
      path: ["lab", "reads", "first"],
      input: z.object({ at: z.iso.datetime(), name: z.string().optional() }),
      output: z.object({ name: z.string().optional(), item: z.string().optional(), next: z.string().optional(), starts: z.array(startSchema), waiting: z.array(z.string()) }),
      metadata: { description: "This procedure gives the first read of a day: the workflows to start for cells with no record.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async ({ at, name }) =>
        spans("lab.reads.first", (span) => {
          span.setAttribute("lab.reads.at", at);
          const entry = name === undefined ? firstReadAt(new Date(at), reads) : firstReadOf(name, reads);
          const starts = (entry?.starts ?? []).map(({ workflow, inputs }) => ({ workflow, inputs: { ...inputs } }));
          for (const { workflow } of starts) given.add(1, { "lab.reads.workflow": workflow });
          const waiting = reads.filter((each) => each.read === undefined).map((each) => each.name);
          span.setAttributes({ "lab.reads.count": starts.length, "lab.reads.waiting": waiting.length });
          return { answer: { ...(entry === undefined ? {} : { name: entry.name, item: entry.item, next: entry.next }), starts, waiting }, counts: {} };
        }),
    }),
  ];
};
