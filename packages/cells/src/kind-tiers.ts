/**
 * This module does one cell on two tiers of the lab, and compares the verdicts. A tier is a way to open the lab
 * of a cell: containers of Docker (`openLab`), or pods of a kind cluster (`openKindTopology`). The cell, the
 * faults and the verdict have one code. The labs operate in CI only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cell, CellResult, OpenLab, RunCellOptions } from "@mark1russell7/harness";
import { openLab, runCell } from "@mark1russell7/harness";
import type { Cluster } from "@mark1russell7/kind";
import { createCluster, openKindTopology, scenario } from "@mark1russell7/kind";
import { quantity, valueIn } from "@mark1russell7/quantity";
import type { Attributes, Context, Meter, Span, Tracer } from "@opentelemetry/api";
import { SpanStatusCode, context, metrics, trace } from "@opentelemetry/api";
import { ProcedureRegistry, ServerError, defineProcedure } from "@procedures/client";
import { z } from "zod";
import { T03_CELLS } from "./t03.ts";
import { TOX_CELLS } from "./toxiproxy.ts";

/** This count is the runs of a cell on each tier. The two verdicts then come in some minutes. */
export const TIER_RUNS = 3;

/**
 * These are the cells that a comparison can name, each with one environment on each tier. The first one has a black hole at a router.
 * The second one has a proxy, Toxiproxy, that closes an idle connection 2 s after its toxic. Each run reads the resources of its target.
 */
export const TIER_CELLS: readonly Cell[] = [
  ["T03 client in flight, blackhole at the router, tcp_retries2 = 3, none", T03_CELLS] as const,
  ["TOX client idle, toxic timeout 2000 ms downstream", TOX_CELLS] as const,
].map(([name, cells]) => ({ ...cells.find((cell) => cell.name === name)!, runs: TIER_RUNS, environments: 1, resources: { period: quantity(1, "s") } }));

/** This function gives the opener of the lab of each tier to some work, and closes what the tiers share after it. */
export type TierWorld = <T>(work: (tiers: Readonly<Record<string, OpenLab>>) => Promise<T>) => Promise<T>;

/** These functions make the cluster of the second tier and open its labs. A test gives its own functions. */
export interface ClusterTier {
  readonly create?: typeof createCluster;
  readonly open?: typeof openKindTopology;
}

/** This function does some work with a new kind cluster of one node, and deletes the cluster after it. */
export const withCluster = async <T>(name: string, work: (cluster: Cluster) => Promise<T>, create: typeof createCluster = createCluster): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  try {
    const cluster = await create(scenario(name, "iptables", 0), dir);
    try {
      return await work(cluster);
    } finally {
      await cluster.delete();
    }
  } finally {
    // the folder holds the kubeconfig, which is a credential
    rmSync(dir, { recursive: true, force: true });
  }
};

/** This function gives a world with the tier of Docker and the tier of a new kind cluster of one node. The world deletes the cluster after the work. */
export const kindTiers = ({ create = createCluster, open = openKindTopology }: ClusterTier = {}): TierWorld => (work) =>
  withCluster("systems-tiers", (cluster) => work({ docker: openLab, kind: (...world) => open(cluster, ...world) }), create);

/** This function does work in a span below a parent, and records its error. */
export const spanned = <T>(tracer: Tracer, title: string, attributes: Attributes, parent: Context, work: (span: Span) => Promise<T>): Promise<T> =>
  tracer.startActiveSpan(title, { attributes }, parent, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });

/** These options tell how the comparison does a cell, and where its telemetry goes. */
export interface TierOptions {
  /** This function gives the tiers. The default is `kindTiers()`, which needs Docker and kind. */
  readonly world?: TierWorld;
  /** This function does the runs of a cell. The default is `runCell` of the harness. */
  readonly run?: (cell: Cell, say: (line: string) => void, options: RunCellOptions) => Promise<CellResult>;
  readonly log?: (line: string) => void;
  readonly meter?: Meter;
  readonly tracer?: Tracer;
}

const count = z.number().int().nonnegative();
const tierSchema = z.object({
  tier: z.string(),
  decision: z.string(),
  counted: count,
  voided: count,
  outside: count,
  median: z.object({ value: z.number(), unit: z.literal("s") }).nullable(),
  /** This count is the runs whose last reading of the resources has the CPU time of the target. */
  readings: count,
  why: z.string(),
});
/** This record is the verdict of a cell on one tier. */
export type TierVerdict = z.infer<typeof tierSchema>;

