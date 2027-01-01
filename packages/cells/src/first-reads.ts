import { type Meter, type Tracer, metrics, trace } from "@opentelemetry/api";
import { defineProcedure } from "@procedures/client";
import { z } from "zod";
import { DISTRIBUTIONS_NAME } from "./kind-distributions.ts";
import { labSpans } from "./lab-span.ts";
import type { Start } from "./own-refresh.ts";

/**
 * A first read is the first record in CI of some cells that no round of the refresh operates (refresh.ts). Without a first
 * read, such a cell waits for a person who starts it by hand.
 *
 * The workflow Studies asks for the first read of each day. Each entry has its own day `since`, thus a new entry does not move
 * the day of another one. An entry that a person read keeps its place with the run in `read`, and its day starts nothing.
 *
 * The schedule starts an entry two times at most: on `since`, and `FIRST_READ_GAP` days later. The second turn is for a first
 * turn that failed. After it, a person starts the entry by hand, and the workflow warns each day until a person reads a record.
 */

/** This record is one first read: the item of the roadmap that waits for it, and the starts of the workflows. */
export interface FirstRead {
  /** This name selects the entry for a start by hand. It has the form `first-<name>`. */
  readonly name: string;
  /** This is the item of docs/ROADMAP.md that waits for the record. */
  readonly item: string;
  readonly starts: readonly Start[];
  /** This is the day of its first turn, in the form 2027-01-04. No other entry has a turn on a day of its two turns. */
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

/** These are the first reads. A new entry takes a day that no other entry has. */
export const FIRST_READS: readonly FirstRead[] = [
  { name: "first-stable-border", item: "SYS-69", since: "2027-01-04", starts: [cells("^SB[.]", 1)], next: "Write the two distributions in the item, and compare them with the law of the queue." },
  { name: "first-retry-storm", item: "SYS-70", since: "2027-01-05", starts: [cells("^MS[.]", 2)], next: "Write if the storm continues after its trigger, with its 95 % interval." },
  { name: "first-linearizable-reads", item: "SYS-75", since: "2027-01-06", starts: [cells("^LR[.]", 1)], next: "Write the verdict of the checker for each of the four histories." },
  { name: "first-distributions", item: "SYS-86", since: "2027-01-07", starts: [{ workflow: "kind.yml", inputs: { only: DISTRIBUTIONS_NAME, shards: "2", minutes: "180" } }], next: "Compare each cell on kind with the same cell on k3s." },
  { name: "first-tick", item: "SYS-82", since: "2027-01-08", starts: ["100", "250", "1000"].map((hz) => vm({ hz })), next: "Give the three records to hz-cli.ts." },
  { name: "first-tick-kernel", item: "SYS-82", since: "2027-01-09", starts: ["100", "250", "1000"].map((hz) => vm({ hz, kernel: "6.12.123" })), next: "Give the three records to hz-cli.ts, and compare them with the kernel of the gate." },
];

const DAY = 86_400_000;

/** This count is the days from the first turn of an entry to its second turn, which is the last one. */
export const FIRST_READ_GAP = 7;

const dayOf = (at: number): number => Math.floor(at / DAY);

/** This function gives the days from the first turn of an entry to a day. It is less than 0 before that turn. */
const daysSince = (entry: FirstRead, at: Date): number => dayOf(at.getTime()) - dayOf(Date.parse(entry.since));

/** This function gives the entry with a turn on a day. An entry that a person read gives nothing on its days. */
export const firstReadAt = (at: Date, reads: readonly FirstRead[] = FIRST_READS): FirstRead | undefined =>
  reads.find((entry) => entry.read === undefined && [0, FIRST_READ_GAP].includes(daysSince(entry, at)));

/** This function gives each entry that had its two turns and that no person read. The schedule does not start it again. */
export const firstReadsOver = (at: Date, reads: readonly FirstRead[] = FIRST_READS): readonly FirstRead[] =>
  reads.filter((entry) => entry.read === undefined && daysSince(entry, at) > FIRST_READ_GAP);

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
 * names of all the entries that wait, and `over` has the ones that had their two turns. `lab.reads.starts` counts the starts that it gave, by their workflow.
 */
export const firstReadProcedures = (options: FirstReadTelemetryOptions = {}, reads: readonly FirstRead[] = FIRST_READS) => {
  const spans = labSpans(options.tracer ?? trace.getTracer("@systems/cells"), "lab.reads", [], "");
  const given = (options.meter ?? metrics.getMeter("@systems/cells")).createCounter("lab.reads.starts", { unit: "{start}", description: "The starts of workflows that the first reads gave." });
  return [
    defineProcedure({
      path: ["lab", "reads", "first"],
      input: z.object({ at: z.iso.datetime(), name: z.string().optional() }),
      output: z.object({ name: z.string().optional(), item: z.string().optional(), next: z.string().optional(), starts: z.array(startSchema), waiting: z.array(z.string()), over: z.array(z.string()) }),
      metadata: { description: "This procedure gives the first read of a day: the workflows to start for cells with no record.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async ({ at, name }) =>
        spans("lab.reads.first", (span) => {
          span.setAttribute("lab.reads.at", at);
          const entry = name === undefined ? firstReadAt(new Date(at), reads) : firstReadOf(name, reads);
          const starts = (entry?.starts ?? []).map(({ workflow, inputs }) => ({ workflow, inputs: { ...inputs } }));
          for (const { workflow } of starts) given.add(1, { "lab.reads.workflow": workflow });
          const waiting = reads.filter((each) => each.read === undefined).map((each) => each.name);
          const over = firstReadsOver(new Date(at), reads).map((each) => each.name);
          span.setAttributes({ "lab.reads.count": starts.length, "lab.reads.waiting": waiting.length, "lab.reads.over": over.length });
          return { answer: { ...(entry === undefined ? {} : { name: entry.name, item: entry.item, next: entry.next }), starts, waiting, over }, counts: {} };
        }),
    }),
  ];
};
