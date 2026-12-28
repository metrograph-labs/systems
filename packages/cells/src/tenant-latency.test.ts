import { readFileSync } from "node:fs";
import type { Measured, RunLoad } from "@mark1russell7/harness";
import { checkLadder } from "@mark1russell7/rigor-bench";
import { quantile } from "@mark1russell7/rigor-statistics";
import { describe, expect, it } from "vitest";
import { durationOf, plannedOf, type Rung, RUNGS } from "./ladder.ts";
import { FAILED_REQUESTS, loadFaults, loadFlip, loadLadder, loadRecords, loadVerdictOf, seen, tenantLadder } from "./tenant-ladder.ts";
import { LATENCY_LIMITS, type LatencyLimits, LATENCY_NIGHTS, latencyLimits, limitsText, type NightLatency, nightLatencies, nightLine, readNights } from "./tenant-latency.ts";

const dayAt = (day: number): string => `2026-12-${String(day).padStart(2, "0")}T07:00:00.000Z`;
const AT = dayAt(20);

/** This function gives one run of a rung: its latencies go from 1 ms to 2 ms in equal steps, times a factor. */
const runOf = (rung: Rung, factor: number, over: Partial<RunLoad> = {}, voided: string | null = null): Measured => {
  const planned = plannedOf(rung, durationOf(rung));
  const latency = Array.from({ length: planned }, (_, at) => factor * (1 + at / planned));
  return { outcome: { kind: "answered" }, elapsed: null, void: voided, finding: null, load: { planned, unsent: 0, unfinished: 0, latency, service: [], lag: [], censored: [], ...over } } as unknown as Measured;
};

const nightOf = (factor: number, over: Partial<RunLoad> = {}): ReadonlyMap<number, readonly Measured[]> =>
  new Map(RUNGS.map((rung) => [rung.tenants, Array.from({ length: 11 }, () => runOf(rung, factor, over))]));

/** Five nights with some noise, and the limits from them. */
const FACTORS = [1, 1.1, 1.05, 0.95, 1.2];
const NIGHTS = FACTORS.flatMap((factor, at) => nightLatencies(nightOf(factor), "abc", dayAt(20 + at)));
const limitsOf = (nights: readonly NightLatency[]): LatencyLimits => new Map(latencyLimits(nights).flatMap(({ tenants, limit }) => (limit === null ? [] : [[tenants, limit] as const])));

const verdictOf = (runs: ReadonlyMap<number, readonly Measured[]>, limits: LatencyLimits) => loadVerdictOf(loadRecords(runs, "abc", AT, limits), { now: AT }, limits);

describe("the reading of a night", () => {
  it("is the top of the interval, thus it is not less than the quantile", () => {
    const [reading] = nightLatencies(nightOf(1), "abc", AT);
    const values = nightOf(1).get(RUNGS[0]!.tenants)!.flatMap((run) => run.load!.latency);
    expect(reading).toMatchObject({ tenants: RUNGS[0]!.tenants, commit: "abc", at: AT, replies: values.length });
    expect(reading!.p95).toBeGreaterThan(quantile(values, 0.95, "nearest-rank"));
    expect(reading!.p99).toBeGreaterThan(reading!.p95!);
  });

  it("leaves out a void run, and it has no top with too few replies", () => {
    const rung = RUNGS[0]!;
    const night = (runs: readonly Measured[]) => nightLatencies(new Map([[rung.tenants, runs]]), "abc", AT)[0]!;
    expect(night([runOf(rung, 1), runOf(rung, 100, {}, "void")]).replies).toBe(runOf(rung, 1).load!.latency.length);
    expect(night([runOf(rung, 1, { latency: [1, 2, 3] })])).toMatchObject({ replies: 3, p95: null, p99: null });
    expect(night([runOf(rung, 1, {}, "void")])).toMatchObject({ replies: 0, p95: null, p99: null });
  });

  it("reads an arrival with no reply as infinite, thus its age does not make the reading small", () => {
    const rung = RUNGS[0]!;
    const planned = plannedOf(rung, durationOf(rung));
    const lost = Array.from({ length: 11 }, () => runOf(rung, 1, { latency: Array.from({ length: planned - 6 }, () => 1), censored: Array.from({ length: 6 }, () => 0.1) }));
    expect(nightLatencies(new Map([[rung.tenants, lost]]), "abc", AT)[0]).toMatchObject({ p95: null, p99: null });
  });
});