/** This function tells if the tiers agree: each tier counted a run, and each tier gives the same decision. */
export const tiersAgree = (verdicts: readonly TierVerdict[]): boolean =>
  verdicts.every((each) => each.counted > 0 && each.decision === verdicts[0]!.decision);

/**
 * This function gives the procedures of the comparison of the tiers.
 *
 * - `lab.tiers.compare` does one cell of `TIER_CELLS` on each tier, one tier after the other, and gives the verdict
 *   of each tier. The answer tells if the tiers agree. It answers after the last run, thus a call takes some minutes.
 *
 * The span `lab.tiers.compare` has a span `lab.tiers.run` for each tier. Tiers that do not agree give the first span the status of an error.
 * `lab.tiers.verdicts` counts the verdicts, and `lab.tiers.duration` holds the time of a cell. The two have the tier and the decision.
 */
export const tierProcedures = (options: TierOptions = {}) => {
  const meter = options.meter ?? metrics.getMeter("@systems/cells");
  const tracer = options.tracer ?? trace.getTracer("@systems/cells");
  const world = options.world ?? kindTiers();
  const run = options.run ?? runCell;
  const log = options.log ?? (() => undefined);
  const verdictCount = meter.createCounter("lab.tiers.verdicts", { unit: "{verdict}", description: "The verdicts of a cell on a tier of the lab." });
  const duration = meter.createHistogram("lab.tiers.duration", {
    unit: "s",
    description: "The time of the runs of a cell on a tier of the lab.",
    advice: { explicitBucketBoundaries: [10, 30, 60, 120, 300, 600, 1200] },
  });
  const verdictOn = (cell: Cell, tier: string, open: OpenLab, parent: Context): Promise<TierVerdict> =>
    spanned(tracer, "lab.tiers.run", { "lab.tiers.cell": cell.name, "lab.tiers.tier": tier }, parent, async (span) => {
      const started = performance.now();
      const { verdict, runs } = await run(cell, (line) => log(`${tier}: ${line}`), { open });
      const { decision, counted, voided, why, median } = verdict;
      const outcome = { "lab.tiers.tier": tier, "lab.tiers.decision": decision };
      const readings = runs.filter((each) => (each.resources?.end.cpu ?? null) !== null).length;
      span.setAttributes({ ...outcome, "lab.tiers.counted": counted, "lab.tiers.readings": readings });
      verdictCount.add(1, outcome);
      duration.record((performance.now() - started) / 1000, outcome);
      return { tier, decision, counted, voided, outside: verdict.outside.length, median: median === null ? null : { value: valueIn(median, "s"), unit: "s" }, readings, why };
    });
  return [
    defineProcedure({
      path: ["lab", "tiers", "compare"],
      input: z.object({ cell: z.string().min(1).max(200).default(TIER_CELLS[0]!.name) }),
      output: z.object({ cell: z.string(), agree: z.boolean(), tiers: z.array(tierSchema) }),
      metadata: {
        description: "This procedure does one cell on containers of Docker and on pods of a kind cluster, and tells if the two verdicts agree.",
        effects: { reads: [], writes: ["docker"], idempotent: false },
      },
      handler: async (input) => {
        const cell = TIER_CELLS.find((each) => each.name === input.cell);
        if (cell === undefined) throw new ServerError(`the comparison has no cell ${JSON.stringify(input.cell)}`, "NOT_FOUND", false);
        return spanned(tracer, "lab.tiers.compare", { "lab.tiers.cell": cell.name }, context.active(), (span) =>
          world(async (openers) => {
            const tiers: TierVerdict[] = [];
            for (const [tier, open] of Object.entries(openers)) tiers.push(await verdictOn(cell, tier, open, trace.setSpan(context.active(), span)));
            const agree = tiersAgree(tiers);
            span.setAttribute("lab.tiers.agree", agree);
            if (!agree) span.setStatus({ code: SpanStatusCode.ERROR, message: "the tiers do not agree" });
            return { cell: cell.name, agree, tiers };
          }),
        );
      },
    }),
  ];
};

/** This function gives a registry with the procedures of the comparison, for a host or for a call in process. */
export const tierRegistry = (options: TierOptions = {}): ProcedureRegistry => {
  const registry = new ProcedureRegistry();
  registry.registerAll(tierProcedures(options));
  return registry;
};
