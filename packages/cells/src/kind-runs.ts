/**
 * The procedures of the kind lab, with a span and metrics for each phase of a cell (SYS-164). The lab itself
 * is `runKindCells` of `@mark1russell7/kind`. A run takes hours, thus `lab.kind.start` answers at once, and
 * the two other procedures read the run while it operates. The labs operate in CI only.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KindCell, KindCellResult, PhaseRecord, RunOptions } from "@mark1russell7/kind";
import { runKindCells } from "@mark1russell7/kind";
import { valueIn } from "@mark1russell7/quantity";
import type { Context, Meter, Span, Tracer } from "@opentelemetry/api";
import { SpanStatusCode, context, metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, ServerError, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { KIND_GATE_NAME, kindGateCells } from "./kind-gate.ts";
import { KIND_CATALOG } from "./kinds.ts";
import { KIND_SELECTIONS } from "./own-refresh.ts";

/** These are the catalogs that a call can name: all the cells, the gate, and the cells of each study. */
export const KIND_CATALOGS: Readonly<Record<string, readonly KindCell[]>> = {
  all: KIND_CATALOG,
  [KIND_GATE_NAME]: kindGateCells(KIND_CATALOG),
  ...Object.fromEntries(KIND_SELECTIONS),
};

/** This count of runs stays in memory. The raw records of each run stay in its folder. */
export const KIND_RUNS_KEPT = 20;