describe("the limits from the nights", () => {
  it("are the worst night plus the spread, and up to 0.1 ms more", () => {
    for (const { tenants, limit } of latencyLimits(NIGHTS)) {
      for (const key of ["p95", "p99"] as const) {
        const values = NIGHTS.filter((night) => night.tenants === tenants).map((night) => night[key]!);
        const least = 2 * Math.max(...values) - Math.min(...values);
        expect(limit![key]).toBeGreaterThanOrEqual(least - 1e-9);
        expect(limit![key]).toBeLessThan(least + 0.1);
      }
    }
  });

  it("hold each night that gave them, at each rung", () => {
    const limits = limitsOf(NIGHTS);
    expect(limits.size).toBe(RUNGS.length);
    for (const factor of FACTORS) expect(verdictOf(nightOf(factor), limits), `${factor}`).toMatchObject({ failed: false, held: "1000" });
  });

  it("need 5 nights, and each night needs a top", () => {
    const four = NIGHTS.filter((night) => night.at !== dayAt(24));
    expect(latencyLimits(four).map(({ limit, why }) => [limit, why])).toEqual(RUNGS.map(() => [null, "4 nights, and a limit needs 5"]));
    const open = NIGHTS.map((night) => (night.tenants === 10 && night.at === dayAt(22) ? { ...night, p99: null, replies: 12 } : night));
    expect(latencyLimits(open).filter(({ limit }) => limit === null)).toEqual([{ tenants: 10, nights: 5, limit: null, why: `the night of ${dayAt(22)} has no top for a quantile: 12 replies` }]);
  });

  it("go through the text of the logs, and the same night counts one time", () => {
    const log = NIGHTS.map((night) => `2026-12-24T07:01:00.0000000Z ${nightLine(night)}`).join("\n");
    expect(readNights(`${log}\nanother line\n${log}`)).toEqual(NIGHTS);
    expect(() => readNights('latency of a night: {"tenants":7}')).toThrow("not a reading of a night");
    expect(() => readNights(nightLine({ ...NIGHTS[0]!, p95: -1 }))).toThrow("not a reading of a night");
  });

  it("are entries of the map as source text", () => {
    expect(limitsText([{ tenants: 1, nights: 5, limit: { p95: 2.5, p99: 3 }, why: "" }, { tenants: 10, nights: 1, limit: null, why: "" }])).toBe("  [1, { p95: 2.5, p99: 3 }],");
  });
});

describe("the ladder with limits of the latency", () => {
  const limits = limitsOf(NIGHTS);

  it("is valid, and each rung has the two budgets in the full ladder and in the part of the night", () => {
    for (const ladder of [tenantLadder(limits), loadLadder(limits)]) {
      expect(checkLadder(ladder)).toEqual([]);
      for (const rung of ladder.rungs) expect(rung.budgets.map((budget) => budget.measure)).toEqual(expect.arrayContaining([FAILED_REQUESTS, "latency p95", "latency p99"]));
    }
  });

  it("fails the rung that is slow, with no failed arrival", () => {
    const night = new Map([...nightOf(1), [100, Array.from({ length: 11 }, () => runOf(RUNGS[2]!, 2))]]);
    expect(verdictOf(night, limits)).toMatchObject({ failed: true, held: "10", next: "100" });
    expect(verdictOf(night, new Map())).toMatchObject({ failed: false });
  });

  it("sees the two faults of the flip at each rung", () => {
    expect(loadFlip(loadFaults(nightOf(1), "abc", AT, limits))).toEqual([]);
  });

  it("turns each budget of each rung red under its own fault", () => {
    const faults = loadFaults(nightOf(1), "abc", AT, limits);
    expect(faults.map(({ rung, measure }) => `${rung} ${measure}`)).toEqual(RUNGS.flatMap(({ tenants }) => [FAILED_REQUESTS, "latency p95", "latency p99"].map((measure) => `${tenants} ${measure}`)));
    for (const fault of faults) expect(seen(fault), `${fault.rung} ${fault.measure}`).toBe(true);
    expect(new Set(faults.filter(({ measure }) => measure !== FAILED_REQUESTS).map(({ outcome }) => outcome))).toEqual(new Set(["beyond"]));
  });

  it("names a budget that the ladder lost, thus the red of the p99 does not hide a lost p95", () => {
    const whole = loadLadder(limits);
    const lost = { ...whole, rungs: whole.rungs.map((rung) => (rung.name === "100" ? { ...rung, budgets: rung.budgets.filter((budget) => budget.measure !== "latency p95") } : rung)) };
    expect(loadFlip(loadFaults(nightOf(1), "abc", AT, limits, lost))).toEqual(["100 latency p95"]);
  });
});

describe("the locked limits", () => {
  /** These readings are the nights of CI that gave the limits. */
  const nights = readNights((JSON.parse(readFileSync(new URL("tenant-nights.json", import.meta.url), "utf8")) as readonly NightLatency[]).map(nightLine).join("\n"));

  it("are the limits of the nights in tenant-nights.json, thus no hand changes one", () => {
    expect([...LATENCY_LIMITS]).toEqual([...limitsOf(nights)]);
  });

  it("are there for each rung, and each one comes from 5 nights or more", () => {
    expect([...LATENCY_LIMITS.keys()]).toEqual(RUNGS.map((rung) => rung.tenants));
    for (const { nights: count } of latencyLimits(nights)) expect(count).toBeGreaterThanOrEqual(LATENCY_NIGHTS);
  });

  it("name the processor of each reading, because the latency depends on it", () => {
    for (const { at, tenants, processor } of nights) expect(processor, `${at} ${tenants}`).not.toBeNull();
  });

  it("miss only two readings: the registry gave HTTP 500 for an image, thus the rung had no run", () => {
    const days = [...new Set(nights.map(({ at }) => at))];
    const missing = days.flatMap((at) => RUNGS.filter(({ tenants }) => !nights.some((night) => night.at === at && night.tenants === tenants)).map(({ tenants }) => `${at.slice(0, 10)} ${tenants}`));
    expect(missing).toEqual(["2026-12-09 10", "2026-12-11 100"]);
  });

  it("go red at each rung, each budget under its own fault", () => {
    expect(loadFaults(nightOf(1), "abc", AT).map(({ rung, measure }) => `${rung} ${measure}`)).toHaveLength(3 * RUNGS.length);
    expect(loadFlip(loadFaults(nightOf(1), "abc", AT))).toEqual([]);
  });
});
