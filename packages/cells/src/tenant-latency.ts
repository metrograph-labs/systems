import type { Measured } from "@mark1russell7/harness";
import type { RungBudget, RungEvidence } from "@mark1russell7/rigor-bench";
import { quantileInterval } from "@mark1russell7/rigor-statistics";
import { type Rung, RUNGS } from "./ladder.ts";

/**
 * The latency budgets of the ladder of tenants. Each night gives one reading of each rung. The
 * reading is the top of the interval of the p95 and of the p99, over the arrivals of its counted runs. `latencyLimits` gives
 * the limit from `LATENCY_NIGHTS` readings or more: the worst reading plus the spread of the readings.
 *
 * The reading is the top of the interval, and not the quantile. The verdict of a budget compares that
 * top with the limit. A limit from the quantile itself refuses the nights that gave it.
 */

/** One quantile of the latency that a budget holds. */
export interface LatencyMeasure {
  readonly key: "p95" | "p99";
  readonly quantile: number;
  /** The name of the measure in the ladder. */
  readonly measure: string;
}

/** The two quantiles of the latency, from the planned time of an arrival to its reply. */
export const LATENCY_MEASURES: readonly LatencyMeasure[] = [
  { key: "p95", quantile: 0.95, measure: "latency p95" },
  { key: "p99", quantile: 0.99, measure: "latency p99" },
];

/** The least number of nights that give a limit. */
export const LATENCY_NIGHTS = 5;

/** The limits of a rung in ms. */
export type LatencyLimit = Readonly<Record<LatencyMeasure["key"], number>>;

/** The limits of the rungs, by the count of tenants. A rung with no limit has no latency budget. */
export type LatencyLimits = ReadonlyMap<number, LatencyLimit>;

/**
 * The locked limits, from the 29 nights of 2026-11-29 to 2026-12-28 in `tenant-nights.json`. `pnpm exec tsx
 * packages/site/scripts/tenant-limits.ts` gives the entries and the file from the logs of the nights. A test compares the two.
 *
 * The limits are wide, because the runners differ. At 1,000 tenants, one commit of the service had a p99 from 7 ms to
 * 189 ms on different nights.
 */
export const LATENCY_LIMITS: LatencyLimits = new Map([
  [1, { p95: 53.2, p99: 438.5 }],
  [10, { p95: 89.3, p99: 337.9 }],
  [100, { p95: 202.1, p99: 902.4 }],
  [1000, { p95: 938.3, p99: 1233.4 }],
]);

/** The latencies of the counted runs of a rung in ms, and the age of each arrival with no reply. */
const latenciesOf = (runs: readonly Measured[]): { readonly values: readonly number[]; readonly censored: readonly number[] } => {
  const loads = runs.flatMap((run) => (run.void === null && run.load !== undefined ? [run.load] : []));
  return { values: loads.flatMap((load) => load.latency), censored: loads.flatMap((load) => load.censored) };
};

/** This function gives the latency budgets of a rung: two with a limit, and none with no limit. */
export const latencyBudgets = (rung: Rung, limits: LatencyLimits): readonly RungBudget[] => {
  const limit = limits.get(rung.tenants);
  return limit === undefined ? [] : LATENCY_MEASURES.map(({ key, quantile, measure }) => ({ kind: "quantile", measure, unit: "ms", quantile, limit: limit[key] }));
};

/** This function gives the evidence of the latency budgets of a rung from its runs in one night. */
export const latencyEvidence = (rung: Rung, runs: readonly Measured[], limits: LatencyLimits): readonly RungEvidence[] => {
  if (!limits.has(rung.tenants)) return [];
  const found = latenciesOf(runs);
  return LATENCY_MEASURES.map(({ measure }) => ({ kind: "quantile", measure, ...found }));
};

/** The reading of a rung in one night. A quantile is null when the night has too few replies for the top of its interval. */
export interface NightLatency {
  readonly tenants: number;
  readonly commit: string;
  readonly at: string;
  readonly replies: number;
  readonly p95: number | null;
  readonly p99: number | null;
  /** The model of the processor of the runner, or null when the night does not name it. The latency depends on it. */
  readonly processor: string | null;
}