/** These options give the catalog of the phases, the parent of their spans, and where the telemetry goes. */
export interface KindPhaseOptions {
  readonly catalog: string;
  /** This context holds the span of the run. The default is the context of the call. */
  readonly parent?: Context;
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

type Instruments = ReturnType<typeof instrumentsOf>;
/** This function gives the instruments of the phases on a meter. */
const instrumentsOf = (meter: Meter) => ({
  duration: meter.createHistogram("lab.kind.phase.duration", {
    unit: "s",
    description: "The duration of a phase of a kind cell.",
    advice: { explicitBucketBoundaries: [1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800] },
  }),
  stops: meter.createCounter("lab.kind.stops", { unit: "{stop}", description: "The kind cells that stopped at their bound." }),
});

/** These are the open spans of a cell in one environment, and the start of its phase. */
interface OpenCell {
  readonly cell: Span;
  readonly within: Context;
  phase: { readonly span: Span; readonly name: PhaseRecord["phase"]; readonly start: number } | null;
}

/** This function gives the receiver of the phase records of a run, on the instruments of a meter. */
const phasesOf = (options: KindPhaseOptions, tracer: Tracer, { duration, stops }: Instruments): NonNullable<RunOptions["onPhase"]> => {
  const parent = options.parent ?? context.active();
  const open = new Map<string, OpenCell>();
  return (cell, env, record) => {
    const key = `${env} ${cell.name}`;
    const which = { "lab.kind.catalog": options.catalog, "lab.kind.cell": cell.id, "lab.kind.env": env };
    let at = open.get(key);
    if (at === undefined) {
      const span = tracer.startSpan("lab.kind.cell", { attributes: which }, parent);
      at = { cell: span, within: trace.setSpan(parent, span), phase: null };
      open.set(key, at);
    }
    const now = valueIn(record.after, "s");
    const { phase } = at;
    if (phase !== null) {
      if (record.event === "stopped") {
        const stop = { "lab.kind.phase": record.phase, "lab.kind.catalog": options.catalog };
        phase.span.addEvent("lab.kind.stop", { ...stop, ...(record.run === undefined ? {} : { "lab.kind.run": record.run }), "lab.kind.after": now, "lab.kind.bound": valueIn(record.bound, "s") });
        phase.span.setStatus({ code: SpanStatusCode.ERROR, message: "the cell stopped at its bound" });
        stops.add(1, stop);
      } else if (record.failure !== undefined) phase.span.setStatus({ code: SpanStatusCode.ERROR, message: record.failure });
      phase.span.end();
      duration.record(now - phase.start, { "lab.kind.phase": phase.name, "lab.kind.catalog": options.catalog });
      at.phase = null;
    }
    if (record.event === "start") {
      const attributes = { ...which, "lab.kind.phase": record.phase, ...(record.run === undefined ? {} : { "lab.kind.run": record.run }) };
      at.phase = { span: tracer.startSpan(`lab.kind.${record.phase}`, { attributes }, at.within), name: record.phase, start: now };
      return;
    }
    if (record.event === "stopped" || record.failure !== undefined) at.cell.setStatus({ code: SpanStatusCode.ERROR });
    at.cell.end();
    open.delete(key);
  };
};

/**
 * This function gives a receiver for `RunOptions.onPhase`. It makes a span for each cell, and a span below it for each phase:
 * `lab.kind.setup`, `lab.kind.warm-up`, `lab.kind.baseline` and `lab.kind.run`. A stop at the bound is the event
 * `lab.kind.stop` of the span of its phase. `lab.kind.phase.duration` holds the duration of each phase, and
 * `lab.kind.stops` counts the stops. The two have the phase and the catalog.
 */
export const kindPhases = (options: KindPhaseOptions): NonNullable<RunOptions["onPhase"]> =>
  phasesOf(options, options.tracer ?? trace.getTracer("@systems/cells"), instrumentsOf(options.meter ?? metrics.getMeter("@systems/cells")));

/** These options tell the catalogs of the lab, how it operates the cells, and where its telemetry goes. */
export interface KindLabOptions {
  /** These catalogs join `KIND_CATALOGS`. */
  readonly catalogs?: Readonly<Record<string, readonly KindCell[]>>;
  /** This function operates the cells. The default is `runKindCells`, which needs Docker and kind. */
  readonly run?: (cells: readonly KindCell[], options: RunOptions) => Promise<readonly KindCellResult[]>;
  /** This folder gets one folder for each run, with the raw records. */
  readonly out?: string;
  readonly log?: (line: string) => void;
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

const name = z.string().min(1).max(128);
const phaseName = z.enum(["setup", "warm-up", "baseline", "run"]);
const time = z.object({ value: z.number(), unit: z.literal("s") });
const place = { cell: name, name, env: z.number().int().nonnegative(), phase: phaseName, run: z.number().int().nonnegative().optional() };
const state = z.enum(["running", "ended", "failed"]);
const phaseSchema = z.object({ ...place, start: time, took: time.nullable(), end: z.enum(["open", "ended", "stopped", "failed"]) });
const stopSchema = z.object({ ...place, after: time, bound: time });
const runSchema = z.object({ run: z.string().min(1).max(64) });

/** A lab run is one call of `lab.kind.start`: its state and the phase records of its cells. */
interface LabRun {
  readonly id: string;
  readonly phases: z.infer<typeof phaseSchema>[];
  readonly stops: z.infer<typeof stopSchema>[];
  state: z.infer<typeof state>;
  why: string | null;
}

/** This function adds a phase record to the phases and the stops of a run. */
const addRecord = (into: LabRun, cell: KindCell, env: number, record: PhaseRecord): void => {
  const now = valueIn(record.after, "s");
  const where = { cell: cell.id, name: cell.name, env, phase: record.phase, ...(record.run === undefined ? {} : { run: record.run }) };
  const last = into.phases.findLast((each) => each.name === cell.name && each.env === env);
  if (last !== undefined && last.end === "open") {
    last.took = { value: now - last.start.value, unit: "s" };
    last.end = record.event === "stopped" ? "stopped" : record.failure === undefined ? "ended" : "failed";
  }
  if (record.event === "start") into.phases.push({ ...where, start: { value: now, unit: "s" }, took: null, end: "open" });
  if (record.event === "stopped") into.stops.push({ ...where, after: { value: now, unit: "s" }, bound: { value: valueIn(record.bound, "s"), unit: "s" } });
};

/**
 * This function gives the procedures of the kind lab.
 *
 * - `lab.kind.start` starts a run of a catalog and gives its id. The lab does one run at a time, because two runs use the same cluster names.
 * - `lab.kind.phases` gives the state of a run and each phase of each cell.
 * - `lab.kind.stops` gives the state of a run and each stop of a cell at its bound.
 *
 * A run has the span `lab.kind.catalog`, below the call that started it. `kindPhases` tells the spans and the metrics below it.
 */
export const kindLabProcedures = (options: KindLabOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const instruments = instrumentsOf(meter);
  const catalogs: Readonly<Record<string, readonly KindCell[]>> = { ...KIND_CATALOGS, ...options.catalogs };
  const operate = options.run ?? runKindCells;
  const out = options.out ?? fileURLToPath(new URL("../out/kind/", import.meta.url));
  const runs = new Map<string, LabRun>();
  const runOf = (id: string): LabRun => {
    const found = runs.get(id);
    if (found === undefined) throw new ServerError(`the lab has no run ${JSON.stringify(id)}`, "NOT_FOUND", false);
    return found;
  };
  /** This function gives the cells of a catalog, or only the cells with the ids of the call. */
  const cellsOf = (catalog: string, only: readonly string[] | undefined): readonly KindCell[] => {
    const all = Object.hasOwn(catalogs, catalog) ? catalogs[catalog] : undefined;
    if (all === undefined) throw new ServerError(`the lab has no catalog ${JSON.stringify(catalog)}, it has ${Object.keys(catalogs).join(", ")}`, "NOT_FOUND", false);
    if (only === undefined) return all;
    const missing = only.filter((id) => !all.some((cell) => cell.id === id));
    if (missing.length > 0) throw new ServerError(`the catalog ${catalog} has no cell ${missing.join(", ")}`, "NOT_FOUND", false);
    return all.filter((cell) => only.includes(cell.id));
  };
  return [
    defineProcedure({
      path: ["lab", "kind", "start"],
      input: z.object({
        catalog: name,
        cells: z.array(name).min(1).optional(),
        environments: z.number().int().min(1).max(10).optional(),
        runs: z.number().int().min(1).max(100).optional(),
        bound: z.number().positive().optional(),
      }),
      output: z.object({ run: z.string(), cells: z.array(z.object({ id: name, name })) }),
      metadata: {
        description: "This procedure starts a run of a catalog of kind cells on new clusters, and gives the id of the run.",
        effects: { reads: [], writes: ["docker"], idempotent: false },
      },
      handler: async (input) => {
        const cells = cellsOf(input.catalog, input.cells).map((cell) => (input.runs === undefined ? cell : { ...cell, runs: input.runs }));
        const busy = [...runs.values()].find((each) => each.state === "running");
        if (busy !== undefined) throw new ServerError(`the run ${busy.id} is not complete, and the lab does one run at a time`, "CONFLICT", true);
        const made: LabRun = { id: randomUUID(), phases: [], stops: [], state: "running", why: null };
        runs.set(made.id, made);
        // a new run removes the oldest run from the memory
        const [oldest] = runs.keys();
        if (runs.size > KIND_RUNS_KEPT && oldest !== undefined) runs.delete(oldest);
        const span = tracer.startSpan("lab.kind.catalog", { attributes: { "lab.kind.catalog": input.catalog, "lab.kind.cells": cells.length } });
        const parent = trace.setSpan(context.active(), span);
        const tell = phasesOf({ catalog: input.catalog, parent }, tracer, instruments);
        const work = context.with(parent, async () =>
          operate(cells, {
            out: join(out, made.id),
            log: options.log ?? (() => undefined),
            ...(input.environments === undefined ? {} : { environments: input.environments }),
            ...(input.bound === undefined ? {} : { bound: input.bound }),
            onPhase: (cell, env, record) => {
              addRecord(made, cell, env, record);
              tell(cell, env, record);
            },
          }),
        );
        void work
          .then(
            () => {
              made.state = "ended";
            },
            (error: unknown) => {
              made.state = "failed";
              made.why = error instanceof Error ? error.message : String(error);
              span.recordException(error instanceof Error ? error : String(error));
              span.setStatus({ code: SpanStatusCode.ERROR });
            },
          )
          .finally(() => span.end());
        return { run: made.id, cells: cells.map((cell) => ({ id: cell.id, name: cell.name })) };
      },
    }),
    defineProcedure({
      path: ["lab", "kind", "phases"],
      input: runSchema,
      output: z.object({ state, why: z.string().nullable(), phases: z.array(phaseSchema) }),
      metadata: { description: "This procedure gives the state of a run of the kind lab, and each phase of each cell.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async (input) => {
        const found = runOf(input.run);
        return { state: found.state, why: found.why, phases: found.phases.map((each) => ({ ...each })) };
      },
    }),
    defineProcedure({
      path: ["lab", "kind", "stops"],
      input: runSchema,
      output: z.object({ state, why: z.string().nullable(), stops: z.array(stopSchema) }),
      metadata: { description: "This procedure gives the state of a run of the kind lab, and each stop of a cell at its bound.", effects: { reads: [], writes: [], idempotent: true } },
      handler: async (input) => {
        const found = runOf(input.run);
        return { state: found.state, why: found.why, stops: [...found.stops] };
      },
    }),
  ];
};

/** This function gives a registry with the procedures of the kind lab, for a host or for a call in process. */
export const kindLabRegistry = (options: KindLabOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(kindLabProcedures(options));
  return registry;
};
