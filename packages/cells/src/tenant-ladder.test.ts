import { describe, expect, it } from "vitest";
import type { Measured, RunLoad } from "@mark1russell7/harness";
import { checkLadder, type RungRecord } from "@mark1russell7/rigor-bench";
import { SCHEDULED_CELLS } from "./all.ts";
import { durationOf, LADDER_CELLS, plannedOf, type Rung, RUNGS } from "./ladder.ts";
import { RECOVERY_CELLS, RECOVERY_LADDER, RECOVERY_RUNGS, RTO } from "./recovery.ts";
import { FAILED_REQUESTS, loadFaults, loadFlip, LOAD_LADDER, loadRecord, loadRecords, loadVerdictOf, TENANT_LADDER, tenantRecords, tenantVerdict } from "./tenant-ladder.ts";

const AT = "2026-12-20T07:00:00.000Z";
const DAY = 86_400_000;

/** This function gives a run of a rung with its planned arrivals, less those that the change fails. Each reply comes after 1 ms. */
const runOf = (rung: Rung, over: Partial<RunLoad> = {}, voided: string | null = null): Measured => {
  const planned = plannedOf(rung, durationOf(rung));
  return {
    outcome: { kind: "answered" },
    elapsed: null,
    void: voided,
    finding: null,
    load: { planned, unsent: 0, unfinished: 0, latency: Array.from({ length: planned }, () => 1), service: [], lag: [], censored: [], ...over },
  } as unknown as Measured;
};

/** This function gives a night of 11 clean runs of each rung, less the rungs that the change replaces. */
const nightOf = (over: ReadonlyMap<number, readonly Measured[]> = new Map()): ReadonlyMap<number, readonly Measured[]> =>
  new Map(RUNGS.map((rung) => [rung.tenants, over.get(rung.tenants) ?? Array.from({ length: 11 }, () => runOf(rung))]));

/** This function gives clean records of the drills: each value of a budget is 0. */
const drillsOf = (at: string, over: Readonly<Record<string, number>> = {}): readonly RungRecord[] =>
  RECOVERY_LADDER.rungs.map((rung) => ({
    rung: rung.name,
    commit: "drill",
    at,
    real: ["a restore"],
    synthetic: ["generated data"],
    evidence: rung.budgets.map((budget) => ({ kind: "worst" as const, measure: budget.measure, values: Array.from({ length: 4 }, () => over[budget.measure] ?? 0) })),
  }));

describe("the ladder of the reference service", () => {
  it("is a valid ladder with each rung of the load", () => {
    expect(checkLadder(TENANT_LADDER)).toEqual([]);
    expect(TENANT_LADDER.rungs.map((rung) => rung.at["tenants"])).toEqual(RUNGS.map((rung) => rung.tenants));
  });

  it("limits the failed requests of each rung to 1 less its availability", () => {
    expect(TENANT_LADDER.rungs.map((rung) => rung.budgets.find((budget) => budget.measure === FAILED_REQUESTS)?.limit)).toEqual([0.01, 0.005, 0.001, 0.001]);
  });

  it("has the budgets of the recovery on each rung with drills, and on no other rung", () => {
    const withRecovery = TENANT_LADDER.rungs.filter((rung) => rung.budgets.some((budget) => budget.measure === "rto")).map((rung) => rung.at["tenants"]);
    expect(withRecovery).toEqual(RECOVERY_RUNGS.map((rung) => rung.tenants));
  });

  it("names only cells that a scheduled run holds, thus a locked rung has a gate", () => {
    const names = [...LADDER_CELLS, ...RECOVERY_CELLS].map((cell) => cell.name);
    for (const rung of TENANT_LADDER.rungs) {
      const cells = [...rung.test.matchAll(/(?:LADDER|RD)[.][a-z0-9.]+/g)].map(([name]) => name);
      expect(cells.length, rung.name).toBeGreaterThan(0);
      for (const prefix of cells) {
        const matches = names.filter((name) => name.startsWith(prefix) && !/^[a-z0-9]/.test(name.slice(prefix.length)));
        expect(matches.length, prefix).toBeGreaterThan(0);
        for (const name of matches) expect([SCHEDULED_CELLS["night"], SCHEDULED_CELLS["drills"]].some((selection) => selection?.test(name)), name).toBe(true);
      }
    }
  });

  // `vitest run src/tenant-ladder.test.ts -u` writes the file after a change of a rung.
  it("is equal to the file that other repositories read", async () => {
    await expect(`${JSON.stringify(TENANT_LADDER, null, 2)}\n`).toMatchFileSnapshot("../../../ladders/tenants.json");
  });
});