/** This function gives the reading of each rung in one night. An arrival with no reply has no upper limit, thus it reads as infinite. */
export const nightLatencies = (runs: ReadonlyMap<number, readonly Measured[]>, commit: string, at: string, processors: ReadonlyMap<number, string> = new Map()): readonly NightLatency[] =>
  RUNGS.flatMap((rung) => {
    const found = runs.get(rung.tenants);
    if (found === undefined) return [];
    const { values, censored } = latenciesOf(found);
    const all = [...values, ...censored.map(() => Number.POSITIVE_INFINITY)];
    const top = (quantile: number): number | null => {
      if (all.length === 0) return null;
      const { high } = quantileInterval(all, quantile);
      return Number.isFinite(high) ? high : null;
    };
    return [{ tenants: rung.tenants, commit, at, replies: values.length, p95: top(0.95), p99: top(0.99), processor: processors.get(rung.tenants) ?? null }];
  });

/** The start of the line that a night writes for each rung. */
const LINE = "latency of a night: ";

/** This function gives the line of a reading for the log of a night. */
export const nightLine = (reading: NightLatency): string => `${LINE}${JSON.stringify(reading)}`;

/** This function tells if a value is the quantile of a reading: a time that is not negative, or null. */
const isQuantile = (value: unknown): value is number | null => value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/**
 * This function reads the lines of the nights again from the text of one or more logs. A log can put its own time before a
 * line. The same night in two logs counts one time. A line that is not a reading is an error, thus no night is lost
 * without a word.
 */
export const readNights = (text: string): readonly NightLatency[] => {
  const nights = new Map<string, NightLatency>();
  for (const line of text.split("\n")) {
    const at = line.indexOf(LINE);
    if (at < 0) continue;
    const reading = JSON.parse(line.slice(at + LINE.length)) as Partial<Record<keyof NightLatency, unknown>>;
    const good = RUNGS.some((rung) => rung.tenants === reading.tenants) && typeof reading.commit === "string" && typeof reading.at === "string" && typeof reading.replies === "number" && isQuantile(reading.p95) && isQuantile(reading.p99);
    if (!good) throw new Error(`not a reading of a night: ${line.slice(at)}`);
    // the lines before 2026-12-29 do not name the processor
    const processor = typeof reading.processor === "string" ? reading.processor : null;
    nights.set(`${reading.tenants} ${reading.at}`, { ...(reading as NightLatency), processor });
  }
  return [...nights.values()];
};

/** The limits of one rung from its nights, or the reason that it has none. */
export interface LatencyProposal {
  readonly tenants: number;
  readonly nights: number;
  readonly limit: LatencyLimit | null;
  readonly why: string;
}

/** This function rounds a time up to 0.1 ms, thus a limit is not less than its calculation. */
const up = (ms: number): number => Math.ceil(ms * 10 - 1e-9) / 10;

/**
 * This function gives the limits of each rung from the readings of the nights. A limit is the worst
 * reading plus the spread, and the spread is the worst reading less the best. A night with no top for a quantile gives no limit
 * for its rung, because its worst value is not known.
 */
export const latencyLimits = (nights: readonly NightLatency[]): readonly LatencyProposal[] =>
  RUNGS.map(({ tenants }) => {
    const found = nights.filter((night) => night.tenants === tenants);
    const none = (why: string): LatencyProposal => ({ tenants, nights: found.length, limit: null, why });
    if (found.length < LATENCY_NIGHTS) return none(`${found.length} nights, and a limit needs ${LATENCY_NIGHTS}`);
    const open = found.find((night) => night.p95 === null || night.p99 === null);
    if (open !== undefined) return none(`the night of ${open.at} has no top for a quantile: ${open.replies} replies`);
    const limitOf = (values: readonly number[]): number => {
      const worst = Math.max(...values);
      return up(worst + (worst - Math.min(...values)));
    };
    const limit = { p95: limitOf(found.map((night) => night.p95!)), p99: limitOf(found.map((night) => night.p99!)) };
    return { tenants, nights: found.length, limit, why: `the worst of ${found.length} nights plus their spread` };
  });

/** This function gives the entries of `LATENCY_LIMITS` as source text, for the rungs that have a limit. */
export const limitsText = (proposals: readonly LatencyProposal[]): string =>
  proposals.flatMap(({ tenants, limit }) => (limit === null ? [] : [`  [${tenants}, { p95: ${limit.p95}, p99: ${limit.p99} }],`])).join("\n");
