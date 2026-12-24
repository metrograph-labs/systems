import { algebraProblems, machineProblems } from "@mark1russell7/automata";
import type { Transition } from "@mark1russell7/automata/replay";
import { replay } from "@mark1russell7/automata/replay";
import { machineSchema } from "@mark1russell7/automata/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Arm, CanarySpec, CanaryVerdict } from "./canary.ts";
import { CANARY_MACHINE, canary, canaryProblems, runCanary } from "./canary.ts";
import type { Outcome } from "./latch.ts";
import { fakeClock } from "./testing.ts";

const s = (value: number) => ({ value, unit: "s" }) as const;
/** 40 trials with no failure have an interval up to 0.088. */
const SPEC: CanarySpec = { name: "next", trials: 40, limit: 0.1, deadline: s(60), baseline: "required" };
const feed = (made: ReturnType<typeof canary>, arm: Arm, outcome: Outcome, times: number): void => {
  for (let i = 0; i < times; i += 1) made.record(arm, outcome);
};

describe("the canary with three outcomes", () => {
  it("is ok when the interval of the failure rate is under the limit, and not one trial before", () => {
    const made = canary(SPEC, { clock: fakeClock() });
    feed(made, "canary", "ok", 39);
    expect(made.verdict).toBeNull();
    made.record("canary", "ok");
    expect(made.verdict).toMatchObject({ outcome: "ok", reason: "under-limit", canary: { passed: 40, failed: 0 } });
  });

  it("is failed as soon as the rest of the trials cannot help, when the baseline passes", () => {
    const made = canary(SPEC, { clock: fakeClock() });
    feed(made, "canary", "error", 9);
    // the canary is bad, but nobody knows yet if the baseline is bad too
    expect(made.verdict).toBeNull();
    feed(made, "baseline", "ok", 40);
    expect(made.verdict).toMatchObject({ outcome: "failed", reason: "over-limit", canary: { failed: 9 } });
  });

  it("is indeterminate when the baseline fails too: the fault is not in the new version", () => {
    const made = canary(SPEC, { clock: fakeClock() });
    feed(made, "canary", "error", 40);
    feed(made, "baseline", "error", 40);
    expect(made.verdict).toMatchObject({ outcome: "indeterminate", reason: "baseline-differs" });
  });

  it("blames the canary alone when the declaration has no baseline", () => {
    const made = canary({ ...SPEC, baseline: "none" }, { clock: fakeClock() });
    feed(made, "canary", "error", 9);
    expect(made.verdict).toMatchObject({ outcome: "failed" });
  });

  it("is indeterminate when the interval holds the limit, at the deadline and at a stop", async () => {
    const holds = canary(SPEC, { clock: fakeClock() });
    feed(holds, "canary", "error", 3);
    feed(holds, "canary", "ok", 37);
    expect(holds.verdict).toMatchObject({ outcome: "indeterminate", reason: "holds-limit" });

    const clock = fakeClock();
    const late = canary(SPEC, { clock });
    feed(late, "canary", "indeterminate", 500);
    await clock.advance(60_000);
    expect(await late.settled).toMatchObject({ outcome: "indeterminate", reason: "deadline", took: 60_000, canary: { indeterminate: 500, low: 0, high: 1 } });

    const stopped = canary(SPEC, { clock: fakeClock() });
    stopped.stop();
    stopped.record("canary", "ok");
    expect(stopped.verdict).toMatchObject({ outcome: "indeterminate", reason: "stopped", canary: { passed: 0 } });
  });

  it("refuses a gate that cannot pass or cannot fail", () => {
    expect(canaryProblems({ ...SPEC, trials: 10 })).toEqual([expect.stringMatching(/^10 trials cannot pass/)]);
    expect(canaryProblems({ ...SPEC, limit: 1 })).toEqual([expect.stringMatching(/^40 trials cannot fail/)]);
    expect(canaryProblems({ ...SPEC, trials: 0, limit: -1, z: 0, deadline: s(0) })).toHaveLength(4);
    expect(() => canary({ ...SPEC, trials: 10 })).toThrow(/the canary next has problems/);
  });

  it("gives the same answer as a look after the last trial, in each order of the trials", () => {
    expect(machineSchema.safeParse(CANARY_MACHINE).success).toBe(true);
    expect([...machineProblems(CANARY_MACHINE), ...algebraProblems(CANARY_MACHINE)]).toEqual([]);
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }), (trials) => {
        const transitions: Transition[] = [];
        const early = canary({ ...SPEC, baseline: "none" }, { clock: fakeClock(), onTransition: (each) => transitions.push(each) });
        const sorted = canary({ ...SPEC, baseline: "none" }, { clock: fakeClock() });
        for (const pass of trials) early.record("canary", pass ? "ok" : "error");
        for (const pass of [...trials].sort()) sorted.record("canary", pass ? "ok" : "error");
        expect(early.verdict?.outcome).toBe(sorted.verdict?.outcome);
        expect(replay(CANARY_MACHINE, transitions)).toEqual([]);
      }),
    );
  });
});

describe("runCanary: the trials of the two arms", () => {
  const start = async (trials: { canary: (signal: AbortSignal) => Outcome | Promise<Outcome>; baseline?: () => Outcome }, signal?: AbortSignal): Promise<CanaryVerdict> => {
    const clock = fakeClock();
    const running = runCanary(SPEC, { ...trials, clock, every: s(1), timeout: s(0.5), signal });
    await clock.advance(61_000);
    return running;
  };

  it("does one trial of each arm in turn, and gives each outcome", async () => {
    expect(await start({ canary: () => "ok", baseline: () => "ok" })).toMatchObject({ outcome: "ok", took: 39_000 });
    const throws = (): Outcome => {
      throw new Error("the new version refuses");
    };
    expect(await start({ canary: throws, baseline: () => "ok" })).toMatchObject({ outcome: "failed" });
    expect(await start({ canary: throws, baseline: throws })).toMatchObject({ outcome: "indeterminate", reason: "baseline-differs" });
  });

  it("does not count a trial that gave no answer in its time", async () => {
    let aborted = 0;
    const verdict = await start({ canary: (signal) => new Promise(() => signal.addEventListener("abort", () => (aborted += 1))), baseline: () => "ok" });
    expect(verdict).toMatchObject({ outcome: "indeterminate", reason: "deadline", canary: { passed: 0, failed: 0 } });
    expect(verdict.canary.indeterminate).toBe(aborted);
    expect(aborted).toBeGreaterThan(50);
  });

  it("ends at the signal of its owner, and needs the baseline that its declaration names", async () => {
    let calls = 0;
    expect(await start({ canary: () => ((calls += 1), "ok"), baseline: () => "ok" }, AbortSignal.abort())).toMatchObject({ reason: "stopped" });
    expect(calls).toBe(0);
    await expect(runCanary(SPEC, { canary: () => "ok", every: s(1), timeout: s(1) })).rejects.toThrow(/needs a trial of its baseline/);
  });
});