describe("the gate of a night", () => {
  it("holds each rung when no arrival failed", () => {
    const verdict = loadVerdictOf(loadRecords(nightOf(), "abc", AT), { now: AT });
    expect(verdict).toMatchObject({ failed: false, held: "1000", next: undefined });
    expect(verdict.rungs.map((rung) => rung.commit)).toEqual(["abc", "abc", "abc", "abc"]);
  });

  it("has only the budgets that a night can decide, and each rung is locked", () => {
    expect(checkLadder(LOAD_LADDER)).toEqual([]);
    for (const rung of LOAD_LADDER.rungs) {
      expect(rung.budgets.map((budget) => budget.measure)).toEqual([FAILED_REQUESTS, "latency p95", "latency p99"]);
      expect(rung.locked).toBe(true);
    }
  });

  it("counts an unsent arrival, an arrival with no reply and a reply with a failure, over the counted runs", () => {
    const rung = RUNGS[0]!;
    const runs = [runOf(rung, { planned: 100, unsent: 1, unfinished: 2, failed: 3 }), runOf(rung, { planned: 50 }), runOf(rung, { planned: 900, unsent: 900 }, "the prober dropped 1 records")];
    expect(loadRecord(rung, runs, "abc", AT).evidence).toContainEqual({ kind: "rate", measure: FAILED_REQUESTS, failures: 6, trials: 150 });
  });

  it("fails and names the rung that lost its budget", () => {
    const rung = RUNGS[2]!;
    const bad = Array.from({ length: 11 }, () => runOf(rung, { failed: Math.ceil(plannedOf(rung, durationOf(rung)) * 0.01) }));
    const verdict = loadVerdictOf(loadRecords(nightOf(new Map([[100, bad]])), "abc", AT), { now: AT });
    expect(verdict).toMatchObject({ failed: true, held: "10", next: "100" });
    expect(verdict.rungs[2]?.outcome).toBe("beyond");
  });

  it("fails for a rung with no record, and for a rung whose runs are all void", () => {
    const missing = new Map([...nightOf()].filter(([tenants]) => tenants !== 1_000));
    expect(loadVerdictOf(loadRecords(missing, "abc", AT), { now: AT })).toMatchObject({ failed: true, held: "100", next: "1000" });
    const voids = nightOf(new Map([[1, Array.from({ length: 11 }, () => runOf(RUNGS[0]!, {}, "void"))]]));
    expect(loadVerdictOf(loadRecords(voids, "abc", AT), { now: AT })).toMatchObject({ failed: true, held: undefined, next: "1" });
  });

  it("sees the injected fault at each rung", () => {
    expect(loadFlip(loadFaults(nightOf(), "abc", AT))).toEqual([]);
  });
});

describe("the gate of a release", () => {
  const night = loadRecords(nightOf(), "abc", AT);

  it("holds the full ladder with a clean night and clean drills", () => {
    const records = tenantRecords(night, drillsOf(AT));
    expect(tenantVerdict(records, { now: AT, maxAgeDays: 8 })).toMatchObject({ failed: false, held: "1000" });
    expect(records[0]?.real).toContain("the drills are of the commit drill");
  });

  it("fails with a night and no drills, because a rung of the recovery has no evidence", () => {
    expect(tenantVerdict(tenantRecords(night, []), { now: AT })).toMatchObject({ failed: true, held: undefined, next: "1" });
  });

  it("fails when a drill is beyond its budget", () => {
    expect(tenantVerdict(tenantRecords(night, drillsOf(AT, { [RTO]: 1e9 })), { now: AT }).failed).toBe(true);
  });

  it("takes the older time, thus an old drill is too old for a release", () => {
    const old = new Date(Date.parse(AT) - 9 * DAY).toISOString();
    const records = tenantRecords(night, drillsOf(old));
    expect(records.map((record) => record.at)).toEqual([old, old, old, old]);
    expect(tenantVerdict(records, { now: AT, maxAgeDays: 8 }).failed).toBe(true);
    expect(tenantVerdict(records, { now: AT, maxAgeDays: 10 }).failed).toBe(false);
  });
});
